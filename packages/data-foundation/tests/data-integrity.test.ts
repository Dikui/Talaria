import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type AnomalyReportInput,
  type AnomalyResolveInput,
  type BarRecord,
  type ComponentHealthCheckInput,
  type DerivativeRecord,
  type HealthReporter,
  type Instrument,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
  type Timeframe,
} from "@talaria/types";
import {
  CcxtBinanceUsdmFeed,
  CcxtOkxFeed,
  FixtureMarketFeed,
  TalariaDataFoundation,
  type BinanceFetchLike,
  type MarketFeed,
  type OkxFetchLike,
} from "../src/index.js";

class SpyHealthReporter implements HealthReporter {
  readonly reports: AnomalyReportInput[] = [];
  readonly resolves: AnomalyResolveInput[] = [];
  readonly checks: ComponentHealthCheckInput[] = [];

  reportAnomaly(input: AnomalyReportInput): void {
    this.reports.push(input);
  }

  resolveAnomaly(input: AnomalyResolveInput): void {
    this.resolves.push(input);
  }

  recordComponentCheck(check: ComponentHealthCheckInput): void {
    this.checks.push(check);
  }
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-integrity-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(
  instrumentId: string,
  timeframe: Timeframe,
  tsEvent: number,
  tsAvailable: number,
  overrides: Partial<BarRecord> = {},
): BarRecord {
  const close = overrides.close ?? assertDecimalStr("50000");
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable,
    open: assertDecimalStr("50000"),
    high: assertDecimalStr("50100"),
    low: assertDecimalStr("49900"),
    close,
    volume: assertDecimalStr("10"),
    isClosed: true,
    ...overrides,
  };
}

function makeOkxRes(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: () => null,
      entries: () => [][Symbol.iterator]() as IterableIterator<[string, string]>,
    },
    async json() {
      return body;
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

const BINANCE_PERP_ID = "BINANCE:BTC-USDT-PERP";
const OKX_PERP_ID = "OKX:BTC-USDT-PERP";

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Ticket 03 — Data Foundation decimal data-integrity guards", () => {
  it("hard-rejects DATA_BAR_OHLC_INVALID before hot/cold storage and auto-resolves after 5 consecutive valid bars", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    const t0 = 1_700_000_000_000;
    const m1 = 60_000;
    let clock = t0 + 20 * m1;

    const foundation = new TalariaDataFoundation({
      dataDir,
      health: spy,
      now: () => clock,
      flushThreshold: 100,
    });

    // 1. Non-positive price
    await foundation.ingestBar(
      makeBar(BINANCE_PERP_ID, "1m", t0, t0 + m1, {
        open: assertDecimalStr("0"),
        low: assertDecimalStr("0"),
      }),
    );
    // 2. Negative volume
    await foundation.ingestBar(
      makeBar(BINANCE_PERP_ID, "1m", t0 + m1, t0 + 2 * m1, {
        volume: assertDecimalStr("-0.001"),
      }),
    );
    // 3. Broken OHLC geometry at sub-satoshi decimal precision (high < close by 1e-8)
    await foundation.ingestBar(
      makeBar(BINANCE_PERP_ID, "1m", t0 + 2 * m1, t0 + 3 * m1, {
        open: assertDecimalStr("50000.00000001"),
        high: assertDecimalStr("50000.00000001"),
        low: assertDecimalStr("49999.00000000"),
        close: assertDecimalStr("50000.00000002"),
      }),
    );
    // 4. Broken OHLC geometry (low > min(open, close))
    await foundation.ingestBar(
      makeBar(BINANCE_PERP_ID, "1m", t0 + 3 * m1, t0 + 4 * m1, {
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50100"),
        low: assertDecimalStr("50010"),
        close: assertDecimalStr("50005"),
      }),
    );

    const ohlcReports = spy.reports.filter((r) => r.code === "DATA_BAR_OHLC_INVALID");
    expect(ohlcReports).toHaveLength(4);
    expect(ohlcReports.every((r) => r.severity === "error")).toBe(true);
    expect(ohlcReports.every((r) => r.category === "data_integrity")).toBe(true);
    expect(ohlcReports.every((r) => r.sourceLayer === "data-foundation")).toBe(true);
    expect(ohlcReports.every((r) => r.venue === "binance")).toBe(true);

    // Dirty bars never entered hot storage, archive manifest, or PIT view
    expect(foundation.getHotStats().hotBarCount).toBe(0);
    expect(foundation.isArchivedInstrument(BINANCE_PERP_ID)).toBe(false);

    // Feed 3 valid bars -> not resolved yet; then 1 invalid -> resets streak; then 5 valid -> resolves!
    for (let i = 0; i < 3; i += 1) {
      await foundation.ingestBar(
        makeBar(BINANCE_PERP_ID, "1m", t0 + (4 + i) * m1, t0 + (5 + i) * m1),
      );
    }
    expect(spy.resolves.filter((r) => r.code === "DATA_BAR_OHLC_INVALID")).toHaveLength(0);

    // Reset streak with invalid bar
    await foundation.ingestBar(
      makeBar(BINANCE_PERP_ID, "1m", t0 + 7 * m1, t0 + 8 * m1, {
        close: assertDecimalStr("-5"),
      }),
    );
    expect(spy.resolves.filter((r) => r.code === "DATA_BAR_OHLC_INVALID")).toHaveLength(0);

    // 4 clean bars still not enough
    for (let i = 0; i < 4; i += 1) {
      await foundation.ingestBar(
        makeBar(BINANCE_PERP_ID, "1m", t0 + (8 + i) * m1, t0 + (9 + i) * m1),
      );
    }
    expect(spy.resolves.filter((r) => r.code === "DATA_BAR_OHLC_INVALID")).toHaveLength(0);

    // 5th consecutive valid bar triggers resolution
    await foundation.ingestBar(
      makeBar(BINANCE_PERP_ID, "1m", t0 + 12 * m1, t0 + 13 * m1),
    );
    const resolves = spy.resolves.filter((r) => r.code === "DATA_BAR_OHLC_INVALID");
    expect(resolves).toHaveLength(1);
    expect(resolves[0]?.immediate).toBe(true);
    expect(resolves[0]?.instrumentId).toBe(BINANCE_PERP_ID);

    // Only the 8 valid bars entered storage (3 + 5), none of the 5 dirty bars
    await foundation.flushColdStore();
    const view = await foundation.queryPit({
      instrumentId: BINANCE_PERP_ID,
      timeframe: "1m",
      cutoffTs: clock,
      limitBars: 50,
      includeDerivatives: false,
    });
    expect(view.bars).toHaveLength(8);

    await foundation.close();
  });

  it("drops invalid bars in subscribeRealtime and historical backfill without losing valid bars", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    const t0 = 1_700_000_000_000;
    const m1 = 60_000;
    const clock = t0 + 10 * m1;

    const feed = new FixtureMarketFeed({
      bars: [
        makeBar(BINANCE_PERP_ID, "1m", t0, t0 + m1),
        makeBar(BINANCE_PERP_ID, "1m", t0 + m1, t0 + 2 * m1, {
          high: assertDecimalStr("49000"), // invalid: high < open
        }),
        makeBar(BINANCE_PERP_ID, "1m", t0 + 2 * m1, t0 + 3 * m1),
      ],
    });

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      health: spy,
      now: () => clock,
    });

    const backfillRes = await foundation.backfill({
      instrumentId: BINANCE_PERP_ID,
      timeframe: "1m",
      sinceTs: t0,
      untilTs: t0 + 3 * m1,
    });
    expect(backfillRes.barsIngested).toBe(2);
    expect(spy.reports.some((r) => r.code === "DATA_BAR_OHLC_INVALID")).toBe(true);

    // Stream 1 invalid closed bar + 1 valid closed bar
    const received: number[] = [];
    const ac = new AbortController();
    const iter = (async () => {
      for await (const tick of foundation.subscribeRealtime(BINANCE_PERP_ID, "1m")) {
        received.push(tick.tsEvent);
        if (received.length >= 1) {
          ac.abort();
          break;
        }
      }
    })();

    feed.pushTick({
      instrumentId: BINANCE_PERP_ID,
      timeframe: "1m",
      tsEvent: t0 + 3 * m1,
      tsAvailable: t0 + 4 * m1,
      isBarClosed: true,
      bar: makeBar(BINANCE_PERP_ID, "1m", t0 + 3 * m1, t0 + 4 * m1, {
        open: assertDecimalStr("0"),
      }),
    });
    feed.pushTick({
      instrumentId: BINANCE_PERP_ID,
      timeframe: "1m",
      tsEvent: t0 + 4 * m1,
      tsAvailable: t0 + 5 * m1,
      isBarClosed: true,
      bar: makeBar(BINANCE_PERP_ID, "1m", t0 + 4 * m1, t0 + 5 * m1),
    });
    await iter;

    // Invalid tick was dropped before broadcast/storage; only t0 + 4*m1 came through
    expect(received).toEqual([t0 + 4 * m1]);
    await foundation.close();
  });

  it("reports and resolves DATA_BOOK_CROSSED_OR_EMPTY across Binance/OKX feed callers and ingestOrderBookSummary", async () => {
    const spy = new SpyHealthReporter();
    let clock = 1_700_000_000_000;
    let crossed = true;

    const binanceFetch: BinanceFetchLike = async () =>
      makeOkxRes(
        crossed
          ? { bids: [["50010", "1"]], asks: [["50000", "1"]], T: clock }
          : { bids: [["49990", "1"]], asks: [["50000", "1"]], T: clock },
      );

    const okxFetch: OkxFetchLike = async () =>
      makeOkxRes({
        code: "0",
        data: [
          crossed
            ? { bids: [], asks: [["50000", "1"]], ts: String(clock) }
            : { bids: [["49990", "1"]], asks: [["50000", "1"]], ts: String(clock) },
        ],
      });

    const binanceFeed = new CcxtBinanceUsdmFeed({
      fetchFn: binanceFetch,
      health: spy,
      now: () => clock,
    });
    const okxFeed = new CcxtOkxFeed({
      fetchFn: okxFetch,
      health: spy,
      now: () => clock,
    });

    const dataDir = makeTempDir();
    const foundation = new TalariaDataFoundation({
      dataDir,
      health: spy,
      now: () => clock,
    });
    const binanceInst = foundation.instruments.get(BINANCE_PERP_ID)!;
    const okxInst = foundation.instruments.get(OKX_PERP_ID)!;

    expect(await binanceFeed.fetchOrderBookSummary(binanceInst)).toBeNull();
    expect(await okxFeed.fetchOrderBookSummary(okxInst)).toBeNull();

    const bookReports = spy.reports.filter((r) => r.code === "DATA_BOOK_CROSSED_OR_EMPTY");
    expect(bookReports).toHaveLength(2);
    expect(bookReports.some((r) => r.venue === "binance" && r.metadata?.reason === "crossed_book")).toBe(true);
    expect(bookReports.some((r) => r.venue === "okx" && r.metadata?.reason === "empty_bids")).toBe(true);

    // 5 consecutive valid books resolve both venues
    crossed = false;
    for (let i = 0; i < 5; i += 1) {
      clock += 1_000;
      expect(await binanceFeed.fetchOrderBookSummary(binanceInst)).not.toBeNull();
      expect(await okxFeed.fetchOrderBookSummary(okxInst)).not.toBeNull();
    }
    const feedResolves = spy.resolves.filter((r) => r.code === "DATA_BOOK_CROSSED_OR_EMPTY");
    expect(feedResolves).toHaveLength(2);

    // Also test direct ingestOrderBookSummary hard rejection on crossed summary
    const badSummary: OrderBookSummaryRecord = {
      instrumentId: BINANCE_PERP_ID,
      tsEvent: clock,
      tsAvailable: clock + 10,
      bestBid: assertDecimalStr("50010"),
      bestAsk: assertDecimalStr("50000"),
      spreadBps: assertDecimalStr("0"),
      bidDepth05Pct: assertDecimalStr("1000"),
      askDepth05Pct: assertDecimalStr("1000"),
      obi05Pct: assertDecimalStr("0"),
      bidDepth20Pct: assertDecimalStr("2000"),
      askDepth20Pct: assertDecimalStr("2000"),
      obi20Pct: assertDecimalStr("0"),
      wallBandPct: assertDecimalStr("0.05"),
      bidWallPrice: assertDecimalStr("50000"),
      bidWallNotional: assertDecimalStr("1000"),
      askWallPrice: assertDecimalStr("50000"),
      askWallNotional: assertDecimalStr("1000"),
    };
    await foundation.ingestOrderBookSummary(badSummary);
    expect(foundation.getHotStats().hotOrderBookSummaryCount ?? 0).toBe(0);
    expect(
      spy.reports.filter(
        (r) => r.code === "DATA_BOOK_CROSSED_OR_EMPTY" && r.instrumentId === BINANCE_PERP_ID,
      ),
    ).toHaveLength(2);

    await binanceFeed.close();
    await okxFeed.close();
    await foundation.close();
  });

  it("hard-rejects DATA_FUTURE_EVENT_TS (> now + 60s) across bars, derivatives, liquidations, and orderbooks, resolving after 5 valid records", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    const nowTs = 1_700_000_000_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      health: spy,
      now: () => nowTs,
    });

    // Future timestamps (> now + 60_000)
    await foundation.ingestBar(
      makeBar(BINANCE_PERP_ID, "1m", nowTs + 60_001, nowTs),
    );
    await foundation.ingestDerivative({
      instrumentId: BINANCE_PERP_ID,
      kind: "mark_price",
      tsEvent: nowTs + 120_000,
      tsAvailable: nowTs,
      value: assertDecimalStr("50000"),
    });
    await foundation.ingestLiquidation({
      instrumentId: BINANCE_PERP_ID,
      tsEvent: nowTs + 90_000,
      tsAvailable: nowTs,
      side: "long",
      price: assertDecimalStr("50000"),
      qty: assertDecimalStr("1"),
      notional: assertDecimalStr("50000"),
      source: "ws",
      eventId: "future-liq",
    });

    expect(spy.reports.filter((r) => r.code === "DATA_FUTURE_EVENT_TS")).toHaveLength(3);
    expect(foundation.getHotStats().totalHotCount).toBe(0);

    // Exact boundary (now + 60_000) is accepted, and 5 valid bars resolve the bar stream anomaly
    for (let i = 0; i < 5; i += 1) {
      await foundation.ingestBar(
        makeBar(BINANCE_PERP_ID, "1m", nowTs + 60_000 - i * 60_000, nowTs),
      );
    }
    expect(
      spy.resolves.filter(
        (r) =>
          r.code === "DATA_FUTURE_EVENT_TS" &&
          r.streamKey === `${BINANCE_PERP_ID}:1m`,
      ),
    ).toHaveLength(1);
    expect(foundation.getHotStats().hotBarCount).toBe(5);

    await foundation.close();
  });

  it("soft-flags DATA_PRICE_SPIKE_UNCONFIRMED without dropping bars, skips when mark_price confirms, and resolves on clean bars", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    const t0 = 1_700_000_000_000;
    const m1 = 60_000;
    const clock = t0 + 20 * m1;

    const foundation = new TalariaDataFoundation({
      dataDir,
      health: spy,
      now: () => clock,
    });

    // Baseline bar + mark_price at 50000
    await foundation.ingestDerivative({
      instrumentId: BINANCE_PERP_ID,
      kind: "mark_price",
      tsEvent: t0 + m1,
      tsAvailable: t0 + m1,
      value: assertDecimalStr("50000"),
    });
    await foundation.ingestBar(
      makeBar(BINANCE_PERP_ID, "1m", t0, t0 + m1, {
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50100"),
        low: assertDecimalStr("49900"),
        close: assertDecimalStr("50000"),
      }),
    );

    // Unconfirmed wick spike (+16% high wick while mark_price stays at 50000)
    await foundation.ingestBar(
      makeBar(BINANCE_PERP_ID, "1m", t0 + m1, t0 + 2 * m1, {
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("58000"),
        low: assertDecimalStr("49900"),
        close: assertDecimalStr("50100"),
      }),
    );
    const spikeReports = spy.reports.filter((r) => r.code === "DATA_PRICE_SPIKE_UNCONFIRMED");
    expect(spikeReports).toHaveLength(1);
    expect(spikeReports[0]?.severity).toBe("warn");
    expect(spikeReports[0]?.category).toBe("data_integrity");

    // 3 clean bars resolve the soft anomaly
    for (let i = 0; i < 3; i += 1) {
      await foundation.ingestBar(
        makeBar(BINANCE_PERP_ID, "1m", t0 + (2 + i) * m1, t0 + (3 + i) * m1, {
          open: assertDecimalStr("50100"),
          high: assertDecimalStr("50200"),
          low: assertDecimalStr("50000"),
          close: assertDecimalStr("50100"),
        }),
      );
    }
    expect(spy.resolves.filter((r) => r.code === "DATA_PRICE_SPIKE_UNCONFIRMED")).toHaveLength(1);

    // Real market move (+15%) CONFIRMED by mark_price moving to 57500 -> NO spike warning!
    await foundation.ingestDerivative({
      instrumentId: BINANCE_PERP_ID,
      kind: "mark_price",
      tsEvent: t0 + 5 * m1,
      tsAvailable: t0 + 5 * m1,
      value: assertDecimalStr("57500"),
    });
    await foundation.ingestBar(
      makeBar(BINANCE_PERP_ID, "1m", t0 + 5 * m1, t0 + 6 * m1, {
        open: assertDecimalStr("50100"),
        high: assertDecimalStr("57600"),
        low: assertDecimalStr("50100"),
        close: assertDecimalStr("57500"),
      }),
    );
    expect(spy.reports.filter((r) => r.code === "DATA_PRICE_SPIKE_UNCONFIRMED")).toHaveLength(1);

    // Zero data loss: all 6 bars (including the flagged spike bar) are preserved in PIT view
    const view = await foundation.queryPit({
      instrumentId: BINANCE_PERP_ID,
      timeframe: "1m",
      cutoffTs: clock,
      limitBars: 20,
      includeDerivatives: false,
    });
    expect(view.bars).toHaveLength(6);
    expect(view.bars[1]?.high).toBe("58000");

    await foundation.close();
  });

  it("soft-flags DATA_VOLUME_INCONSISTENT while preserving records and resolves after clean bars resume", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    const t0 = 1_700_000_000_000;
    const m1 = 60_000;
    const clock = t0 + 10 * m1;

    const foundation = new TalariaDataFoundation({
      dataDir,
      health: spy,
      now: () => clock,
    });

    await foundation.ingestBar(
      makeBar(BINANCE_PERP_ID, "1m", t0, t0 + m1, {
        volume: assertDecimalStr("10"),
        takerBuyVolume: assertDecimalStr("10.0001"),
      }),
    );
    await foundation.ingestBar(
      makeBar(BINANCE_PERP_ID, "1m", t0 + m1, t0 + 2 * m1, {
        volume: assertDecimalStr("10"),
        quoteVolume: assertDecimalStr("-5"),
      }),
    );

    const volReports = spy.reports.filter((r) => r.code === "DATA_VOLUME_INCONSISTENT");
    expect(volReports).toHaveLength(2);
    expect(volReports.every((r) => r.severity === "warn")).toBe(true);

    // 3 clean bars resolve it
    for (let i = 0; i < 3; i += 1) {
      await foundation.ingestBar(
        makeBar(BINANCE_PERP_ID, "1m", t0 + (2 + i) * m1, t0 + (3 + i) * m1, {
          volume: assertDecimalStr("10"),
          takerBuyVolume: assertDecimalStr("4"),
          quoteVolume: assertDecimalStr("500000"),
          takerBuyQuoteVolume: assertDecimalStr("200000"),
        }),
      );
    }
    expect(spy.resolves.filter((r) => r.code === "DATA_VOLUME_INCONSISTENT")).toHaveLength(1);

    // All 5 bars preserved
    const view = await foundation.queryPit({
      instrumentId: BINANCE_PERP_ID,
      timeframe: "1m",
      cutoffTs: clock,
      limitBars: 20,
      includeDerivatives: false,
    });
    expect(view.bars).toHaveLength(5);

    await foundation.close();
  });

  it("soft-flags DATA_INGEST_LAG_HIGH only after 3 consecutive high-lag realtime updates and resolves when lag normalizes", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    const t0 = 1_700_000_000_000;
    const clock = t0 + 300_000;

    const derivStreamQueue: DerivativeRecord[] = [
      { instrumentId: BINANCE_PERP_ID, kind: "mark_price", tsEvent: t0, tsAvailable: t0 + 20_000, value: assertDecimalStr("50000") },
      { instrumentId: BINANCE_PERP_ID, kind: "mark_price", tsEvent: t0 + 1_000, tsAvailable: t0 + 21_000, value: assertDecimalStr("50001") },
      { instrumentId: BINANCE_PERP_ID, kind: "mark_price", tsEvent: t0 + 2_000, tsAvailable: t0 + 22_000, value: assertDecimalStr("50002") },
      // Normal lag (500ms <= 15_000ms) resolves
      { instrumentId: BINANCE_PERP_ID, kind: "mark_price", tsEvent: t0 + 60_000, tsAvailable: t0 + 60_500, value: assertDecimalStr("50003") },
    ];

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
      async *streamDerivatives() {
        for (const rec of derivStreamQueue) {
          yield rec;
        }
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      health: spy,
      now: () => clock,
    });

    const received: DerivativeRecord[] = [];
    for await (const rec of foundation.subscribeDerivatives(BINANCE_PERP_ID, ["mark_price"])) {
      received.push(rec);
    }

    // All 4 records yielded & preserved
    expect(received).toHaveLength(4);
    const lagReports = spy.reports.filter((r) => r.code === "DATA_INGEST_LAG_HIGH");
    expect(lagReports).toHaveLength(1);
    expect(lagReports[0]?.severity).toBe("warn");
    expect(lagReports[0]?.streamKey).toBe(`deriv:${BINANCE_PERP_ID}`);

    const lagResolves = spy.resolves.filter((r) => r.code === "DATA_INGEST_LAG_HIGH");
    expect(lagResolves).toHaveLength(1);
    expect(lagResolves[0]?.immediate).toBe(true);

    // Also verify realtime closed bar lag uses barCloseTs (zero false-positive when lag=0, triggers on 3x >15s)
    const barFeed = new FixtureMarketFeed();
    const barDataDir = makeTempDir();
    const barSpy = new SpyHealthReporter();
    const barFoundation = new TalariaDataFoundation({
      dataDir: barDataDir,
      feed: barFeed,
      health: barSpy,
      now: () => t0 + 600_000,
    });
    const m1 = 60_000;
    const barIter = (async () => {
      const out: number[] = [];
      for await (const tick of barFoundation.subscribeRealtime(BINANCE_PERP_ID, "1m")) {
        out.push(tick.tsEvent);
        if (out.length >= 4) break;
      }
      return out;
    })();

    for (let i = 0; i < 3; i += 1) {
      const openTs = t0 + i * m1;
      const avail = openTs + m1 + 20_000; // 20s after bar close
      barFeed.pushTick({
        instrumentId: BINANCE_PERP_ID,
        timeframe: "1m",
        tsEvent: openTs,
        tsAvailable: avail,
        isBarClosed: true,
        bar: makeBar(BINANCE_PERP_ID, "1m", openTs, avail),
      });
    }
    const cleanOpen = t0 + 3 * m1;
    barFeed.pushTick({
      instrumentId: BINANCE_PERP_ID,
      timeframe: "1m",
      tsEvent: cleanOpen,
      tsAvailable: cleanOpen + m1 + 100, // 100ms after bar close
      isBarClosed: true,
      bar: makeBar(BINANCE_PERP_ID, "1m", cleanOpen, cleanOpen + m1 + 100),
    });
    expect(await barIter).toHaveLength(4);
    expect(barSpy.reports.filter((r) => r.code === "DATA_INGEST_LAG_HIGH")).toHaveLength(1);
    expect(barSpy.resolves.filter((r) => r.code === "DATA_INGEST_LAG_HIGH")).toHaveLength(1);

    await barFoundation.close();
    await foundation.close();
  });

  it("skips DATA_INGEST_LAG_HIGH for 5m periodic bucket derivatives while preserving DATA_FUTURE_EVENT_TS and realtime lag alerts", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    const t0 = 1_700_000_100_000; // 5m-aligned
    const clock = t0 + 300_000;

    const periodicRecords: DerivativeRecord[] = [
      { instrumentId: BINANCE_PERP_ID, kind: "top_long_short_position_ratio", granularity: "5m", tsEvent: t0, tsAvailable: clock, value: assertDecimalStr("1.25") },
      { instrumentId: BINANCE_PERP_ID, kind: "global_long_short_ratio", granularity: "5m", tsEvent: t0, tsAvailable: clock, value: assertDecimalStr("1.10") },
      { instrumentId: BINANCE_PERP_ID, kind: "open_interest_value", granularity: "5m", tsEvent: t0, tsAvailable: clock, value: assertDecimalStr("500000000") },
      { instrumentId: BINANCE_PERP_ID, kind: "taker_buy_volume", tsEvent: t0, tsAvailable: clock, value: assertDecimalStr("100") },
      // Future event timestamp must still be rejected and flagged on periodic derivatives
      { instrumentId: BINANCE_PERP_ID, kind: "top_long_short_position_ratio", granularity: "5m", tsEvent: clock + 120_000, tsAvailable: clock, value: assertDecimalStr("1.30") },
      // Realtime open_interest with 3x >15s lag must still flag DATA_INGEST_LAG_HIGH
      { instrumentId: BINANCE_PERP_ID, kind: "open_interest", tsEvent: clock - 20_000, tsAvailable: clock, value: assertDecimalStr("50000") },
      { instrumentId: BINANCE_PERP_ID, kind: "open_interest", tsEvent: clock - 20_000, tsAvailable: clock, value: assertDecimalStr("50001") },
      { instrumentId: BINANCE_PERP_ID, kind: "open_interest", tsEvent: clock - 20_000, tsAvailable: clock, value: assertDecimalStr("50002") },
    ];

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
      async *streamDerivatives() {
        for (const rec of periodicRecords) {
          yield rec;
        }
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      health: spy,
      now: () => clock,
    });

    const received: DerivativeRecord[] = [];
    for await (const rec of foundation.subscribeDerivatives(BINANCE_PERP_ID, [
      "top_long_short_position_ratio",
      "global_long_short_ratio",
      "open_interest_value",
      "taker_buy_volume",
      "open_interest",
    ])) {
      received.push(rec);
    }

    // Future record dropped (7 of 8 kept) and flagged as DATA_FUTURE_EVENT_TS
    expect(received).toHaveLength(7);
    expect(spy.reports.filter((r) => r.code === "DATA_FUTURE_EVENT_TS")).toHaveLength(1);

    // Only the 3 realtime open_interest records trigger DATA_INGEST_LAG_HIGH (single open report)
    const lagReports = spy.reports.filter((r) => r.code === "DATA_INGEST_LAG_HIGH");
    expect(lagReports).toHaveLength(1);
    expect(lagReports[0]?.message).toContain("3 consecutive updates");

    await foundation.close();
  });

  it("deduplicates fanned-out derivative kinds sharing the same eventRefTs and marks DATA_INGEST_LAG_HIGH transient", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    const t0 = 1_700_000_000_000;
    const clock = t0 + 300_000;

    const frameKinds = ["mark_price", "index_price", "premium_index", "funding_rate"] as const;
    const makeFrame = (eventTs: number, availTs: number, val: string): DerivativeRecord[] =>
      frameKinds.map((kind) => ({
        instrumentId: BINANCE_PERP_ID,
        kind,
        tsEvent: eventTs,
        tsAvailable: availTs,
        value: assertDecimalStr(val),
      }));

    // 2 delayed frames (8 records) -> must NOT trigger yet; 3rd delayed frame -> triggers ONCE (transient: true)
    const queue: DerivativeRecord[] = [
      ...makeFrame(t0, t0 + 20_000, "50000"),
      ...makeFrame(t0 + 1_000, t0 + 21_000, "50001"),
      ...makeFrame(t0 + 2_000, t0 + 22_000, "50002"),
      ...makeFrame(t0 + 60_000, t0 + 60_200, "50003"),
    ];

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
      async *streamDerivatives() {
        for (const rec of queue) {
          yield rec;
        }
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      health: spy,
      now: () => clock,
    });

    const received: DerivativeRecord[] = [];
    for await (const rec of foundation.subscribeDerivatives(BINANCE_PERP_ID, [...frameKinds])) {
      received.push(rec);
    }

    expect(received).toHaveLength(16);
    const lagReports = spy.reports.filter((r) => r.code === "DATA_INGEST_LAG_HIGH");
    expect(lagReports).toHaveLength(1);
    expect(lagReports[0]?.transient).toBe(true);
    expect(lagReports[0]?.metadata).toMatchObject({ consecutiveCount: 3 });

    const lagResolves = spy.resolves.filter((r) => r.code === "DATA_INGEST_LAG_HIGH");
    expect(lagResolves).toHaveLength(1);
    expect(lagResolves[0]?.immediate).toBe(true);

    await foundation.close();
  });
});
