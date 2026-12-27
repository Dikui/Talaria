/**
 * Tests for CcxtOkxFeed (ctVal normalization, Rubik 3-tier stitching, ZIP archives),
 * deepened CcxtBinanceUsdmFeed (taker buy volume, mark/index/premium, Vision ZIPs),
 * and MultiVenueMarketFeed strict venue isolation.
 * Provenance: Ticket 02, spec.md, ADR-0003.
 * Scale: medium | Kind: spec
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import ccxt from "ccxt";
import {
  isFundingSettlementRecord,
  type DerivativeRecord,
  type MarketTickEvent,
} from "@talaria/types";
import {
  buildCcxtProxyOptions,
  CcxtBinanceUsdmFeed,
  CcxtOkxFeed,
  FileInstrumentCatalog,
  MultiVenueMarketFeed,
  OKX_EXCHANGE_MARKETS,
  extractZipTextEntries,
  type CcxtWsLike,
  type MarketFeed,
  type OkxFetchLike,
  type WebSocketLike,
} from "../src/index.js";
import { STALE_STREAM_ABORT_REASON } from "../src/feed-microstructure-helpers.js";

const tempDirs: string[] = [];

class IndexSocket extends EventTarget implements WebSocketLike {
  readonly requests: { id: string; op: string; args: { channel: string; instId: string }[] }[] = [];
  closed = false;

  send(data: string) {
    if (data !== "ping") this.requests.push(JSON.parse(data));
  }
  receive(frame: unknown) {
    this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(frame) }));
  }
  price(instId: string, idxPx: string) {
    this.receive({ arg: { channel: "index-tickers", instId }, data: [{ instId, idxPx, ts: "1760000000123" }] });
  }
  close() {
    this.closed = true;
    this.dispatchEvent(new Event("close"));
  }
}

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-okx-feed-"));
  tempDirs.push(dir);
  return dir;
}

function buildTestZip(fileName: string, content: string): Buffer {
  const data = Buffer.from(content, "utf8");
  const compressed = deflateRawSync(data);
  const nameBuf = Buffer.from(fileName, "utf8");

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8); // Deflate
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(data.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt32LE(compressed.length, 20);
  cdHeader.writeUInt32LE(data.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt32LE(0, 42);
  nameBuf.copy(cdHeader, 46);

  const cdOffset = localHeader.length + compressed.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, compressed, cdHeader, eocd]);
}

function jsonResponse(payload: unknown): Awaited<ReturnType<OkxFetchLike>> {
  return {
    ok: true,
    status: 200,
    async json() {
      return payload;
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  };
}

function binaryResponse(buf: Buffer): Awaited<ReturnType<OkxFetchLike>> {
  return {
    ok: true,
    status: 200,
    async json() {
      return {};
    },
    async arrayBuffer() {
      return Uint8Array.from(buf).buffer;
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("OKX & Binance Deep Connectors + MultiVenue Router (Ticket 02)", () => {
  it("extracts deflated ZIP CSV entries purely in memory", () => {
    const zip = buildTestZip("BTCUSDT-metrics.csv", "a,b,c\n1,2,3\n");
    const entries = extractZipTextEntries(zip);
    expect(entries).toEqual([{ fileName: "BTCUSDT-metrics.csv", text: "a,b,c\n1,2,3\n" }]);
  });

  it("normalizes OKX bars (ctVal & volCcyBase) and stitches 3-tier derivatives + module=3 funding ZIP", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;
    const nowTs = 1_760_000_000_000;
    const oldSinceTs = nowTs - 95 * 86_400_000;

    const fundingZip = buildTestZip(
      "BTC-USDT-SWAP-funding.csv",
      `instrument_name,funding_rate,realized_rate,funding_time\nBTC-USDT-SWAP,0.00018,0.00018,${oldSinceTs + 1000}\n`,
    );

    const seenUrls: string[] = [];
    const mockFetch: OkxFetchLike = async (url) => {
      seenUrls.push(url);
      if (url.includes("/api/v5/market/candles")) {
        return jsonResponse({
          code: "0",
          data: [
            [
              String(nowTs - 60_000),
              "90000.0",
              "90100.0",
              "89950.0",
              "90080.0",
              "150", // 150 contracts * 0.01 = 1.5 BTC
              "1.5",
              "135120.0",
              "1",
            ],
            [
              String(nowTs),
              "90080.0",
              "90120.0",
              "90070.0",
              "90110.0",
              "10",
              "0.1",
              "9011.0",
              "0", // unclosed -> must skip
            ],
          ],
        });
      }
      if (url.includes("/api/v5/market/history-candles")) {
        return jsonResponse({ code: "0", data: [] });
      }
      if (url.includes("/api/v5/public/funding-rate?")) {
        return jsonResponse({
          code: "0",
          data: [
            {
              fundingRate: "0.0001",
              fundingTime: String(nowTs - 3_600_000),
              nextFundingTime: String(nowTs + 25_200_000),
            },
          ],
        });
      }
      if (url.includes("/api/v5/public/market-data-history")) {
        return jsonResponse({
          code: "0",
          data: [
            {
              details: [
                {
                  groupDetails: [{ url: "https://static.okx.com/mock/funding.zip" }],
                },
              ],
            },
          ],
        });
      }
      if (url === "https://static.okx.com/mock/funding.zip") {
        return binaryResponse(fundingZip);
      }
      if (url.includes("/api/v5/public/funding-rate-history")) {
        return jsonResponse({ code: "0", data: [] });
      }
      if (url.includes("/api/v5/market/history-mark-price-candles")) {
        return jsonResponse({
          code: "0",
          data: seenUrls.filter((u) => u.includes("history-mark-price-candles")).length === 1
            ? [[String(nowTs - 60_000), "90000", "90100", "89950", "90090", "1"]]
            : [],
        });
      }
      if (url.includes("/api/v5/market/history-index-candles")) {
        return jsonResponse({
          code: "0",
          data: seenUrls.filter((u) => u.includes("history-index-candles")).length === 1
            ? [[String(nowTs - 60_000), "90000", "90050", "89950", "90000", "1"]]
            : [],
        });
      }
      if (url.includes("/api/v5/rubik/stat/contracts/open-interest-history")) {
        const ts = url.includes("period=1D")
          ? nowTs - 70 * 86_400_000
          : url.includes("period=1H")
            ? nowTs - 10 * 86_400_000
            : nowTs - 300_000;
        return jsonResponse({
          code: "0",
          data: [[String(ts), "900000", "9000.5", "810045000"]],
        });
      }
      if (url.includes("/api/v5/rubik/stat/taker-volume-contract")) {
        return jsonResponse({
          code: "0",
          data: [[String(nowTs - 300_000), "120.4", "185.6"]],
        });
      }
      if (url.includes("long-short")) {
        return jsonResponse({
          code: "0",
          data: [[String(nowTs - 300_000), "1.35"]],
        });
      }
      return jsonResponse({ code: "0", data: [] });
    };

    const feed = new CcxtOkxFeed({ fetchFn: mockFetch, now: () => nowTs });
    const bars = await feed.fetchHistoricalBars(okxBtc, "1m", { limit: 10 });
    expect(bars).toHaveLength(1);
    expect(bars[0]?.instrumentId).toBe("OKX:BTC-USDT-PERP");
    expect(bars[0]?.volume).toBe("1.5");
    expect(bars[0]?.quoteVolume).toBe("135120");

    const derivs = await feed.fetchHistoricalDerivatives(
      okxBtc,
      [
        "funding_rate",
        "mark_price",
        "index_price",
        "premium_index",
        "open_interest",
        "open_interest_value",
        "taker_buy_volume",
        "taker_sell_volume",
        "top_long_short_position_ratio",
        "top_long_short_account_ratio",
        "global_long_short_ratio",
      ],
      { sinceTs: oldSinceTs, untilTs: nowTs },
    );

    const byKind = new Map<string, typeof derivs>();
    for (const d of derivs) {
      const list = byKind.get(d.kind) ?? [];
      byKind.set(d.kind, [...list, d]);
    }

    expect(byKind.get("funding_rate")?.some((d) => d.value === "0.00018")).toBe(true);
    expect(byKind.get("funding_rate")?.some((d) => d.fundingIntervalHours === 8)).toBe(true);
    for (const funding of byKind.get("funding_rate") ?? []) {
      expect(funding.granularity).toBe("settlement");
      expect(isFundingSettlementRecord(funding)).toBe(true);
    }
    expect(byKind.get("mark_price")?.[0]?.value).toBe("90090");
    expect(byKind.get("index_price")?.[0]?.value).toBe("90000");
    expect(byKind.get("premium_index")?.[0]?.value).toBe("0.001");
    expect(byKind.get("open_interest")?.length).toBe(3); // 1D + 1H + 5m stitched
    expect(byKind.get("open_interest_value")?.[0]?.value).toBe("810045000");
    expect(byKind.get("taker_buy_volume")?.[0]?.value).toBe("185.6");
    expect(byKind.get("taker_sell_volume")?.[0]?.value).toBe("120.4");
    expect(byKind.get("top_long_short_position_ratio")?.[0]?.value).toBe("1.35");
  });

  it("extracts Binance taker buy volume, mark/index/premium, and Vision daily metrics ZIPs", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const binanceBtc = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const nowTs = 1_760_000_000_000;
    const oldDayTs = nowTs - 35 * 86_400_000;
    const oldIso = new Date(oldDayTs).toISOString().slice(0, 19).replace("T", " ");

    const visionZip = buildTestZip(
      "BTCUSDT-metrics.csv",
      `create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio\n${oldIso},BTCUSDT,75000.5,6750045000,1.12,1.45,1.25,1.08\n`,
    );

    const mockFetch: OkxFetchLike = async (url) => {
      if (url.includes("/fapi/v1/klines")) {
        return jsonResponse([
          [
            nowTs - 60_000,
            "90000.0",
            "90100.0",
            "89900.0",
            "90050.0",
            "10.500",
            nowTs - 1,
            "945525.0",
            120,
            "6.250",
            "562812.5",
            "0",
          ],
        ]);
      }
      if (url.includes("data.binance.vision")) {
        return binaryResponse(visionZip);
      }
      if (url.includes("/fapi/v1/markPriceKlines")) {
        return jsonResponse([[nowTs - 60_000, "90000", "90100", "89900", "90090"]]);
      }
      if (url.includes("/fapi/v1/indexPriceKlines")) {
        return jsonResponse([[nowTs - 60_000, "90000", "90050", "89950", "90000"]]);
      }
      if (url.includes("/futures/data/openInterestHist")) {
        return jsonResponse([
          { timestamp: nowTs - 300_000, sumOpenInterest: "81000.25", sumOpenInterestValue: "7290022500" },
        ]);
      }
      return jsonResponse([]);
    };

    const feed = new CcxtBinanceUsdmFeed({ fetchFn: mockFetch, now: () => nowTs });
    const bars = await feed.fetchHistoricalBars(binanceBtc, "1m", { limit: 1 });
    expect(bars).toHaveLength(1);
    expect(bars[0]?.takerBuyVolume).toBe("6.25");
    expect(bars[0]?.takerBuyQuoteVolume).toBe("562812.5");
    expect(bars[0]?.quoteVolume).toBe("945525");

    const derivs = await feed.fetchHistoricalDerivatives(
      binanceBtc,
      ["mark_price", "index_price", "premium_index", "open_interest", "open_interest_value", "top_long_short_position_ratio"],
      { sinceTs: oldDayTs - 86_400_000, untilTs: nowTs },
    );

    expect(derivs.some((d) => d.kind === "premium_index" && d.value === "0.001")).toBe(true);
    expect(derivs.some((d) => d.kind === "open_interest" && d.value === "75000.5")).toBe(true);
    expect(derivs.some((d) => d.kind === "open_interest" && d.value === "81000.25")).toBe(true);
    expect(derivs.some((d) => d.kind === "top_long_short_position_ratio" && d.value === "1.45")).toBe(true);
  });

  it("routes strictly by instrument.venue without cross-venue mixing", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxInst = catalog.get("OKX:BTC-USDT-PERP")!;
    const binanceInst = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const calls: string[] = [];

    const stubFeed = (name: string): MarketFeed => ({
      async fetchHistoricalBars(inst) {
        calls.push(`${name}:${inst.instrumentId}`);
        return [];
      },
      async fetchHistoricalDerivatives(inst) {
        calls.push(`${name}:deriv:${inst.instrumentId}`);
        return [];
      },
      async *streamBars() {},
    });

    const router = new MultiVenueMarketFeed({
      okx: stubFeed("okx"),
      binance: stubFeed("binance"),
    });

    await router.fetchHistoricalBars(okxInst, "1m");
    await router.fetchHistoricalBars(binanceInst, "1m");
    await router.fetchHistoricalDerivatives(okxInst, ["funding_rate"]);

    expect(calls).toEqual([
      "okx:OKX:BTC-USDT-PERP",
      "binance:BINANCE:BTC-USDT-PERP",
      "okx:deriv:OKX:BTC-USDT-PERP",
    ]);
  });

  // Scale: medium | Kind: regression | Provenance: binance-raw-http-and-pagination
  it("keeps Binance raw HTTP active after fetchHistoricalDerivatives and paginates funding, 30d stats, Vision seam, and >29d taker volumes", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const binanceBtc = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const nowTs = 1_760_000_000_000;
    const dayMs = 86_400_000;
    const seamDayTs = Math.floor((nowTs - 29 * dayMs - 12 * 3_600_000) / dayMs) * dayMs;
    const seamIso = new Date(seamDayTs + 300_000).toISOString().slice(0, 19).replace("T", " ");
    const veryOldSince = Date.UTC(2020, 7, 25); // before 2020-09-01 Vision start

    const visionZip = buildTestZip(
      "BTCUSDT-metrics.csv",
      `create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio\n${seamIso},BTCUSDT,70000.5,6300045000,1.1,1.4,1.2,1.05\n`,
    );

    const seenUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      seenUrls.push(url);

      if (url.includes("/fapi/v1/premiumIndex")) {
        return jsonResponse({ nextFundingTime: nowTs + 3_600_000 }) as unknown as Response;
      }
      if (url.includes("/fapi/v1/fundingRate")) {
        const parsed = new URL(url);
        const startTime = Number.parseInt(parsed.searchParams.get("startTime") ?? "0", 10);
        if (startTime <= seamDayTs) {
          const page1 = Array.from({ length: 1000 }, (_, i) => ({
            fundingTime: seamDayTs + i * 1_000,
            fundingRate: "0.0001",
          }));
          return jsonResponse(page1) as unknown as Response;
        }
        return jsonResponse([
          { fundingTime: seamDayTs + 1_000_000, fundingRate: "0.00015" },
        ]) as unknown as Response;
      }
      if (url.includes("/futures/data/openInterestHist")) {
        const parsed = new URL(url);
        const startTime = Number.parseInt(parsed.searchParams.get("startTime") ?? "0", 10);
        const liveStart = nowTs - 29 * dayMs;
        if (startTime <= liveStart) {
          const page1 = Array.from({ length: 500 }, (_, i) => ({
            timestamp: liveStart + i * 300_000,
            sumOpenInterest: "80000",
            sumOpenInterestValue: "7200000000",
          }));
          return jsonResponse(page1) as unknown as Response;
        }
        return jsonResponse([
          {
            timestamp: liveStart + 500 * 300_000,
            sumOpenInterest: "80500",
            sumOpenInterestValue: "7245000000",
          },
        ]) as unknown as Response;
      }
      if (url.includes("data.binance.vision")) {
        if (url.includes(new Date(seamDayTs).toISOString().slice(0, 10))) {
          return binaryResponse(visionZip) as unknown as Response;
        }
        return { ok: false, status: 404, async json() { return {}; }, async arrayBuffer() { return new ArrayBuffer(0); } } as unknown as Response;
      }
      if (url.includes("/fapi/v1/klines")) {
        const parsed = new URL(url);
        if (parsed.searchParams.get("interval") === "5m") {
          return jsonResponse([
            [seamDayTs + 300_000, "90000", "90100", "89900", "90050", "100", seamDayTs + 599_999, "9000000", 50, "65", "5850000", "0"],
          ]) as unknown as Response;
        }
        return jsonResponse([
          [nowTs - 60_000, "90000", "90100", "89900", "90050", "10", nowTs - 1, "900500", 10, "6", "540300", "0"],
        ]) as unknown as Response;
      }
      return jsonResponse([]) as unknown as Response;
    }) as typeof fetch;

    try {
      // Instantiate without fetchFn or restClient to mirror live production mode
      const feed = new CcxtBinanceUsdmFeed({ now: () => nowTs });

      const derivs = await feed.fetchHistoricalDerivatives(
        binanceBtc,
        ["funding_rate", "open_interest", "taker_buy_volume", "taker_sell_volume"],
        { sinceTs: veryOldSince, untilTs: nowTs },
      );

      // Must skip pre-2020-09-01 Vision days
      expect(seenUrls.some((u) => u.includes("2020-08-25"))).toBe(false);
      // Funding paginated past 1000 rows
      expect(derivs.filter((d) => d.kind === "funding_rate")).toHaveLength(1001);
      // Vision seam day (29.5d ago) + 2-page live OI (500 + 1)
      const oiRecs = derivs.filter((d) => d.kind === "open_interest");
      expect(oiRecs).toHaveLength(502);
      expect(oiRecs.some((d) => d.value === "70000.5")).toBe(true);
      // >29d taker buy/sell derived from 5m klines
      expect(derivs.some((d) => d.kind === "taker_buy_volume" && d.value === "65")).toBe(true);
      expect(derivs.some((d) => d.kind === "taker_sell_volume" && d.value === "35")).toBe(true);

      // Subsequent kline fetch must still use raw HTTP (extracting takerBuyVolume & quoteVolume)
      const bars = await feed.fetchHistoricalBars(binanceBtc, "1m", {
        sinceTs: nowTs - 120_000,
        untilTs: nowTs,
      });
      expect(bars).toHaveLength(1);
      expect(bars[0]?.takerBuyVolume).toBe("6");
      expect(bars[0]?.quoteVolume).toBe("900500");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // Scale: medium | Kind: regression | Provenance: okx-rubik-pagination-and-taker-5m
  it("paginates OKX Rubik open-interest beyond 100 rows and restricts taker volume to 5m", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;
    const nowTs = 1_760_000_000_000;
    const sinceTs = nowTs - 95 * 86_400_000;
    const takerPeriods: string[] = [];

    const mockFetch: OkxFetchLike = async (url) => {
      if (url.includes("/api/v5/rubik/stat/contracts/open-interest-history")) {
        const parsed = new URL(`https://www.okx.com${url}`);
        const period = parsed.searchParams.get("period");
        const end = Number.parseInt(parsed.searchParams.get("end") ?? "0", 10);
        if (period === "1H") {
          if (end > nowTs - 10 * 3_600_000) {
            const page1 = Array.from({ length: 100 }, (_, i) => [
              String(nowTs - (i + 1) * 3_600_000),
              "1000",
              "100",
              "9000000",
            ]);
            return jsonResponse({ code: "0", data: page1 });
          }
          const page2 = Array.from({ length: 20 }, (_, i) => [
            String(nowTs - (101 + i) * 3_600_000),
            "1000",
            "100",
            "9000000",
          ]);
          return jsonResponse({ code: "0", data: page2 });
        }
        return jsonResponse({ code: "0", data: [] });
      }
      if (url.includes("/api/v5/rubik/stat/taker-volume-contract")) {
        const parsed = new URL(`https://www.okx.com${url}`);
        const period = parsed.searchParams.get("period") ?? "";
        takerPeriods.push(period);
        const end = Number.parseInt(parsed.searchParams.get("end") ?? "0", 10);
        if (end > nowTs - 50 * 300_000) {
          const page1 = Array.from({ length: 100 }, (_, i) => [
            String(nowTs - (i + 1) * 300_000),
            "10",
            "15",
          ]);
          return jsonResponse({ code: "0", data: page1 });
        }
        return jsonResponse({
          code: "0",
          data: [[String(nowTs - 101 * 300_000), "11", "16"]],
        });
      }
      return jsonResponse({ code: "0", data: [] });
    };

    const feed = new CcxtOkxFeed({ fetchFn: mockFetch, now: () => nowTs });
    const derivs = await feed.fetchHistoricalDerivatives(
      okxBtc,
      ["open_interest", "taker_buy_volume", "taker_sell_volume"],
      { sinceTs, untilTs: nowTs },
    );

    expect(derivs.filter((d) => d.kind === "open_interest")).toHaveLength(120);
    expect(takerPeriods.length).toBeGreaterThan(0);
    expect(takerPeriods.every((p) => p === "5m")).toBe(true);
    expect(derivs.filter((d) => d.kind === "taker_buy_volume")).toHaveLength(101);
  });

  // Scale: medium | Kind: regression | Provenance: okx-1m-archive-cache-and-8h-aggregation
  it("triggers OKX module=2 1m ZIP archive with URL caching on <30d chunks and aggregates 4h into exact 8h bars", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;
    const nowTs = 1_760_000_000_000;
    const oldStart = nowTs - 45 * 86_400_000;
    const oldEnd = oldStart + 10 * 86_400_000; // <30d span, >30d ago

    const zipRows: string[] = [];
    for (let ts = oldStart; ts <= oldEnd; ts += 60_000) {
      zipRows.push(`${ts},90000,90100,89900,90050,100,1,90050,1`);
    }
    const oneMinZip = buildTestZip("BTC-USDT-SWAP-1m.csv", zipRows.join("\n"));

    let zipDownloads = 0;
    let historyCandles1mCalls = 0;

    const fourHourMs = 14_400_000;
    const eightHourMs = 28_800_000;
    const t8h = Math.floor((nowTs - 2 * eightHourMs) / eightHourMs) * eightHourMs;

    const mockFetch: OkxFetchLike = async (url) => {
      if (url.includes("/api/v5/public/market-data-history")) {
        return jsonResponse({
          code: "0",
          data: [{ details: [{ groupDetails: [{ url: "https://static.okx.com/mock/1m.zip" }] }] }],
        });
      }
      if (url === "https://static.okx.com/mock/1m.zip") {
        zipDownloads += 1;
        return binaryResponse(oneMinZip);
      }
      if (url.includes("/api/v5/market/history-candles")) {
        const parsed = new URL(`https://www.okx.com${url}`);
        const barParam = parsed.searchParams.get("bar");
        if (barParam === "1m") {
          historyCandles1mCalls += 1;
          return jsonResponse({ code: "0", data: [] });
        }
        if (barParam === "4H") {
          return jsonResponse({
            code: "0",
            data: [
              // Complete 8h bucket [t8h, t8h + 4h]
              [String(t8h + fourHourMs), "105", "120", "102", "115", "200", "2", "220", "1"],
              [String(t8h), "100", "110", "95", "105", "100", "1", "105", "1"],
              // Incomplete second 8h bucket (only 1 of 2 4h bars) -> must not emit
              [String(t8h + eightHourMs), "115", "118", "112", "116", "50", "0.5", "58", "1"],
            ],
          });
        }
      }
      return jsonResponse({ code: "0", data: [] });
    };

    const feed = new CcxtOkxFeed({ fetchFn: mockFetch, now: () => nowTs });

    const chunk1 = await feed.fetchHistoricalBars(okxBtc, "1m", {
      sinceTs: oldStart,
      untilTs: oldStart + 5 * 86_400_000,
    });
    const chunk2 = await feed.fetchHistoricalBars(okxBtc, "1m", {
      sinceTs: oldStart + 5 * 86_400_000,
      untilTs: oldEnd,
    });
    expect(chunk1.length).toBeGreaterThan(0);
    expect(chunk2.length).toBeGreaterThan(0);
    expect(zipDownloads).toBe(1);
    expect(historyCandles1mCalls).toBe(0);

    const bars8h = await feed.fetchHistoricalBars(okxBtc, "8h", {
      sinceTs: t8h,
      untilTs: t8h + eightHourMs,
    });
    expect(bars8h).toHaveLength(1);
    expect(bars8h[0]).toMatchObject({
      timeframe: "8h",
      tsEvent: t8h,
      open: "100",
      high: "120",
      low: "95",
      close: "115",
      volume: "3",
      quoteVolume: "325",
      isClosed: true,
    });
  });

  // Scale: medium | Kind: regression | Provenance: explicit-granularity-okx-and-binance-derivatives
  it("supports explicit native derivative granularity on OKX (4h) and Binance (1h)", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;
    const binanceBtc = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const nowTs = 1_760_000_000_000;
    const dayMs = 86_400_000;

    // 1) OKX explicit granularity="4h": uses period=4H for OI, top L/S, and taker-volume-contract; skips global_long_short_ratio
    const okxUrls: string[] = [];
    const okxFeed = new CcxtOkxFeed({
      now: () => nowTs,
      fetchFn: (async (url) => {
        okxUrls.push(url);
        if (url.includes("/api/v5/rubik/stat/contracts/open-interest-history")) {
          return jsonResponse({ code: "0", data: [[String(nowTs - 14_400_000), "500", "50", "4500000"]] });
        }
        if (url.includes("/api/v5/rubik/stat/contracts/long-short-position-ratio-contract-top-trader")) {
          return jsonResponse({ code: "0", data: [[String(nowTs - 14_400_000), "1.35"]] });
        }
        if (url.includes("/api/v5/rubik/stat/taker-volume-contract")) {
          return jsonResponse({ code: "0", data: [[String(nowTs - 14_400_000), "120", "180"]] });
        }
        return jsonResponse({ code: "0", data: [] });
      }) as OkxFetchLike,
    });

    const okx4h = await okxFeed.fetchHistoricalDerivatives(
      okxBtc,
      [
        "open_interest",
        "top_long_short_position_ratio",
        "global_long_short_ratio",
        "taker_buy_volume",
        "taker_sell_volume",
      ],
      { sinceTs: nowTs - 10 * dayMs, untilTs: nowTs, granularity: "4h" },
    );

    expect(okxUrls.some((u) => u.includes("open-interest-history") && u.includes("period=4H"))).toBe(true);
    expect(okxUrls.some((u) => u.includes("taker-volume-contract") && u.includes("period=4H"))).toBe(true);
    expect(okxUrls.some((u) => u.includes("long-short-account-ratio?"))).toBe(false);
    expect(okx4h.length).toBe(4);
    expect(okx4h.every((r) => r.granularity === "4h")).toBe(true);

    // 2) Binance explicit granularity="1h": uses interval=1h for mark/index/klines & period=1h for 30d stats, skips Vision 5m ZIP
    const binanceUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      binanceUrls.push(url);
      if (url.includes("/fapi/v1/markPriceKlines")) {
        return jsonResponse([[nowTs - 3_600_000, "90000", "90100", "89900", "90050", "0"]]);
      }
      if (url.includes("/fapi/v1/indexPriceKlines")) {
        return jsonResponse([[nowTs - 3_600_000, "89950", "90050", "89850", "90000", "0"]]);
      }
      if (url.includes("/futures/data/openInterestHist")) {
        return jsonResponse([{ timestamp: nowTs - 3_600_000, sumOpenInterest: "75000" }]);
      }
      if (url.includes("/futures/data/takerlongshortRatio")) {
        return jsonResponse([{ timestamp: nowTs - 3_600_000, buyVol: "210", sellVol: "190" }]);
      }
      return jsonResponse([]);
    }) as typeof fetch;

    try {
      const bnFeed = new CcxtBinanceUsdmFeed({ now: () => nowTs });
      const bn1h = await bnFeed.fetchHistoricalDerivatives(
        binanceBtc,
        ["mark_price", "index_price", "open_interest", "taker_buy_volume", "taker_sell_volume"],
        { sinceTs: nowTs - 10 * dayMs, untilTs: nowTs, granularity: "1h" },
      );
      expect(binanceUrls.some((u) => u.includes("markPriceKlines") && u.includes("interval=1h"))).toBe(true);
      expect(binanceUrls.some((u) => u.includes("openInterestHist") && u.includes("period=1h"))).toBe(true);
      expect(binanceUrls.some((u) => u.includes("data.binance.vision"))).toBe(false);
      expect(bn1h.length).toBe(5);
      expect(bn1h.every((r) => r.granularity === "1h")).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // Scale: medium | Kind: regression | Provenance: P1-3-okx-spot-vs-perp-volume-units
  it("normalizes identical base volume across OKX SPOT/PERP historical raw REST/archive and CCXT WS", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxSpot = OKX_EXCHANGE_MARKETS.find((i) => i.instrumentId === "OKX:BTC-USDT-SPOT")!;
    const okxPerp = catalog.get("OKX:BTC-USDT-PERP")!;
    const t0 = 1_760_000_040_000;
    const t1 = t0 + 60_000;
    const nowTs = t1 + 120_000;

    // 1) Historical raw REST:
    // - SPOT 9-col: [ts, o, h, l, c, vol(base), volCcy(quote), volCcyQuote(quote), confirm]
    // - SWAP 9-col: [ts, o, h, l, c, vol(contracts), volCcy(base), volCcyQuote(quote), confirm]
    const restFeed = new CcxtOkxFeed({
      now: () => nowTs,
      fetchFn: async (url) => {
        if (url.includes("/api/v5/market/candles")) {
          if (url.includes("instId=BTC-USDT&")) {
            return jsonResponse({
              code: "0",
              data: [[String(t0), "90000", "90100", "89900", "90050", "1.5", "135075", "135075", "1"]],
            });
          }
          if (url.includes("instId=BTC-USDT-SWAP")) {
            return jsonResponse({
              code: "0",
              data: [[String(t0), "90000", "90100", "89900", "90050", "150", "", "135075", "1"]],
            });
          }
        }
        return jsonResponse({ code: "0", data: [] });
      },
    });

    const spotHist = await restFeed.fetchHistoricalBars(okxSpot, "1m", { limit: 1 });
    const perpHist = await restFeed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 });
    expect(spotHist).toHaveLength(1);
    expect(perpHist).toHaveLength(1);
    expect(spotHist[0]?.volume).toBe("1.5");
    expect(spotHist[0]?.quoteVolume).toBe("135075");
    expect(perpHist[0]?.volume).toBe("1.5");
    expect(perpHist[0]?.quoteVolume).toBe("135075");

    // 2) CCXT unified watchOHLCV 6-element [ts, o, h, l, c, baseVol] for both SPOT and PERP
    const makeWsStream = (inst: typeof okxSpot): Promise<readonly MarketTickEvent[]> => {
      let step = 0;
      const wsFeed = new CcxtOkxFeed({
        now: () => nowTs,
        wsClient: {
          async watchOHLCV() {
            step += 1;
            if (step === 1) {
              return [[t0, 90000, 90100, 89900, 90050, 1.5]];
            }
            return [
              [t0, 90000, 90100, 89900, 90050, 1.5],
              [t1, 90050, 90080, 90020, 90060, 0.25],
            ];
          },
        },
      });
      return (async () => {
        const ac = new AbortController();
        const events: MarketTickEvent[] = [];
        for await (const evt of wsFeed.streamBars(inst, "1m", ac.signal)) {
          events.push(evt);
          if (evt.isBarClosed) {
            ac.abort();
            break;
          }
        }
        return events;
      })();
    };

    const spotWsEvents = await makeWsStream(okxSpot);
    const perpWsEvents = await makeWsStream(okxPerp);
    const spotWsClosed = spotWsEvents.find((e) => e.isBarClosed)!;
    const perpWsClosed = perpWsEvents.find((e) => e.isBarClosed)!;

    expect(spotWsClosed.bar.volume).toBe("1.5");
    expect(perpWsClosed.bar.volume).toBe("1.5");
    expect(new Set([
      spotHist[0]!.volume,
      spotWsClosed.bar.volume,
      perpHist[0]!.volume,
      perpWsClosed.bar.volume,
    ])).toEqual(new Set(["1.5"]));
  });

  // Scale: medium | Kind: regression | Provenance: P1-5-okx-partial-pagination-meta
  it("reports degraded=true and bar-only coveredRanges on partial OKX pagination failure or maxPages cap via MultiVenueMarketFeed", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;
    const m1Ms = 60_000;
    const endBarTs = 1_760_000_040_000;
    const nowTs = endBarTs + 2 * m1Ms;
    const sinceTs = endBarTs - 250 * m1Ms;

    // Case A: page 0 succeeds (100 bars), page 1 fails with HTTP 500
    let pageCalls = 0;
    const partialFailOkx = new CcxtOkxFeed({
      now: () => nowTs,
      fetchFn: async (url) => {
        if (url.includes("/api/v5/market/history-candles")) {
          pageCalls += 1;
          if (pageCalls === 1) {
            const rows = Array.from({ length: 100 }, (_, i) => {
              const ts = endBarTs - i * m1Ms;
              return [String(ts), "90000", "90100", "89900", "90050", "100", "1", "90050", "1"];
            });
            return jsonResponse({ code: "0", data: rows });
          }
          return {
            ok: false,
            status: 500,
            async json() {
              return {};
            },
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          };
        }
        return jsonResponse({ code: "0", data: [] });
      },
    });
    const routerA = new MultiVenueMarketFeed({ okx: partialFailOkx });
    const resA = await routerA.fetchHistoricalBarsWithMeta(okxBtc, "1m", {
      sinceTs,
      untilTs: endBarTs,
    });
    expect(resA.degraded).toBe(true);
    expect(resA.bars).toHaveLength(100);
    expect(resA.coveredRanges).toEqual([
      { startTs: endBarTs - 99 * m1Ms, endTs: endBarTs + m1Ms },
    ]);

    // Case B: limit=150 -> maxPages=3, each page returns 40 bars (120 < 150) without reaching sinceTs
    let maxPageCalls = 0;
    const maxPagesOkx = new CcxtOkxFeed({
      now: () => nowTs,
      fetchFn: async (url) => {
        if (url.includes("/api/v5/market/history-candles")) {
          const offset = maxPageCalls * 40;
          maxPageCalls += 1;
          const rows = Array.from({ length: 40 }, (_, i) => {
            const ts = endBarTs - (offset + i) * m1Ms;
            return [String(ts), "90000", "90100", "89900", "90050", "100", "1", "90050", "1"];
          });
          return jsonResponse({ code: "0", data: rows });
        }
        return jsonResponse({ code: "0", data: [] });
      },
    });
    const routerB = new MultiVenueMarketFeed({ okx: maxPagesOkx });
    const resB = await routerB.fetchHistoricalBarsWithMeta(okxBtc, "1m", {
      sinceTs: endBarTs - 500 * m1Ms,
      untilTs: endBarTs,
      limit: 150,
    });
    expect(maxPageCalls).toBe(3);
    expect(resB.degraded).toBe(true);
    expect(resB.bars).toHaveLength(120);
    expect(resB.coveredRanges).toEqual([
      { startTs: endBarTs - 119 * m1Ms, endTs: endBarTs + m1Ms },
    ]);
  });

  it("subscribes to the OKX underlying even if the perpetual has no spot listing", async () => {
    const socket = new IndexSocket();
    const feed = new CcxtOkxFeed({
      indexWsFactory: () => socket,
      wsClient: {
        async watchOHLCV() { return []; },
        async watchTicker() { throw new ccxt.BadSymbol("no ONLY/USDT spot market"); },
      },
    });
    const swap = {
      ...OKX_EXCHANGE_MARKETS[0]!,
      instrumentId: "OKX:ONLY-USDT-PERP", baseAsset: "ONLY", symbol: "ONLY/USDT:USDT",
    };
    const stream = feed.streamDerivatives(swap, ["index_price"])[Symbol.asyncIterator]();
    try {
      const tick = stream.next();
      socket.dispatchEvent(new Event("open"));
      socket.price("ONLY-USDT", "0.00001234567");
      expect((await tick).value).toMatchObject({
        instrumentId: swap.instrumentId, kind: "index_price", value: "0.00001234567", tsEvent: 1760000000123,
      });
      expect(socket.requests).toMatchObject([
        { op: "subscribe", args: [{ channel: "index-tickers", instId: "ONLY-USDT" }] },
      ]);
    } finally {
      await stream.return?.();
      await feed.close();
    }
  });

  it("shares index channels and sends an unsubscribe only after the last reader leaves", async () => {
    const socket = new IndexSocket();
    const feed = new CcxtOkxFeed({ indexWsFactory: () => socket });
    const controllers = [new AbortController(), new AbortController(), new AbortController()];
    const streams = controllers.map((controller, i) =>
      feed.streamDerivatives(OKX_EXCHANGE_MARKETS[i === 2 ? 1 : 0]!, ["index_price"], controller.signal)
        [Symbol.asyncIterator](),
    );
    try {
      const first = streams.map((stream) => stream.next());
      socket.dispatchEvent(new Event("open"));
      socket.price("BTC-USDT", "91000.5");
      socket.price("ETH-USDT", "3100.9");
      expect((await Promise.all(first)).map((result) => result.value.value)).toEqual([
        "91000.5", "91000.5", "3100.9",
      ]);
      controllers[0]!.abort();
      expect(socket.requests.map((r) => r.op)).toEqual(["subscribe", "subscribe"]);
      const pending = streams[1]!.next();
      controllers[1]!.abort();
      expect((await pending).done).toBe(true);
      expect(socket.requests.at(-1)).toMatchObject({
        op: "unsubscribe", args: [{ channel: "index-tickers", instId: "BTC-USDT" }],
      });
      expect(socket.closed).toBe(false);
      socket.price("ETH-USDT", "3101");
      expect((await streams[2]!.next()).value.value).toBe("3101");
      controllers[2]!.abort();
      expect(socket.requests.at(-1)).toMatchObject({ op: "unsubscribe", args: [{ instId: "ETH-USDT" }] });
      expect(socket.closed).toBe(true);
    } finally {
      controllers.forEach((controller) => controller.abort());
      await Promise.all(streams.map((stream) => stream.return?.()));
      await feed.close();
    }
  });

  it("preserves the order of native index frames when the reader temporarily pauses", async () => {
    const socket = new IndexSocket();
    const feed = new CcxtOkxFeed({ indexWsFactory: () => socket });
    const stream = feed.streamDerivatives(OKX_EXCHANGE_MARKETS[0]!, ["index_price"])[Symbol.asyncIterator]();
    try {
      const first = stream.next();
      socket.dispatchEvent(new Event("open"));
      socket.price("BTC-USDT", "91234");
      expect((await first).value.value).toBe("91234");
      socket.price("BTC-USDT", "91235");
      socket.price("BTC-USDT", "91236");
      expect((await stream.next()).value.value).toBe("91235");
      expect((await stream.next()).value.value).toBe("91236");
    } finally {
      await stream.return?.();
      await feed.close();
    }
  });

  it("terminates a silent index socket within the transport watchdog window", async () => {
    vi.useFakeTimers();
    const socket = new IndexSocket();
    const feed = new CcxtOkxFeed({ indexWsFactory: () => socket });
    const controller = new AbortController();
    const stream = feed.streamDerivatives(OKX_EXCHANGE_MARKETS[0]!, ["index_price"], controller.signal)
      [Symbol.asyncIterator]();
    try {
      const outcome = stream.next().catch((error: Error) => error.message);
      socket.dispatchEvent(new Event("open"));
      await vi.advanceTimersByTimeAsync(19_000);
      expect(socket.closed).toBe(true);
      expect(await outcome).toMatch(/timeout/i);
    } finally {
      controller.abort();
      await stream.return?.();
      await feed.close();
      vi.useRealTimers();
    }
  });

  it("ignores a previous socket's late frames and closes a pending read cleanly on shutdown", async () => {
    const sockets: IndexSocket[] = [];
    const feed = new CcxtOkxFeed({ indexWsFactory: () => {
      const socket = new IndexSocket();
      sockets.push(socket);
      return socket;
    } });
    const subscribe = () => feed.streamDerivatives(OKX_EXCHANGE_MARKETS[0]!, ["index_price"])[Symbol.asyncIterator]();
    const first = subscribe();
    const abandoned = first.next();
    sockets[0]!.close();
    await expect(abandoned).rejects.toThrow(/disconnected/);
    const second = subscribe();
    const fresh = second.next();
    sockets[1]!.dispatchEvent(new Event("open"));
    sockets[0]!.price("BTC-USDT", "1000");
    sockets[1]!.price("BTC-USDT", "2000");
    expect((await fresh).value.value).toBe("2000");
    const [stopped] = await Promise.all([second.next(), feed.close()]);
    expect(stopped.done).toBe(true);
    expect(sockets[1]!.closed).toBe(true);
    expect((await subscribe().next()).done).toBe(true);
    expect(sockets).toHaveLength(2);
  });

  it("detects a stalled index while another index keeps the same socket alive", async () => {
    vi.useFakeTimers();
    const socket = new IndexSocket();
    const feed = new CcxtOkxFeed({ indexWsFactory: () => socket });
    const controller = new AbortController();
    const [btc, eth] = [0, 1].map((i) =>
      feed.streamDerivatives(OKX_EXCHANGE_MARKETS[i]!, ["index_price"], controller.signal)[Symbol.asyncIterator](),
    );
    try {
      const stalled = btc!.next().catch((error: Error) => error.message);
      const active = eth!.next();
      socket.dispatchEvent(new Event("open"));
      for (let second = 0; second < 80; second += 5) {
        socket.price("ETH-USDT", "3123");
        await vi.advanceTimersByTimeAsync(5_000);
        if (second < 60) expect(socket.requests).toHaveLength(2);
      }
      expect(socket.requests.at(-1)).toMatchObject({ op: "unsubscribe", args: [{ instId: "BTC-USDT" }] });
      expect(await stalled).toMatch(/BTC-USDT.*timeout/);
      expect((await active).value).toMatchObject({ kind: "index_price", value: "3123" });
      expect(socket.closed).toBe(false);
    } finally {
      controller.abort();
      await Promise.all([btc!.return?.(), eth!.return?.()]);
      await feed.close();
      vi.useRealTimers();
    }
  });

  it("keeps live mark prices when OKX rejects only the index subscription", async () => {
    const socket = new IndexSocket();
    const feed = new CcxtOkxFeed({
      indexWsFactory: () => socket,
      wsClient: {
        async watchOHLCV() { return []; },
        async watchMarkPrice() {
          await new Promise<void>((resolve) => setImmediate(resolve));
          return { markPrice: "91234.5", timestamp: 1_760_000_000_123 };
        },
      },
    });
    const stream = feed.streamDerivatives(OKX_EXCHANGE_MARKETS[0]!, ["mark_price", "index_price"])
      [Symbol.asyncIterator]();
    try {
      const first = stream.next();
      socket.dispatchEvent(new Event("open"));
      socket.receive({ id: socket.requests[0]!.id, event: "error", code: "60018", msg: "Unknown index" });
      expect((await first).value).toMatchObject({ kind: "mark_price", value: "91234.5" });
      expect((await stream.next()).value).toMatchObject({ kind: "mark_price" });
    } finally {
      await stream.return?.();
      await feed.close();
    }
  });

  it("releases an injected ticker client's shared subscription when the final iterator returns", async () => {
    const unsubscribed: string[] = [];
    const feed = new CcxtOkxFeed({
      wsClient: {
        async watchOHLCV() { return []; },
        async watchTicker() {
          return { info: { instId: "BTC-USDT", idxPx: "91200.3", ts: "1760000000123" } };
        },
        async unWatchTicker(symbol, { channel }) {
          unsubscribed.push(`${channel}:${symbol}`);
        },
      },
    });
    const subscribe = () => feed.streamDerivatives(OKX_EXCHANGE_MARKETS[0]!, ["index_price"])[Symbol.asyncIterator]();
    const one = subscribe();
    const two = subscribe();
    try {
      await Promise.all([one.next(), two.next()]);
      await one.return?.();
      expect(unsubscribed).toEqual([]);
      await two.return?.();
      expect(unsubscribed).toEqual(["index-tickers:BTC/USDT"]);
    } finally {
      await feed.close();
    }
  });

  // ADR-0017: the Hub pins each derivative separately. OKX mark-price has no idxPx.
  it("receives the native OKX index for an index-only perpetual subscription", async () => {
    const btc = OKX_EXCHANGE_MARKETS[0]!;
    const feed = new CcxtOkxFeed({
      now: () => 1_760_000_000_300,
      wsClient: {
        async watchOHLCV() { return []; },
        async watchMarkPrice() { throw new Error("unexpected swap subscription"); },
        async watchTicker(symbol, params) {
          expect(symbol).toBe("BTC/USDT");
          expect(params.channel).toBe("index-tickers");
          return {
            symbol,
            info: { instId: "BTC-USDT", idxPx: "90123.4567", ts: "1760000000123" },
          };
        },
      },
    });
    const rows: DerivativeRecord[] = [];
    for await (const record of feed.streamDerivatives(btc, ["index_price"])) {
      rows.push(record);
      break;
    }
    await feed.close();
    expect(rows).toEqual([{
      instrumentId: "OKX:BTC-USDT-PERP",
      kind: "index_price",
      value: "90123.4567",
      tsEvent: 1_760_000_000_123,
      tsAvailable: 1_760_000_000_300,
    }]);
  });

  it.each([
    { instId: "ETH-USDT", idxPx: "3100.01", ts: "1760000000123" },
    { instId: "BTC-USDT", idxPx: "0", ts: "1760000000123" },
    { instId: "BTC-USDT", idxPx: "90123.45", ts: "" },
    { instId: "BTC-USDT", ts: "1760000000123" },
  ])("rejects an invalid OKX index frame %j", async (info) => {
    const feed = new CcxtOkxFeed({
      wsClient: {
        async watchOHLCV() { return []; },
        async watchTicker() { return { info }; },
      },
    });
    const stream = feed.streamDerivatives(OKX_EXCHANGE_MARKETS[0]!, ["index_price"]);
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow("Invalid OKX index-tickers");
    await feed.close();
  });

  it("keeps concurrent OKX index and mark updates independent across successive frames", async () => {
    const eth = OKX_EXCHANGE_MARKETS[1]!;
    const ts = 1_760_000_000_000;
    let marks = 0;
    let indices = 0;
    const feed = new CcxtOkxFeed({
      wsClient: {
        async watchOHLCV() { return []; },
        async watchMarkPrice(symbol) {
          expect(symbol).toBe("ETH/USDT:USDT");
          if (++marks > 2) throw new Error("index stream did not advance");
          return { markPrice: "3170.21", timestamp: ts + marks };
        },
        async watchTicker(symbol, params) {
          expect(symbol).toBe("ETH/USDT");
          expect(params.channel).toBe("index-tickers");
          if (++indices > 2) throw new Error("mark stream did not advance");
          return { indexPrice: "3167.04", timestamp: ts + 10 + indices };
        },
      },
    });
    const rows: DerivativeRecord[] = [];
    for await (const record of feed.streamDerivatives(eth, ["index_price", "mark_price"])) {
      rows.push(record);
      if (rows.length === 4) break;
    }
    await feed.close();
    expect(rows.map((r) => [r.kind, r.value, r.tsEvent]).sort()).toEqual([
      ["index_price", "3167.04", ts + 11],
      ["index_price", "3167.04", ts + 12],
      ["mark_price", "3170.21", ts + 1],
      ["mark_price", "3170.21", ts + 2],
    ]);
  });

  it("propagates an OKX index disconnection even while the mark channel is silent", async () => {
    const feed = new CcxtOkxFeed({
      wsClient: {
        async watchOHLCV() { return []; },
        watchMarkPrice: () => new Promise<never>(() => {}),
        async watchTicker() { throw new Error("index disconnected"); },
      },
    });
    const stream = feed.streamDerivatives(OKX_EXCHANGE_MARKETS[0]!, ["mark_price", "index_price"]);
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow("index disconnected");
    await feed.close();
  });

  // Scale: medium | Kind: regression | Provenance: P1-8-okx-stream-derivatives-lazy-ws-and-cleanup
  it("runs OKX streamDerivatives REST poller in default lazy WS mode, cleans up abort listeners, and propagates WS errors immediately", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;
    const nowTs = 1_760_000_000_000;

    // 1) Default lazy WS creation (no wsClient injected) still runs REST poller for all REST-polled kinds
    let oiPolls = 0;
    const lazyFeed = new CcxtOkxFeed({
      derivPollIntervalMs: 5,
      now: () => nowTs,
      fetchFn: async (url) => {
        if (url.includes("/api/v5/public/open-interest")) {
          oiPolls += 1;
          return jsonResponse({
            code: "0",
            data: [{ oiCcy: "1234.5", oiUsd: "111105000", ts: String(nowTs - 1_000) }],
          });
        }
        if (url.includes("/api/v5/public/funding-rate?")) {
          return jsonResponse({
            code: "0",
            data: [
              {
                fundingRate: "0.00012",
                fundingTime: String(nowTs - 60_000),
                nextFundingTime: String(nowTs + 28_740_000),
              },
            ],
          });
        }
        if (url.includes("/api/v5/rubik/stat/contracts/long-short-position-ratio-contract-top-trader")) {
          return jsonResponse({ code: "0", data: [[String(nowTs - 300_000), "1.42"]] });
        }
        if (url.includes("/api/v5/rubik/stat/contracts/long-short-account-ratio")) {
          return jsonResponse({ code: "0", data: [[String(nowTs - 300_000), "1.18"]] });
        }
        if (url.includes("/api/v5/rubik/stat/taker-volume-contract")) {
          return jsonResponse({ code: "0", data: [[String(nowTs - 300_000), "150", "210"]] });
        }
        return jsonResponse({ code: "0", data: [] });
      },
    });

    const ac = new AbortController();
    const trackedListeners = new Set<unknown>();
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((
      type: string,
      listener: Parameters<AbortSignal["addEventListener"]>[1],
      opts?: Parameters<AbortSignal["addEventListener"]>[2],
    ) => {
      if (type === "abort") trackedListeners.add(listener);
      return origAdd(type, listener, opts);
    }) as typeof ac.signal.addEventListener;
    ac.signal.removeEventListener = ((
      type: string,
      listener: Parameters<AbortSignal["removeEventListener"]>[1],
      opts?: Parameters<AbortSignal["removeEventListener"]>[2],
    ) => {
      if (type === "abort") trackedListeners.delete(listener);
      return origRemove(type, listener, opts);
    }) as typeof ac.signal.removeEventListener;

    const seenKinds = new Set<string>();
    const records: DerivativeRecord[] = [];
    for await (const rec of lazyFeed.streamDerivatives(
      okxBtc,
      [
        "open_interest",
        "open_interest_value",
        "funding_rate",
        "top_long_short_position_ratio",
        "global_long_short_ratio",
        "taker_buy_volume",
        "taker_sell_volume",
      ],
      ac.signal,
    )) {
      records.push(rec);
      seenKinds.add(rec.kind);
      // Wait for at least 3 poll cycles to verify zero abort-listener accumulation
      if (oiPolls >= 3 && seenKinds.size >= 7) {
        expect(trackedListeners.size).toBe(1);
        ac.abort();
        break;
      }
    }
    expect(trackedListeners.size).toBe(0);
    expect(seenKinds).toEqual(
      new Set([
        "open_interest",
        "open_interest_value",
        "funding_rate",
        "top_long_short_position_ratio",
        "global_long_short_ratio",
        "taker_buy_volume",
        "taker_sell_volume",
      ]),
    );
    await lazyFeed.close();

    // 2) Immediate error propagation when WS fails while REST poller has a 60s sleep
    const failingWs: CcxtWsLike = {
      async watchOHLCV() {
        return [];
      },
      async watchMarkPrice() {
        await new Promise((r) => setTimeout(r, 10));
        throw new Error("okx ws failed");
      },
    };
    const errFeed = new CcxtOkxFeed({
      wsClient: failingWs,
      derivPollIntervalMs: 60_000,
      now: () => nowTs,
      fetchFn: async () => jsonResponse({ code: "0", data: [] }),
    });
    const startedAt = Date.now();
    await expect(async () => {
      for await (const _rec of errFeed.streamDerivatives(okxBtc, ["mark_price", "open_interest"])) {
        // consume
      }
    }).rejects.toThrow("okx ws failed");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("sets live funding_rate tsEvent <= tsAvailable and stores fundingTime as nextFundingTs", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;
    const nowTs = 1_760_000_000_000;
    const fundingTime = nowTs + 4 * 3_600_000; // +4h upcoming settlement
    const nextFundingTime = nowTs + 12 * 3_600_000; // +12h settlement after next

    const feed = new CcxtOkxFeed({
      derivPollIntervalMs: 5,
      now: () => nowTs,
      fetchFn: async (url) => {
        if (url.includes("/api/v5/public/funding-rate?")) {
          return jsonResponse({
            code: "0",
            data: [
              {
                fundingRate: "0.00015",
                fundingTime: String(fundingTime),
                nextFundingTime: String(nextFundingTime),
              },
            ],
          });
        }
        return jsonResponse({ code: "0", data: [] });
      },
    });

    const ac = new AbortController();
    let fundingRec: DerivativeRecord | undefined;
    for await (const rec of feed.streamDerivatives(okxBtc, ["funding_rate"], ac.signal)) {
      fundingRec = rec;
      ac.abort();
      break;
    }
    await feed.close();

    expect(fundingRec).toBeDefined();
    expect(fundingRec!.tsAvailable).toBe(nowTs);
    expect(fundingRec!.tsEvent).toBeLessThanOrEqual(fundingRec!.tsAvailable);
    expect(fundingRec!.nextFundingTs).toBe(fundingTime);
    expect(fundingRec!.fundingIntervalHours).toBe(8);
    expect(fundingRec!.granularity).toBe("predicted");
    expect(isFundingSettlementRecord(fundingRec!)).toBe(false);
  });

  it("aborts hanging watchOHLCV promptly and closes wsClient only on STALE_STREAM_ABORT_REASON", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;

    // Case A: normal abort exits promptly without closing shared wsClient
    let normalCloseCalls = 0;
    const hangingNormalWs: CcxtWsLike = {
      async watchOHLCV() {
        return new Promise<never>(() => {});
      },
      async close() {
        normalCloseCalls += 1;
      },
    };
    const normalFeed = new CcxtOkxFeed({ wsClient: hangingNormalWs });
    const normalAc = new AbortController();
    const normalIter = normalFeed.streamBars(okxBtc, "1h", normalAc.signal)[Symbol.asyncIterator]();
    const normalNextPromise = normalIter.next();
    await new Promise((r) => setTimeout(r, 15));
    normalAc.abort();
    const normalStep = await normalNextPromise;
    expect(normalStep.done).toBe(true);
    expect(normalCloseCalls).toBe(0);

    // Case B: STALE_STREAM_ABORT_REASON exits promptly AND resets wsClient via close()
    let staleCloseCalls = 0;
    const hangingStaleWs: CcxtWsLike = {
      async watchOHLCV() {
        return new Promise<never>(() => {});
      },
      async close() {
        staleCloseCalls += 1;
      },
    };
    const staleFeed = new CcxtOkxFeed({ wsClient: hangingStaleWs });
    const staleAc = new AbortController();
    const staleIter = staleFeed.streamBars(okxBtc, "1h", staleAc.signal)[Symbol.asyncIterator]();
    const staleNextPromise = staleIter.next();
    await new Promise((r) => setTimeout(r, 15));
    staleAc.abort(STALE_STREAM_ABORT_REASON);
    const staleStep = await staleNextPromise;
    expect(staleStep.done).toBe(true);
    expect(staleCloseCalls).toBe(1);
  });

  it("keeps CCXT market discovery on REST while its socket uses the streaming proxy", async () => {
    const proxyUrl = "http://127.0.0.1:7897";
    const wsProxyUrl = "http://127.0.0.1:17987";
    const btc = new FileInstrumentCatalog(makeTempDir()).get("OKX:BTC-USDT-PERP")!;
    const feed = new CcxtOkxFeed({ proxyUrl, wsProxyUrl });
    const watch = vi.spyOn(ccxt.pro.okx.prototype, "watchOHLCV").mockResolvedValue([]);
    try {
      await feed.streamBars(btc, "1m")[Symbol.asyncIterator]().next();
      const exchange = watch.mock.contexts[0] as unknown as {
        httpsProxy: string;
        client(url: string): { options: { agent: unknown } };
      };
      expect(exchange.httpsProxy).toBe(proxyUrl);
      const socket = exchange.client("wss://ws.okx.com:8443/ws/v5/public");
      expect(socket.options.agent).toBe(buildCcxtProxyOptions(wsProxyUrl).agent);
    } finally {
      watch.mockRestore();
      await feed.close();
    }
  });

  it("enforces explicit restTimeoutMs on OKX REST requests and routes default fetch through proxyUrl", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;

    let capturedSignal: AbortSignal | undefined;
    const hangingFeed = new CcxtOkxFeed({
      restTimeoutMs: 40,
      fetchFn: (_url, init) => {
        capturedSignal = init?.signal;
        return new Promise(() => {});
      },
    });
    const start = Date.now();
    await expect(
      hangingFeed.fetchHistoricalBars(okxBtc, "1h", { limit: 1 }),
    ).rejects.toThrow(/timed out/i);
    expect(Date.now() - start).toBeLessThan(1_500);
    expect(capturedSignal?.aborted).toBe(true);

    const connectTargets: string[] = [];
    const proxyServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    proxyServer.on("connect", (req, socket) => {
      connectTargets.push(req.url ?? "");
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));

    try {
      const port = (proxyServer.address() as AddressInfo).port;
      const proxiedFeed = new CcxtOkxFeed({
        proxyUrl: `http://127.0.0.1:${port}`,
        restTimeoutMs: 1_500,
      });
      await expect(proxiedFeed.fetchHistoricalBars(okxBtc, "1h", { limit: 1 })).rejects.toThrow();
      expect(connectTargets).toContain("www.okx.com:443");
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });

  it("aligns OKX 5m periodic derivative polling to bucket close and deduplicates buckets while keeping open_interest realtime", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;

    const bucketMs = 80;
    const settleDelayMs = 10;
    const baseBucket = 1_760_000_000_000;
    let clock = baseBucket + 25;
    let oiPolls = 0;
    let ratioPolls = 0;

    const feed = new CcxtOkxFeed({
      derivPollIntervalMs: 5,
      periodicDerivBucketMs: bucketMs,
      periodicDerivSettleDelayMs: settleDelayMs,
      now: () => clock,
      fetchFn: async (url) => {
        if (url.includes("/api/v5/public/open-interest")) {
          oiPolls += 1;
          return jsonResponse({
            code: "0",
            data: [{ oiCcy: String(1000 + oiPolls), ts: String(clock - 10) }],
          });
        }
        if (url.includes("/api/v5/rubik/stat/contracts/long-short-position-ratio-contract-top-trader")) {
          ratioPolls += 1;
          const data: string[][] = [[String(baseBucket), "1.40"]];
          if (clock >= baseBucket + bucketMs + settleDelayMs) {
            data.unshift([String(baseBucket + bucketMs), "1.45"]);
          }
          return jsonResponse({ code: "0", data });
        }
        if (url.includes("/api/v5/rubik/stat/taker-volume-contract")) {
          const data: string[][] = [[String(baseBucket), "100", "120"]];
          if (clock >= baseBucket + bucketMs + settleDelayMs) {
            data.unshift([String(baseBucket + bucketMs), "150", "170"]);
          }
          return jsonResponse({ code: "0", data });
        }
        return jsonResponse({ code: "0", data: [] });
      },
    });

    const ac = new AbortController();
    const periodicReceived: DerivativeRecord[] = [];
    const iterPromise = (async () => {
      for await (const rec of feed.streamDerivatives(
        okxBtc,
        ["open_interest", "top_long_short_position_ratio", "taker_buy_volume"],
        ac.signal,
      )) {
        if (rec.kind !== "open_interest") {
          periodicReceived.push(rec);
          if (periodicReceived.length >= 4) {
            ac.abort();
            break;
          }
        }
      }
    })();

    // Realtime OI polls multiple times while periodic ratio only ran once on startup
    await new Promise((r) => setTimeout(r, 30));
    expect(oiPolls).toBeGreaterThanOrEqual(3);
    expect(ratioPolls).toBe(1);
    expect(periodicReceived.map((r) => `${r.kind}:${r.tsEvent}`)).toEqual([
      `taker_buy_volume:${baseBucket}`,
      `top_long_short_position_ratio:${baseBucket}`,
    ]);

    clock = baseBucket + bucketMs + settleDelayMs + 5;
    await iterPromise;

    expect(ratioPolls).toBe(2);
    expect(periodicReceived.map((r) => `${r.kind}:${r.tsEvent}`)).toEqual([
      `taker_buy_volume:${baseBucket}`,
      `top_long_short_position_ratio:${baseBucket}`,
      `taker_buy_volume:${baseBucket + bucketMs}`,
      `top_long_short_position_ratio:${baseBucket + bucketMs}`,
    ]);
    await feed.close();
  });

  it("tags OKX live WS funding_rate as predicted and injected REST historical funding_rate as settlement", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;
    const nowTs = 1_760_000_000_000;

    const wsFeed = new CcxtOkxFeed({
      now: () => nowTs,
      wsClient: {
        async watchOHLCV() {
          return [];
        },
        async watchMarkPrice() {
          return {
            symbol: okxBtc.symbol,
            markPrice: 90000,
            indexPrice: 89990,
            fundingRate: 0.00012,
            timestamp: nowTs - 1_000,
            nextFundingTimestamp: nowTs + 7_200_000,
          };
        },
      },
    });
    const ac = new AbortController();
    let wsFunding: DerivativeRecord | undefined;
    for await (const rec of wsFeed.streamDerivatives(okxBtc, ["funding_rate"], ac.signal)) {
      wsFunding = rec;
      ac.abort();
      break;
    }
    await wsFeed.close();
    expect(wsFunding?.granularity).toBe("predicted");
    expect(isFundingSettlementRecord(wsFunding!)).toBe(false);

    const restFeed = new CcxtOkxFeed({
      now: () => nowTs,
      restClient: {
        async fetchOHLCV() {
          return [];
        },
        async fetchFundingRateHistory() {
          return [
            {
              symbol: okxBtc.symbol,
              fundingRate: 0.00018,
              timestamp: nowTs - 28_800_000,
              nextFundingTimestamp: nowTs,
            },
          ];
        },
      },
    });
    const hist = await restFeed.fetchHistoricalDerivatives(okxBtc, ["funding_rate"]);
    expect(hist).toHaveLength(1);
    expect(hist[0]?.granularity).toBe("settlement");
    expect(isFundingSettlementRecord(hist[0]!)).toBe(true);
    await restFeed.close();
  });

  it("uses archiveTimeoutMs (decoupled from restTimeoutMs) and fetches multiple OKX archive ZIPs concurrently", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;
    const octStart = Date.UTC(2025, 9, 1, 0, 0, 0);
    const novStart = Date.UTC(2025, 10, 1, 0, 0, 0);
    const nowTs = Date.UTC(2025, 11, 2, 0, 0, 0);

    const zip1 = buildTestZip(
      "BTC-USDT-SWAP-candles-2025-10.csv",
      `ts,o,h,l,c,vol,volCcy,volCcyQuote,confirm\n${octStart},90000,90100,89900,90050,1,1,90050,1\n`,
    );
    const zip2 = buildTestZip(
      "BTC-USDT-SWAP-candles-2025-11.csv",
      `ts,o,h,l,c,vol,volCcy,volCcyQuote,confirm\n${novStart},91000,91100,90900,91050,1,1,91050,1\n`,
    );

    let zipInFlight = 0;
    let maxZipInFlight = 0;
    const feed = new CcxtOkxFeed({
      restTimeoutMs: 40,
      batchRestTimeoutMs: 500,
      archiveTimeoutMs: 500,
      now: () => nowTs,
      fetchFn: async (url) => {
        if (url.includes("/api/v5/public/market-data-history")) {
          return jsonResponse({
            code: "0",
            data: [
              {
                details: [
                  {
                    groupDetails: [
                      { url: "https://static.okx.com/cdn/archive/oct.zip" },
                      { url: "https://static.okx.com/cdn/archive/nov.zip" },
                    ],
                  },
                ],
              },
            ],
          });
        }
        if (url.endsWith("oct.zip") || url.endsWith("nov.zip")) {
          zipInFlight += 1;
          if (zipInFlight > maxZipInFlight) maxZipInFlight = zipInFlight;
          // Intentionally slower than restTimeoutMs (40ms) to prove archiveTimeoutMs is used
          await new Promise((r) => setTimeout(r, 80));
          zipInFlight -= 1;
          return binaryResponse(url.endsWith("oct.zip") ? zip1 : zip2);
        }
        return jsonResponse({ code: "0", data: [] });
      },
    });

    const bars = await feed.fetchHistoricalBars(okxBtc, "1m", {
      sinceTs: octStart,
      untilTs: novStart + 60_000,
    });
    expect(maxZipInFlight).toBe(2);
    expect(bars.map((b) => [b.tsEvent, b.close])).toEqual([
      [octStart, "90050"],
      [novStart, "91050"],
    ]);
    await feed.close();
  });

  it("configures ccxt.pro.okx WebSocket text ping/pong keepalive under 20s detection window", async () => {
    const feed = new CcxtOkxFeed({
      fetchFn: async () => jsonResponse({ code: "0", data: [] }),
    });
    const ws = (feed as unknown as { getWs: () => { streaming?: { keepAlive?: number; maxPingPongMisses?: number }; client?: (url: string) => { keepAlive?: number; maxPingPongMisses?: number; ping?: unknown } } }).getWs();
    expect(ws.streaming?.keepAlive).toBe(5_000);
    expect(ws.streaming?.maxPingPongMisses).toBe(2);
    const client = ws.client?.("wss://ws.okx.com:8443/ws/v5/public");
    expect(client?.keepAlive).toBe(5_000);
    expect(client?.maxPingPongMisses).toBe(2);
    expect(typeof client?.ping).toBe("function");
    await feed.close();
  });

  it("does not watch trades when disabled and never infers a close across a missing interval", async () => {
    const instrument = new FileInstrumentCatalog(makeTempDir()).get("OKX:BTC-USDT-PERP")!;
    const start = 1_760_000_040_000;
    const watchTrades = vi.fn(async () => []);
    let batch = 0;
    const feed = new CcxtOkxFeed({
      enableTradeFormingBars: false,
      wsClient: {
        watchTrades,
        async watchOHLCV() {
          if (batch++ === 0) return [[start, 91, 92, 90, 91, 1]];
          if (batch === 2) return [[start + 120_000, 92, 93, 90, 93, 1]];
          return [];
        },
      },
    });
    const events: MarketTickEvent[] = [];
    for await (const tick of feed.streamBars(instrument, "1m")) events.push(tick);
    expect(watchTrades).not.toHaveBeenCalled();
    expect(events.map(({ tsEvent, isBarClosed }) => [tsEvent, isBarClosed])).toEqual([
      [start, false], [start + 120_000, false],
    ]);
    await feed.close();
  });

  it("ignores already closed rows in the rolling OHLCV cache before decimal conversion", async () => {
    const instrument = new FileInstrumentCatalog(makeTempDir()).get("OKX:BTC-USDT-PERP")!;
    const start = 1_760_000_040_000;
    const feed = new CcxtOkxFeed({
      wsClient: {
        watchOHLCV: vi.fn<CcxtWsLike["watchOHLCV"]>()
          .mockResolvedValueOnce([[start, 90, 91, 89, 91, 1], [start + 60_000, 91, 92, 91, 91, 2]])
          .mockResolvedValueOnce([[start, "stale", 91, 89, 90, 1], [start + 60_000, 91, 92, 91, 92, 3]])
          .mockResolvedValue([]),
      },
    });
    const ticks: MarketTickEvent[] = [];
    for await (const tick of feed.streamBars(instrument, "1m")) ticks.push(tick);
    expect(ticks.map((tick) => [tick.isBarClosed, tick.bar.close])).toEqual([
      [true, "91"], [false, "91"], [false, "92"],
    ]);
    await feed.close();
  });

  it("cancels a queued trade preview when native OHLCV closes the candle", async () => {
    const instrument = new FileInstrumentCatalog(makeTempDir()).get("OKX:BTC-USDT-PERP")!;
    const start = 1_760_000_040_000;
    vi.useFakeTimers({ now: start + 100 });
    const feed = new CcxtOkxFeed({
      tradeFormingThrottleMs: 50,
      wsClient: {
        watchOHLCV: vi.fn<CcxtWsLike["watchOHLCV"]>()
          .mockResolvedValueOnce([[start, 91, 92, 90, 91, 1]])
          .mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
            return [[start, 91, 95, 90, 94, 2], [start + 60_000, 94, 94, 94, 94, 1]];
          })
          .mockImplementation(() => new Promise<never>(() => {})),
        watchTrades: vi.fn<NonNullable<CcxtWsLike["watchTrades"]>>()
          .mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return [{ price: "92.5" }];
          })
          .mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return [{ price: "93.5" }];
          })
          .mockImplementation(() => new Promise<never>(() => {})),
      },
    });
    try {
      const events: MarketTickEvent[] = [];
      const loop = (async () => {
        for await (const tick of feed.streamBars(instrument, "1m")) events.push(tick);
      })();
      await vi.advanceTimersByTimeAsync(100);
      await feed.close();
      await loop;
      expect(events.map((tick) => [tick.tsEvent, tick.isBarClosed, tick.bar.close])).toEqual([
        [start, false, "91"], [start, false, "92.5"], [start, true, "94"], [start + 60_000, false, "94"],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes unclosed forming bars in DecimalStr from OKX watchTrades without failing on transient trade errors", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;
    const t0 = 1_760_000_040_000;
    let nowTs = t0 + 1_000;
    let ohlcvCalls = 0;
    let tradeCalls = 0;
    let releaseSecondOhlcv!: () => void;
    const secondOhlcvGate = new Promise<void>((r) => {
      releaseSecondOhlcv = r;
    });

    const feed = new CcxtOkxFeed({
      now: () => nowTs,
      tradeFormingThrottleMs: 0,
      wsClient: {
        async watchOHLCV() {
          ohlcvCalls += 1;
          if (ohlcvCalls === 1) {
            return [[t0, "90000", "90010", "89990", "90005", "2"]];
          }
          await secondOhlcvGate;
          return [
            [t0, "90000", "90250", "89850", "90100", "8"],
            [t0 + 60_000, "90100", "90100", "90100", "90100", "1"],
          ];
        },
        async watchTrades() {
          tradeCalls += 1;
          if (tradeCalls === 1) {
            await new Promise((r) => setTimeout(r, 15));
            nowTs = t0 + 2_000;
            return [
              { price: "90250.5", timestamp: t0 + 1_500 },
              { price: "89850.25", timestamp: t0 + 1_800 },
            ];
          }
          if (tradeCalls === 2) {
            throw new Error("transient trades reset");
          }
          await new Promise((r) => setTimeout(r, 500));
          return [];
        },
      },
    });

    const ticks: MarketTickEvent[] = [];
    const ac = new AbortController();
    for await (const tick of feed.streamBars(okxBtc, "1m", ac.signal)) {
      ticks.push(tick);
      if (ticks.length === 2) {
        expect(tick.isBarClosed).toBe(false);
        expect(tick.bar).toMatchObject({
          open: "90000",
          high: "90250.5",
          low: "89850.25",
          close: "89850.25",
          volume: "2",
          isClosed: false,
        });
        nowTs = t0 + 60_500;
        releaseSecondOhlcv();
      }
      if (ticks.some((t) => t.isBarClosed)) {
        ac.abort();
        break;
      }
    }
    const closed = ticks.find((t) => t.isBarClosed);
    expect(closed?.bar).toMatchObject({
      tsEvent: t0,
      close: "90100",
      volume: "8",
      isClosed: true,
    });
    await feed.close();
  });

  it("never promotes a watchTrades-mutated preview to isClosed=true when finalizedPrev is missing, while unmodified native bar still closes", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxBtc = catalog.get("OKX:BTC-USDT-PERP")!;
    const t0 = 1_760_000_100_000;
    let nowTs = t0 + 1_000;
    let ohlcvCalls = 0;
    let tradeCalls = 0;
    let releaseSecond!: () => void;
    let releaseThird!: () => void;
    const secondGate = new Promise<void>((r) => {
      releaseSecond = r;
    });
    const thirdGate = new Promise<void>((r) => {
      releaseThird = r;
    });

    const feed = new CcxtOkxFeed({
      now: () => nowTs,
      tradeFormingThrottleMs: 0,
      wsClient: {
        async watchOHLCV() {
          ohlcvCalls += 1;
          if (ohlcvCalls === 1) {
            return [[t0, "90000", "90010", "89990", "90005", "2"]];
          }
          if (ohlcvCalls === 2) {
            await secondGate;
            // Finalized row for t0 is intentionally omitted!
            return [[t0 + 60_000, "90100", "90120", "90090", "90110", "3"]];
          }
          if (ohlcvCalls === 3) {
            await thirdGate;
            // Finalized row for unmodified t0+60s is omitted too
            return [[t0 + 120_000, "90110", "90130", "90100", "90120", "4"]];
          }
          await new Promise((r) => setTimeout(r, 500));
          return [];
        },
        async watchTrades() {
          tradeCalls += 1;
          if (tradeCalls === 1) {
            await new Promise((r) => setTimeout(r, 15));
            nowTs = t0 + 2_000;
            return [{ price: "90444.5", timestamp: t0 + 1_500 }];
          }
          await new Promise((r) => setTimeout(r, 500));
          return [];
        },
      },
    });

    const ticks: MarketTickEvent[] = [];
    const ac = new AbortController();
    for await (const tick of feed.streamBars(okxBtc, "1m", ac.signal)) {
      ticks.push(tick);
      if (ticks.length === 2) {
        expect(tick.tsEvent).toBe(t0);
        expect(tick.isBarClosed).toBe(false);
        expect(tick.bar.close).toBe("90444.5");
        nowTs = t0 + 60_500;
        releaseSecond();
      } else if (tick.tsEvent === t0 + 60_000 && !tick.isBarClosed) {
        nowTs = t0 + 120_500;
        releaseThird();
      } else if (tick.tsEvent === t0 + 120_000 && !tick.isBarClosed) {
        ac.abort();
        break;
      }
    }

    // Trade-mutated t0 MUST NEVER be emitted as closed when finalizedPrev is missing
    expect(ticks.filter((t) => t.tsEvent === t0 && t.isBarClosed)).toHaveLength(0);
    // Unmodified native t0+60s keeps closing behavior when finalizedPrev is missing
    const closedNative = ticks.filter((t) => t.tsEvent === t0 + 60_000 && t.isBarClosed);
    expect(closedNative).toHaveLength(1);
    expect(closedNative[0]!.bar.close).toBe("90110");
    await feed.close();
  });
});
