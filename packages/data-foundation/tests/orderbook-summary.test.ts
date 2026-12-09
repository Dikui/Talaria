/**
 * Spec tests for deterministic decimal.js OrderBookSummary extraction and wall bucketing.
 * Provenance: liquidations-and-orderbook-summary Ticket 02, spec.md.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type AnomalyReportInput,
  type AnomalyResolveInput,
  type ComponentHealthCheckInput,
  type HealthReporter,
  type Instrument,
} from "@talaria/types";
import {
  extractOrderBookSummary,
  extractOrderBookSummaryWithReason,
  type OrderBookRejectionDetail,
} from "../src/index.js";

const BINANCE_BTC_PERP: Instrument = {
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
  active: true,
};

const OKX_BTC_PERP: Instrument = {
  instrumentId: "OKX:BTC-USDT-PERP",
  venue: "okx",
  symbol: "BTC/USDT:USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "perpetual",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.0001"),
  priceScale: 1,
  qtyScale: 4,
  contractSize: assertDecimalStr("0.01"),
  active: true,
};

describe("extractOrderBookSummary (Ticket 02)", () => {
  it("computes BBO, spreadBps, ±0.5%/±2% depths, OBI, and price-band-bucketed walls without split-order distortion", () => {
    // bestBid = 9999, bestAsk = 10001 => mid = 10000, spread = 2 / 10000 * 10000 = 2 bps
    // wallBandPct = 0.05 => bandStep = roundToTick(10000 * 0.0005, 0.1) = 5
    // ±0.5% range: bids >= 9950, asks <= 10050
    // ±2.0% range: bids >= 9800, asks <= 10200
    //
    // Split bid wall cluster in bucket [9900, 9905) (index 1980):
    //   9900 * 3 + 9904 * 2 = 29700 + 19808 = 49508 (qty 5 => vwap 49508/5 = 9901.6)
    // Single isolated bid tick at 9850 * 4 = 39400 (< 49508)
    // Top bid at 9999 * 1 = 9999 (in ±0.5% and ±2%)
    // Out-of-range bid at 9700 * 100 = 970000 (excluded from ±2%)
    //
    // Bid depths:
    //   0.5% (>=9950): 9999 * 1 = 9999
    //   2.0% (>=9800): 9999 + 29700 + 19808 + 39400 = 98907
    //
    // Split ask wall cluster in bucket [10100, 10105) (index 2020):
    //   10100 * 2 + 10103 * 2 = 20200 + 20206 = 40406 (qty 4 => vwap 10101.5)
    // Single isolated ask tick at 10150 * 3 = 30450 (< 40406)
    // Top ask at 10001 * 2 = 20002 (in ±0.5% and ±2%)
    // Out-of-range ask at 10300 * 100 = 1030000 (excluded from ±2%)
    //
    // Ask depths:
    //   0.5% (<=10050): 20002
    //   2.0% (<=10200): 20002 + 20200 + 20206 + 30450 = 90858
    //
    // obi05Pct = (9999 - 20002) / (9999 + 20002) = -10003 / 30001 = -0.333422
    // obi20Pct = (98907 - 90858) / (98907 + 90858) = 8049 / 189765 = 0.042416
    const summary = extractOrderBookSummary({
      instrument: BINANCE_BTC_PERP,
      bids: [
        ["9700", "100"],
        ["9999", "1"],
        ["9900", "3"],
        ["9904", "2"],
        ["9850", "4"],
        ["0", "10"], // filtered
        ["9990", "-1"], // filtered
      ],
      asks: [
        ["10300", "100"],
        ["10150", "3"],
        ["10001", "2"],
        ["10100", "2"],
        ["10103", "2"],
      ],
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_000_050,
    });

    expect(summary).toEqual({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_000_050,
      bestBid: "9999",
      bestAsk: "10001",
      spreadBps: "2",
      bidDepth05Pct: "9999",
      askDepth05Pct: "20002",
      obi05Pct: "-0.333422",
      bidDepth20Pct: "98907",
      askDepth20Pct: "90858",
      obi20Pct: "0.042416",
      wallBandPct: "0.05",
      bidWallPrice: "9901.6",
      bidWallNotional: "49508",
      askWallPrice: "10101.5",
      askWallNotional: "40406",
    });
  });

  it("converts OKX contractSize to base coin before computing depths and walls", () => {
    // contractSize = 0.01 => 100 contracts = 1 BTC, 200 contracts = 2 BTC
    const summary = extractOrderBookSummary({
      instrument: OKX_BTC_PERP,
      bids: [
        ["10000", "100"], // 1 BTC => 10000 notional
        ["9900", "200"], // 2 BTC => 19800 notional
      ],
      asks: [
        ["10002", "100"], // 1 BTC => 10002 notional
        ["10100", "300"], // 3 BTC => 30300 notional
      ],
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_000_020,
      convertContractSize: true,
    });

    expect(summary).not.toBeNull();
    expect(summary?.bidDepth05Pct).toBe("10000");
    expect(summary?.bidDepth20Pct).toBe("29800");
    expect(summary?.askDepth05Pct).toBe("10002");
    expect(summary?.askDepth20Pct).toBe("40302");
    expect(summary?.bidWallPrice).toBe("9900");
    expect(summary?.bidWallNotional).toBe("19800");
    expect(summary?.askWallPrice).toBe("10100");
    expect(summary?.askWallNotional).toBe("30300");
  });

  it("breaks equal-notional wall ties toward mid and falls back when ±2% band has no levels", () => {
    // bestBid = 10000, bestAsk = 10000 => mid = 10000
    // Two bid buckets with identical notional = 10000:
    //   bucket 9950 * 1.005? Let's pick exact integers:
    //   9900 * 1 = 9900 (bucket 1980) vs 9950? Wait: 9900 * 1.01? Better:
    //   bid1: 9900 * 2 = 19800 (closer to mid = 10000)
    //   bid2: 9800? Wait: 9800 * 2 = 19600. Let's make 9900 * 1 = 9900, and 9850?
    //   GCD: 9900 * 1.0 = 9900, 9900? Wait: 9801 * 1 = 9801.
    //   With qtyStep 0.001: 9900 * 1 = 9900; 9800 * 1.010204... doesn't divide evenly.
    //   Easy exact tie: price 9900 * 2 = 19800 vs price 9800? No, 99 * 100 = 9900 vs 90 * 110 = 9900!
    //   Wait: 9900 * 1 = 9900, 9000 is outside ±2%. Within ±2% of 10000 ([9800, 10000]):
    //   9900 * 0.990 = 9801 -> 9900 * 0.990 = 9801, 9801 * 1.000 = 9801! Exact!
    const tieSummary = extractOrderBookSummary({
      instrument: BINANCE_BTC_PERP,
      bids: [
        ["9900", "0.99"], // notional = 9801 (closer to mid 9950)
        ["9801", "1"], // notional = 9801 (farther)
      ],
      asks: [["10000", "1"]],
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_000_010,
    });
    expect(tieSummary?.bidWallPrice).toBe("9900");
    expect(tieSummary?.bidWallNotional).toBe("9801");

    // Wide spread where ±2% around mid (10000) is [9800, 10200], and bestBid=9000, bestAsk=11000
    const wideSummary = extractOrderBookSummary({
      instrument: BINANCE_BTC_PERP,
      bids: [["9000", "1"]],
      asks: [["11000", "1"]],
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_000_010,
    });
    expect(wideSummary?.bidDepth05Pct).toBe("0");
    expect(wideSummary?.askDepth05Pct).toBe("0");
    expect(wideSummary?.obi05Pct).toBe("0");
    expect(wideSummary?.obi20Pct).toBe("0");
    expect(wideSummary?.bidWallPrice).toBe("9000");
    expect(wideSummary?.bidWallNotional).toBe("0");
    expect(wideSummary?.askWallPrice).toBe("11000");
    expect(wideSummary?.askWallNotional).toBe("0");
  });

  it("returns null on empty side or crossed book", () => {
    expect(
      extractOrderBookSummary({
        instrument: BINANCE_BTC_PERP,
        bids: [],
        asks: [["10000", "1"]],
        tsEvent: 1_700_000_000_000,
        tsAvailable: 1_700_000_000_010,
      }),
    ).toBeNull();

    expect(
      extractOrderBookSummary({
        instrument: BINANCE_BTC_PERP,
        bids: [["10005", "1"]],
        asks: [["10000", "1"]],
        tsEvent: 1_700_000_000_000,
        tsAvailable: 1_700_000_000_010,
      }),
    ).toBeNull();
  });

  it("emits structured rejection details and DATA_BOOK_CROSSED_OR_EMPTY anomaly when requested", () => {
    const rejections: OrderBookRejectionDetail[] = [];
    const reports: AnomalyReportInput[] = [];
    const resolves: AnomalyResolveInput[] = [];
    const checks: ComponentHealthCheckInput[] = [];
    const spy: HealthReporter = {
      reportAnomaly: (input) => reports.push(input),
      resolveAnomaly: (input) => resolves.push(input),
      recordComponentCheck: (check) => checks.push(check),
    };

    const emptyRes = extractOrderBookSummaryWithReason({
      instrument: BINANCE_BTC_PERP,
      bids: [],
      asks: [["10000", "1"]],
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_000_010,
      onReject: (r) => rejections.push(r),
      health: spy,
    });
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) {
      expect(emptyRes.rejection.reason).toBe("empty_bids");
    }

    const crossedRes = extractOrderBookSummaryWithReason({
      instrument: BINANCE_BTC_PERP,
      bids: [["10005", "1"]],
      asks: [["10000", "1"]],
      tsEvent: 1_700_000_000_020,
      tsAvailable: 1_700_000_000_030,
      onReject: (r) => rejections.push(r),
      health: spy,
    });
    expect(crossedRes.ok).toBe(false);
    if (!crossedRes.ok) {
      expect(crossedRes.rejection.reason).toBe("crossed_book");
      expect(crossedRes.rejection.bestBid).toBe("10005");
      expect(crossedRes.rejection.bestAsk).toBe("10000");
    }

    expect(rejections).toHaveLength(2);
    expect(reports).toHaveLength(2);
    expect(reports.every((r) => r.code === "DATA_BOOK_CROSSED_OR_EMPTY")).toBe(true);
    expect(reports.every((r) => r.severity === "error" && r.category === "data_integrity")).toBe(
      true,
    );
  });
});
