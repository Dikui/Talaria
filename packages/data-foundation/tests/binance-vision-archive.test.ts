/**
 * Regression tests for Binance 1m official monthly ZIP archives (`data.binance.vision`):
 * - Perpetual (`data/futures/um/monthly/klines/...`) headered CSV + URL cache + REST tail bridge
 * - Full-archive coverage skipping redundant REST klines requests
 * - Spot (`data/spot/monthly/klines/...`) headerless CSV + 16-digit microsecond timestamp normalization
 * Provenance: Ticket 03, spec.md, ADR-0006.
 * Scale: medium | Kind: regression
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  BINANCE_EXCHANGE_MARKETS,
  CcxtBinanceUsdmFeed,
  FileInstrumentCatalog,
  type BinanceFetchLike,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-binance-vision-"));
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
  localHeader.writeUInt16LE(8, 8);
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

function jsonResponse(payload: unknown): Awaited<ReturnType<BinanceFetchLike>> {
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

function binaryResponse(buf: Buffer): Awaited<ReturnType<BinanceFetchLike>> {
  const ab = Uint8Array.from(buf).buffer;
  return {
    ok: true,
    status: 200,
    async json() {
      return {};
    },
    async arrayBuffer() {
      return ab;
    },
  };
}

function notFoundResponse(): Awaited<ReturnType<BinanceFetchLike>> {
  return {
    ok: false,
    status: 404,
    async json() {
      return {};
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Binance 1m Official Monthly ZIP Archives (data.binance.vision)", () => {
  it("loads perpetual monthly 1m ZIPs with URL caching, skips REST when fully covered, and seamlessly bridges current-month tail", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const binancePerp = catalog.get("BINANCE:BTC-USDT-PERP")!;

    // Oct 2025 archived (2025-10-31T23:55:00Z..23:59:00Z), Nov 2025 current month (00:00..00:03)
    const octLastStart = Date.UTC(2025, 9, 31, 23, 55, 0);
    const novStart = Date.UTC(2025, 10, 1, 0, 0, 0);
    const nowTs = Date.UTC(2025, 10, 1, 0, 4, 30); // 00:04 not closed yet -> closed up to 00:03

    const csvLines = [
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
    ];
    for (let i = 0; i < 5; i += 1) {
      const ts = octLastStart + i * 60_000;
      const closePrice = (90000 + i * 10).toFixed(1);
      csvLines.push(
        `${ts},90000.0,90050.0,89950.0,${closePrice},12.500,${ts + 59_999},1125000.0,100,7.250,652500.0,0`,
      );
    }
    const octZip = buildTestZip("BTCUSDT-1m-2025-10.csv", csvLines.join("\n"));

    let zipFetchCount = 0;
    const restCalls: string[] = [];

    const mockFetch: BinanceFetchLike = async (url) => {
      if (url === "https://data.binance.vision/data/futures/um/monthly/klines/BTCUSDT/1m/BTCUSDT-1m-2025-10.zip") {
        zipFetchCount += 1;
        return binaryResponse(octZip);
      }
      if (url.includes("/fapi/v1/klines")) {
        restCalls.push(url);
        const parsed = new URL(url);
        const startTime = Number.parseInt(parsed.searchParams.get("startTime") ?? "0", 10);
        // Should resume seamlessly at novStart (skipping already-archived Oct bars)
        expect(startTime).toBe(novStart);
        const tailRows = [];
        for (let i = 0; i < 4; i += 1) {
          const ts = novStart + i * 60_000;
          tailRows.push([
            ts,
            "90040.0",
            "90090.0",
            "90010.0",
            String(90050 + i * 10),
            "8.000",
            ts + 59_999,
            "720400.0",
            80,
            "4.500",
            "405225.0",
            "0",
          ]);
        }
        return jsonResponse(tailRows);
      }
      return notFoundResponse();
    };

    const feed = new CcxtBinanceUsdmFeed({ fetchFn: mockFetch, now: () => nowTs });

    // 1) Pure archived window inside Oct 2025 -> 0 REST calls
    const archivedOnly = await feed.fetchHistoricalBars(binancePerp, "1m", {
      sinceTs: octLastStart,
      untilTs: octLastStart + 4 * 60_000,
    });
    expect(archivedOnly).toHaveLength(5);
    expect(zipFetchCount).toBe(1);
    expect(restCalls).toHaveLength(0);
    expect(archivedOnly[0]).toMatchObject({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      tsEvent: octLastStart,
      quoteVolume: "1125000",
      takerBuyVolume: "7.25",
      takerBuyQuoteVolume: "652500",
    });

    // 2) Cross-month window spanning Oct 2025 archive + Nov 2025 live tail -> reuses cached ZIP (still 1 fetch!) & bridges tail via REST
    const bridged = await feed.fetchHistoricalBars(binancePerp, "1m", {
      sinceTs: octLastStart,
      untilTs: nowTs,
    });
    expect(zipFetchCount).toBe(1);
    expect(restCalls).toHaveLength(1);
    expect(bridged).toHaveLength(9);
    for (let i = 0; i < bridged.length; i += 1) {
      expect(bridged[i]!.tsEvent).toBe(octLastStart + i * 60_000);
    }
    expect(bridged[4]!.close).toBe("90040");
    expect(bridged[5]!.close).toBe("90050");
    expect(bridged[8]!.tsEvent).toBe(novStart + 3 * 60_000);
  });

  it("loads spot monthly 1m ZIPs (headerless CSV + 16-digit microsecond timestamps) and bridges tail via /api/v3/klines", async () => {
    const dataDir = makeTempDir();
    const spotBtc = BINANCE_EXCHANGE_MARKETS.find((m) => m.instrumentId === "BINANCE:BTC-USDT-SPOT")!;
    const catalog = new FileInstrumentCatalog(dataDir, [spotBtc]);
    const inst = catalog.get("BINANCE:BTC-USDT-SPOT")!;

    const octLastStart = Date.UTC(2025, 9, 31, 23, 57, 0);
    const novStart = Date.UTC(2025, 10, 1, 0, 0, 0);
    const nowTs = Date.UTC(2025, 10, 1, 0, 2, 30); // closed up to 00:01

    // Headerless CSV with 16-digit microsecond timestamps (2025+ Binance spot archive format)
    const rows: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const tsMs = octLastStart + i * 60_000;
      const tsUs = tsMs * 1000;
      const closeUs = (tsMs + 59_999) * 1000 + 999;
      rows.push(
        `${tsUs},91000.00,91050.00,90950.00,${91010 + i * 10}.00,3.50000,${closeUs},318535.00,45,2.10000,191121.00,0`,
      );
    }
    const spotZip = buildTestZip("BTCUSDT-1m-2025-10.csv", rows.join("\n"));

    const seenUrls: string[] = [];
    const mockFetch: BinanceFetchLike = async (url) => {
      seenUrls.push(url);
      if (url === "https://data.binance.vision/data/spot/monthly/klines/BTCUSDT/1m/BTCUSDT-1m-2025-10.zip") {
        return binaryResponse(spotZip);
      }
      if (url.includes("/api/v3/klines")) {
        return jsonResponse([
          [novStart, "91030.00", "91080.00", "91000.00", "91060.00", "4.00000", novStart + 59_999, "364240.00", 52, "2.50000", "227650.00", "0"],
          [novStart + 60_000, "91060.00", "91100.00", "91020.00", "91070.00", "2.00000", novStart + 119_999, "182140.00", 28, "1.10000", "100177.00", "0"],
        ]);
      }
      return notFoundResponse();
    };

    const feed = new CcxtBinanceUsdmFeed({ fetchFn: mockFetch, now: () => nowTs });
    const bars = await feed.fetchHistoricalBars(inst, "1m", {
      sinceTs: octLastStart,
      untilTs: nowTs,
    });

    expect(seenUrls.some((u) => u.includes("/data/spot/monthly/klines/BTCUSDT/1m/BTCUSDT-1m-2025-10.zip"))).toBe(true);
    expect(seenUrls.some((u) => u.includes("/api/v3/klines"))).toBe(true);
    expect(bars).toHaveLength(5);
    for (let i = 0; i < bars.length; i += 1) {
      expect(bars[i]!.tsEvent).toBe(octLastStart + i * 60_000);
    }
    expect(bars[0]?.takerBuyVolume).toBe("2.1");
    expect(bars[0]?.quoteVolume).toBe("318535");
    expect(bars[4]?.close).toBe("91070");
  });

  it("falls back to data.binance.vision monthly + daily ZIPs and trips FAPI cooldown circuit breaker when fapi returns HTTP 418", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const binancePerp = catalog.get("BINANCE:BTC-USDT-PERP")!;

    // Current time: 2025-11-02T12:30:00Z -> closed 4h bars through 2025-11-02T08:00:00Z (daily ZIPs up to 2025-11-01)
    const octEnd4h = Date.UTC(2025, 9, 31, 20, 0, 0);
    const nov01Open = Date.UTC(2025, 10, 1, 0, 0, 0);
    const nowTs = Date.UTC(2025, 10, 2, 12, 30, 0);

    const octCsv = [
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
      `${octEnd4h},90000.0,90100.0,89900.0,90050.0,25.0,${octEnd4h + 14_399_999},2251250.0,200,14.0,1260700.0,0`,
    ].join("\n");
    const nov01Csv = [
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
      `${nov01Open},90050.0,90200.0,90000.0,90150.0,30.0,${nov01Open + 14_399_999},2704500.0,250,16.0,1442400.0,0`,
    ].join("\n");

    const octZip = buildTestZip("BTCUSDT-4h-2025-10.csv", octCsv);
    const nov01Zip = buildTestZip("BTCUSDT-4h-2025-11-01.csv", nov01Csv);

    let fapiCalls = 0;
    const visionCalls: string[] = [];

    const mockFetch: BinanceFetchLike = async (url) => {
      if (url.includes("/fapi/v1/klines")) {
        fapiCalls += 1;
        return {
          ok: false,
          status: 418,
          async text() {
            return JSON.stringify({
              code: -1003,
              msg: `Way too many requests; IP(1.2.3.4) banned until ${nowTs + 300_000}.`,
            });
          },
          async json() {
            return {
              code: -1003,
              msg: `Way too many requests; IP(1.2.3.4) banned until ${nowTs + 300_000}.`,
            };
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }
      if (url.startsWith("https://data.binance.vision/")) {
        visionCalls.push(url);
        if (url === "https://data.binance.vision/data/futures/um/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2025-10.zip") {
          return binaryResponse(octZip);
        }
        if (url === "https://data.binance.vision/data/futures/um/daily/klines/BTCUSDT/4h/BTCUSDT-4h-2025-11-01.zip") {
          return binaryResponse(nov01Zip);
        }
      }
      return notFoundResponse();
    };

    const feed = new CcxtBinanceUsdmFeed({ fetchFn: mockFetch, now: () => nowTs });

    const bars = await feed.fetchHistoricalBars(binancePerp, "4h", {
      sinceTs: octEnd4h,
      untilTs: nowTs,
    });
    expect(fapiCalls).toBe(1);
    expect(bars.map((b) => b.tsEvent)).toEqual([octEnd4h, nov01Open]);
    expect(bars[0]!.close).toBe("90050");
    expect(bars[1]!.close).toBe("90150");
    expect(
      visionCalls.some((u) => u.endsWith("/4h/BTCUSDT-4h-2025-10.zip")),
    ).toBe(true);
    expect(
      visionCalls.some((u) => u.endsWith("/4h/BTCUSDT-4h-2025-11-01.zip")),
    ).toBe(true);

    // Second query within FAPI ban window should NOT call fapi.binance.com again
    const secondBars = await feed.fetchHistoricalBars(binancePerp, "4h", {
      sinceTs: octEnd4h,
      untilTs: nowTs,
    });
    expect(fapiCalls).toBe(1);
    expect(secondBars).toHaveLength(2);
  });

  it("rolls up complete Monday-anchored 1w and 3d bars from data.binance.vision 1d ZIPs when fapi is rate-limited", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const binancePerp = catalog.get("BINANCE:BTC-USDT-PERP")!;

    // Monday 2025-10-20 through Sunday 2025-10-26 (complete 1w) + partial Mon 2025-10-27..Wed 2025-10-29
    // Also includes complete 3d buckets inside those days (epoch-aligned 1970-01-02 + 3d*k)
    const header =
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore";
    const lines = [header];
    const monStart = Date.UTC(2025, 9, 20, 0, 0, 0);
    for (let i = 0; i < 10; i += 1) {
      const dayTs = monStart + i * 86_400_000;
      const open = String(80_000 + i * 100);
      const high = String(80_500 + i * 100);
      const low = String(79_500 + i * 100);
      const close = String(80_050 + i * 100);
      lines.push(
        `${dayTs},${open},${high},${low},${close},10.0,${dayTs + 86_399_999},800000.0,100,6.0,480000.0,0`,
      );
    }
    const oct1dZip = buildTestZip("BTCUSDT-1d-2025-10.csv", lines.join("\n"));
    // Nov 2, 2025 -> Oct 2025 is a completed previous month covered by monthly ZIPs
    const nowTs = Date.UTC(2025, 10, 2, 12, 0, 0);

    const mockFetch: BinanceFetchLike = async (url) => {
      if (url.includes("/fapi/v1/klines")) {
        return {
          ok: false,
          status: 418,
          async json() {
            return { code: -1003, msg: `banned until ${nowTs + 60_000}` };
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }
      if (url === "https://data.binance.vision/data/futures/um/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-2025-10.zip") {
        return binaryResponse(oct1dZip);
      }
      return notFoundResponse();
    };

    const feed = new CcxtBinanceUsdmFeed({ fetchFn: mockFetch, now: () => nowTs });
    const weekly = await feed.fetchHistoricalBars(binancePerp, "1w", {
      sinceTs: monStart,
      untilTs: nowTs,
    });
    expect(weekly).toHaveLength(1);
    expect(weekly[0]!.tsEvent).toBe(monStart);
    expect(weekly[0]!.open).toBe("80000");
    expect(weekly[0]!.high).toBe("81100");
    expect(weekly[0]!.low).toBe("79500");
    expect(weekly[0]!.close).toBe("80650");
    expect(weekly[0]!.volume).toBe("70");
    expect(weekly[0]!.quoteVolume).toBe("5600000");
    expect(weekly[0]!.takerBuyVolume).toBe("42");

    const threeDay = await feed.fetchHistoricalBars(binancePerp, "3d", {
      sinceTs: monStart,
      untilTs: nowTs,
    });
    expect(threeDay.length).toBeGreaterThanOrEqual(2);
    for (const bar of threeDay) {
      expect(bar.timeframe).toBe("3d");
      expect(bar.volume).toBe("30");
    }
  });

  it("widens tail-limited Vision fallback behind today's unpublished UTC day for intraday 1m queries", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const binancePerp = catalog.get("BINANCE:BTC-USDT-PERP")!;

    // Mid-day on 2025-11-02 -> today's 1m daily ZIP doesn't exist yet; yesterday 2025-11-01 has 240 closed 1m bars
    const nov01Start = Date.UTC(2025, 10, 1, 20, 0, 0);
    const nowTs = Date.UTC(2025, 10, 2, 12, 30, 0);
    const header =
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore";
    const lines = [header];
    for (let i = 0; i < 240; i += 1) {
      const ts = nov01Start + i * 60_000;
      lines.push(
        `${ts},90000.0,90020.0,89980.0,${(90000 + i).toFixed(1)},5.0,${ts + 59_999},450000.0,50,2.5,225000.0,0`,
      );
    }
    const nov01Zip = buildTestZip("BTCUSDT-1m-2025-11-01.csv", lines.join("\n"));

    const mockFetch: BinanceFetchLike = async (url) => {
      if (url.includes("/fapi/v1/klines")) {
        return {
          ok: false,
          status: 418,
          async json() {
            return { code: -1003, msg: `banned until ${nowTs + 60_000}` };
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }
      if (url === "https://data.binance.vision/data/futures/um/daily/klines/BTCUSDT/1m/BTCUSDT-1m-2025-11-01.zip") {
        return binaryResponse(nov01Zip);
      }
      return notFoundResponse();
    };

    const feed = new CcxtBinanceUsdmFeed({ fetchFn: mockFetch, now: () => nowTs });
    const bars = await feed.fetchHistoricalBars(binancePerp, "1m", {
      sinceTs: nowTs - 204 * 60_000,
      untilTs: nowTs,
      limit: 200,
    });

    expect(bars).toHaveLength(200);
    expect(bars[0]!.tsEvent).toBe(nov01Start + 40 * 60_000);
    expect(bars[199]!.tsEvent).toBe(nov01Start + 239 * 60_000);
  });

  it("loads non-1m (5m) monthly Vision kline ZIPs over >30d windows and skips REST when covered", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const binancePerp = catalog.get("BINANCE:BTC-USDT-PERP")!;

    const octStart = Date.UTC(2025, 9, 1, 0, 0, 0);
    const nowTs = Date.UTC(2025, 11, 2, 0, 0, 0); // Dec 2 -> Oct & Nov are completed months
    const octCsv = [
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
      `${octStart},90000.0,90100.0,89900.0,90050.0,10.0,${octStart + 299_999},900250.0,100,6.0,540150.0,0`,
    ].join("\n");
    const novEnd = Date.UTC(2025, 10, 30, 23, 55, 0);
    const novCsv = [
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
      `${novEnd},92000.0,92100.0,91900.0,92050.0,12.0,${novEnd + 299_999},1104300.0,120,7.0,644210.0,0`,
    ].join("\n");
    const octZip = buildTestZip("BTCUSDT-5m-2025-10.csv", octCsv);
    const novZip = buildTestZip("BTCUSDT-5m-2025-11.csv", novCsv);

    const restUrls: string[] = [];
    const visionUrls: string[] = [];
    const mockFetch: BinanceFetchLike = async (url) => {
      if (url.includes("/fapi/v1/klines")) {
        restUrls.push(url);
        return jsonResponse([]);
      }
      visionUrls.push(url);
      if (url === "https://data.binance.vision/data/futures/um/monthly/klines/BTCUSDT/5m/BTCUSDT-5m-2025-10.zip") {
        return binaryResponse(octZip);
      }
      if (url === "https://data.binance.vision/data/futures/um/monthly/klines/BTCUSDT/5m/BTCUSDT-5m-2025-11.zip") {
        return binaryResponse(novZip);
      }
      return notFoundResponse();
    };

    const feed = new CcxtBinanceUsdmFeed({ fetchFn: mockFetch, now: () => nowTs });
    const bars = await feed.fetchHistoricalBars(binancePerp, "5m", {
      sinceTs: octStart,
      untilTs: novEnd,
    });

    expect(visionUrls).toEqual([
      "https://data.binance.vision/data/futures/um/monthly/klines/BTCUSDT/5m/BTCUSDT-5m-2025-10.zip",
      "https://data.binance.vision/data/futures/um/monthly/klines/BTCUSDT/5m/BTCUSDT-5m-2025-11.zip",
    ]);
    expect(restUrls).toHaveLength(0);
    expect(bars.map((b) => [b.tsEvent, b.close])).toEqual([
      [octStart, "90050"],
      [novEnd, "92050"],
    ]);
  });

  it("loads 1m markPriceKlines, indexPriceKlines, and klines (taker) from Vision monthly ZIPs with 0 FAPI calls and caches ZIPs", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const binancePerp = catalog.get("BINANCE:BTC-USDT-PERP")!;

    const octStart = Date.UTC(2025, 9, 1, 0, 0, 0);
    const octLast = octStart + 1000 * 60_000; // >900 bars span
    const nowTs = Date.UTC(2025, 10, 5, 0, 0, 0);

    const klineCsv = [
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
      `${octStart},90000,90010,89990,90005,10.0,${octStart + 59_999},900000,10,6.5,585000,0`,
      `${octLast},90100,90110,90090,90105,8.0,${octLast + 59_999},720800,8,3.0,270300,0`,
    ].join("\n");
    const markCsv = [
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
      `${octStart},90010,90020,90000,90090,0,${octStart + 59_999},0,60,0,0,0`,
      `${octLast},90110,90120,90100,90180,0,${octLast + 59_999},0,60,0,0,0`,
    ].join("\n");
    const indexCsv = [
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
      `${octStart},90000,90010,89990,90000,0,${octStart + 59_999},0,60,0,0,0`,
      `${octLast},90100,90110,90090,90000,0,${octLast + 59_999},0,60,0,0,0`,
    ].join("\n");

    const klineZip = buildTestZip("BTCUSDT-1m-2025-10.csv", klineCsv);
    const markZip = buildTestZip("BTCUSDT-1m-2025-10.csv", markCsv);
    const indexZip = buildTestZip("BTCUSDT-1m-2025-10.csv", indexCsv);

    const restUrls: string[] = [];
    const fetchCounts = new Map<string, number>();
    const mockFetch: BinanceFetchLike = async (url) => {
      if (url.startsWith("https://fapi.binance.com")) {
        restUrls.push(url);
        return jsonResponse([]);
      }
      fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
      if (url.includes("/monthly/klines/BTCUSDT/1m/BTCUSDT-1m-2025-10.zip")) {
        return binaryResponse(klineZip);
      }
      if (url.includes("/monthly/markPriceKlines/BTCUSDT/1m/BTCUSDT-1m-2025-10.zip")) {
        return binaryResponse(markZip);
      }
      if (url.includes("/monthly/indexPriceKlines/BTCUSDT/1m/BTCUSDT-1m-2025-10.zip")) {
        return binaryResponse(indexZip);
      }
      return notFoundResponse();
    };

    const feed = new CcxtBinanceUsdmFeed({ fetchFn: mockFetch, now: () => nowTs });
    const derivs = await feed.fetchHistoricalDerivatives(
      binancePerp,
      ["mark_price", "index_price", "premium_index", "taker_buy_volume", "taker_sell_volume"],
      { sinceTs: octStart, untilTs: octLast, granularity: "1m" },
    );

    expect(restUrls).toHaveLength(0);
    expect(derivs).toHaveLength(10);
    expect(derivs.find((d) => d.kind === "mark_price" && d.tsEvent === octStart)?.value).toBe("90090");
    expect(derivs.find((d) => d.kind === "index_price" && d.tsEvent === octStart)?.value).toBe("90000");
    expect(derivs.find((d) => d.kind === "premium_index" && d.tsEvent === octStart)?.value).toBe("0.001");
    expect(derivs.find((d) => d.kind === "taker_buy_volume" && d.tsEvent === octStart)?.value).toBe("6.5");
    expect(derivs.find((d) => d.kind === "taker_sell_volume" && d.tsEvent === octStart)?.value).toBe("3.5");

    // Second query inside the same month reuses zipRowCache (still 1 fetch per URL)
    const bars1m = await feed.fetchHistoricalBars(binancePerp, "1m", {
      sinceTs: octStart,
      untilTs: octLast,
    });
    expect(bars1m).toHaveLength(2);
    expect(Array.from(fetchCounts.values())).toEqual([1, 1, 1]);
  });

  it("fetches historical daily Binance Vision metrics ZIPs concurrently and returns sorted records", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const binancePerp = catalog.get("BINANCE:BTC-USDT-PERP")!;

    const day0 = Date.UTC(2025, 8, 1, 0, 0, 0);
    const nowTs = Date.UTC(2025, 10, 15, 0, 0, 0); // >30d later so metrics come from Vision daily ZIPs
    const zipsByDate = new Map<string, Buffer>();
    for (let d = 0; d < 6; d += 1) {
      const ts = day0 + d * 86_400_000;
      const dateStr = new Date(ts).toISOString().slice(0, 10);
      const isoTime = new Date(ts + 300_000).toISOString().slice(0, 19).replace("T", " ");
      const csv = [
        "create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio",
        `${isoTime},BTCUSDT,${10000 + d},${900000000 + d},1.2,1.3,1.1,1.0`,
      ].join("\n");
      zipsByDate.set(dateStr, buildTestZip(`BTCUSDT-metrics-${dateStr}.csv`, csv));
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const mockFetch: BinanceFetchLike = async (url) => {
      const match = /BTCUSDT-metrics-(\d{4}-\d{2}-\d{2})\.zip$/.exec(url);
      if (match) {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        const zip = zipsByDate.get(match[1]!);
        return zip ? binaryResponse(zip) : notFoundResponse();
      }
      return notFoundResponse();
    };

    const feed = new CcxtBinanceUsdmFeed({ fetchFn: mockFetch, now: () => nowTs });
    const derivs = await feed.fetchHistoricalDerivatives(binancePerp, ["open_interest"], {
      sinceTs: day0,
      untilTs: day0 + 5 * 86_400_000 + 600_000,
      granularity: "5m",
    });

    expect(maxInFlight).toBeGreaterThan(1);
    expect(derivs.map((d) => d.value)).toEqual(["10000", "10001", "10002", "10003", "10004", "10005"]);
  });

  it("throws FAPI HTTP 418 error when Vision fallback yields 0 bars even after lazy restClient initialization", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const binancePerp = catalog.get("BINANCE:BTC-USDT-PERP")!;

    const nowTs = Date.UTC(2025, 10, 2, 12, 30, 0);
    const todayStart = Date.UTC(2025, 10, 2, 0, 0, 0);

    const mockFetch: BinanceFetchLike = async (url) => {
      if (url.includes("/fapi/v1/klines")) {
        return {
          ok: false,
          status: 418,
          async text() {
            return JSON.stringify({
              code: -1003,
              msg: `Way too many requests; IP(1.2.3.4) banned until ${nowTs + 300_000}.`,
            });
          },
          async json() {
            return {
              code: -1003,
              msg: `Way too many requests; IP(1.2.3.4) banned until ${nowTs + 300_000}.`,
            };
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }
      return notFoundResponse();
    };

    const feed = new CcxtBinanceUsdmFeed({ fetchFn: mockFetch, now: () => nowTs });
    // Simulate prior discoverInstruments("binance") lazily initializing this.restClient
    (feed as unknown as { getRest(): unknown }).getRest();
    expect((feed as unknown as { restClient: unknown }).restClient).not.toBeNull();

    await expect(
      feed.fetchHistoricalBars(binancePerp, "1m", {
        sinceTs: todayStart,
        untilTs: nowTs,
      }),
    ).rejects.toThrow(/418/);
  });

  it("does not query data.binance.vision for today's UTC day or widen before sinceTs when strictSince=true", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const binancePerp = catalog.get("BINANCE:BTC-USDT-PERP")!;

    const nowTs = Date.UTC(2025, 10, 2, 12, 30, 0);
    const todayStart = Date.UTC(2025, 10, 2, 0, 0, 0);
    const yesterday18 = Date.UTC(2025, 10, 1, 18, 0, 0);

    const header =
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore";
    const lines = [header];
    for (let h = 0; h < 24; h += 1) {
      const ts = Date.UTC(2025, 10, 1, h, 0, 0);
      lines.push(
        `${ts},90000.0,90100.0,89900.0,${(90000 + h).toFixed(1)},10.0,${ts + 3_599_999},900000.0,100,5.0,450000.0,0`,
      );
    }
    const nov01Zip = buildTestZip("BTCUSDT-1h-2025-11-01.csv", lines.join("\n"));

    const visionCalls: string[] = [];
    const mockFetch: BinanceFetchLike = async (url) => {
      if (url.includes("/fapi/v1/klines")) {
        return {
          ok: false,
          status: 500,
          async text() {
            return "ECONNRESET";
          },
          async json() {
            return { msg: "ECONNRESET" };
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }
      if (url.startsWith("https://data.binance.vision/")) {
        visionCalls.push(url);
        if (
          url ===
          "https://data.binance.vision/data/futures/um/daily/klines/BTCUSDT/1h/BTCUSDT-1h-2025-11-01.zip"
        ) {
          return binaryResponse(nov01Zip);
        }
      }
      return notFoundResponse();
    };

    const feed = new CcxtBinanceUsdmFeed({ fetchFn: mockFetch, now: () => nowTs });

    // Today-only gap with limit=200 and strictSince=true must make 0 Vision requests instead of widening to yesterday
    await expect(
      feed.fetchHistoricalBarsWithMeta(binancePerp, "1h", {
        sinceTs: todayStart,
        untilTs: nowTs - 1,
        limit: 200,
        strictSince: true,
      }),
    ).rejects.toThrow(/500/);
    expect(visionCalls).toHaveLength(0);

    // Bounded window starting at yesterday 18:00Z with limit=200 and strictSince=true must not return bars before 18:00Z
    const bounded = await feed.fetchHistoricalBarsWithMeta(binancePerp, "1h", {
      sinceTs: yesterday18,
      untilTs: nowTs - 1,
      limit: 200,
      strictSince: true,
    });
    expect(bounded.degraded).toBe(true);
    expect(bounded.bars).toHaveLength(6);
    expect(bounded.bars[0]!.tsEvent).toBe(yesterday18);
    expect(bounded.bars[5]!.tsEvent).toBe(Date.UTC(2025, 10, 1, 23, 0, 0));
  });
});
