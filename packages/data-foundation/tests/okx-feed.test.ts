/**
 * Tests for CcxtOkxFeed (ctVal normalization, Rubik 3-tier stitching, ZIP archives),
 * deepened CcxtBinanceUsdmFeed (taker buy volume, mark/index/premium, Vision ZIPs),
 * and MultiVenueMarketFeed strict venue isolation.
 * Provenance: Ticket 02, spec.md, ADR-0003.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  CcxtBinanceUsdmFeed,
  CcxtOkxFeed,
  FileInstrumentCatalog,
  MultiVenueMarketFeed,
  extractZipTextEntries,
  type MarketFeed,
  type OkxFetchLike,
} from "../src/index.js";

const tempDirs: string[] = [];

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
});
