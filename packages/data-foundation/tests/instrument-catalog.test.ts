/**
 * Spec tests for InstrumentCatalog persistence and Binance USDT-M Perpetual defaults.
 * Provenance: Ticket 02, GLOSSARY.md, docs/architecture.md §4.1, ADR-0003.
 * Scale: small | Kind: spec
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr } from "@talaria/types";
import {
  BINANCE_EXCHANGE_MARKETS,
  CcxtBinanceUsdmFeed,
  CcxtOkxFeed,
  DEFAULT_BINANCE_PERP_BRACKETS,
  DEFAULT_INSTRUMENTS,
  DEFAULT_VENUES,
  FileInstrumentCatalog,
  OKX_EXCHANGE_MARKETS,
  TalariaDataFoundation,
  resolveInstrumentExecutionSpec,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-catalog-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("InstrumentCatalog (Seam 1)", () => {
  it("seeds default Binance USDT-M Perpetual specs into instruments.json on first open", () => {
    const dataDir = makeTempDataDir();
    const catalog = new FileInstrumentCatalog(dataDir);

    const instrumentsFile = path.join(dataDir, "instruments.json");
    expect(existsSync(instrumentsFile)).toBe(true);

    const btc = catalog.get("BTC-USDT-PERP");
    expect(btc).toEqual({
      instrumentId: "BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: "0.1",
      qtyStep: "0.001",
      priceScale: 1,
      qtyScale: 3,
      fundingIntervalHours: 8,
      minQty: "0.001",
      maxQty: "1000000",
      minNotional: "5",
      maxLeverage: 125,
      leverageBrackets: DEFAULT_BINANCE_PERP_BRACKETS,
      defaultMakerFeeRate: "0.0002",
      defaultTakerFeeRate: "0.0005",
      liquidationFeeRate: "0.005",
      supportedPositionModes: ["one_way"],
      supportedMarginModes: ["isolated", "cross"],
      active: true,
    });

    expect(catalog.get("OKX:BTC-USDT-PERP")?.venue).toBe("okx");
    expect(catalog.get("OKX:BTC-USDT-PERP")?.contractSize).toBe("0.01");

    const eth = catalog.get("ETH-USDT-PERP");
    expect(eth).toEqual({
      instrumentId: "ETH-USDT-PERP",
      venue: "binance",
      symbol: "ETH/USDT:USDT",
      baseAsset: "ETH",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: "0.01",
      qtyStep: "0.001",
      priceScale: 2,
      qtyScale: 3,
      fundingIntervalHours: 8,
      minQty: "0.001",
      maxQty: "1000000",
      minNotional: "5",
      maxLeverage: 125,
      leverageBrackets: DEFAULT_BINANCE_PERP_BRACKETS,
      defaultMakerFeeRate: "0.0002",
      defaultTakerFeeRate: "0.0005",
      liquidationFeeRate: "0.005",
      supportedPositionModes: ["one_way"],
      supportedMarginModes: ["isolated", "cross"],
      active: true,
    });
    expect(resolveInstrumentExecutionSpec(btc!).maxLeverage).toBe(125);

    expect(catalog.resolveVenueSymbol("BTC-USDT-PERP")).toEqual({
      venue: "binance",
      symbol: "BTC/USDT:USDT",
    });
    expect(catalog.findBySymbol("binance", "ETH/USDT:USDT")?.instrumentId).toBe("BINANCE:ETH-USDT-PERP");
    expect(catalog.findBySymbol("okx", "BTC/USDT:USDT")?.instrumentId).toBe("OKX:BTC-USDT-PERP");

    const rawJson = JSON.parse(readFileSync(instrumentsFile, "utf8")) as unknown[];
    expect(rawJson).toHaveLength(DEFAULT_INSTRUMENTS.length);
  });

  it("persists added instruments and shares identical resolution across online and offline callers", () => {
    const dataDir = makeTempDataDir();
    const onlineCatalog = new FileInstrumentCatalog(dataDir);

    onlineCatalog.add({
      instrumentId: "SOL-USDT-PERP",
      venue: "binance",
      symbol: "SOL/USDT:USDT",
      baseAsset: "SOL",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.001"),
      qtyStep: assertDecimalStr("0.01"),
      priceScale: 3,
      qtyScale: 2,
      active: true,
    });

    const offlineCatalog = new FileInstrumentCatalog(dataDir);
    expect(offlineCatalog.list()).toHaveLength(DEFAULT_INSTRUMENTS.length + 1);
    expect(offlineCatalog.resolveVenueSymbol("SOL-USDT-PERP")).toEqual({
      venue: "binance",
      symbol: "SOL/USDT:USDT",
    });
    expect(offlineCatalog.get("SOL-USDT-PERP")?.priceTick).toBe("0.001");
    expect(() => offlineCatalog.resolveVenueSymbol("UNKNOWN-PERP")).toThrow();
  });

  it("exposes OKX and Binance as active isolated venues and discovers markets per venue", async () => {
    const dataDir = makeTempDataDir();
    const df = new TalariaDataFoundation({ dataDir });
    try {
      const venues = df.listVenues();
      expect(venues[0]?.venue).toBe("binance");
      expect(DEFAULT_INSTRUMENTS[0]?.instrumentId).toBe("BINANCE:BTC-USDT-PERP");
      expect(venues.some((v) => v.venue === "binance" && v.status === "ACTIVE")).toBe(true);
      expect(venues.some((v) => v.venue === "okx" && v.status === "ACTIVE")).toBe(true);
      expect(venues.some((v) => v.venue === "bybit" && v.status === "RESERVED")).toBe(true);
      expect(venues.some((v) => v.venue === "binance_usdm" || v.venue === "binance_spot")).toBe(false);

      const okxMarkets = await df.discoverVenueInstruments("okx");
      expect(okxMarkets).toHaveLength(OKX_EXCHANGE_MARKETS.length);
      expect(okxMarkets.every((m) => m.instrumentId.startsWith("OKX:"))).toBe(true);

      const markets = await df.discoverVenueInstruments("binance");
      expect(markets).toHaveLength(BINANCE_EXCHANGE_MARKETS.length);
      expect(markets).toHaveLength(32);

      const perpMarkets = await df.discoverVenueInstruments("binance", { contractType: "perpetual" });
      expect(perpMarkets).toHaveLength(20);
      expect(perpMarkets.some((m) => m.instrumentId === "BINANCE:SOL-USDT-PERP")).toBe(true);

      const spotMarkets = await df.discoverVenueInstruments("binance", { contractType: "spot" });
      expect(spotMarkets).toHaveLength(12);
      expect(spotMarkets.some((m) => m.instrumentId === "BINANCE:BTC-USDT-SPOT")).toBe(true);
      expect(spotMarkets.some((m) => m.instrumentId === "BINANCE:SOL-USDT-SPOT")).toBe(true);

      const solFiltered = await df.discoverVenueInstruments("binance", { search: "sol" });
      expect(solFiltered.map((m) => m.instrumentId).sort()).toEqual([
        "BINANCE:SOL-USDT-PERP",
        "BINANCE:SOL-USDT-SPOT",
      ]);

      const reservedMarkets = await df.discoverVenueInstruments("bybit");
      expect(reservedMarkets).toEqual([]);
      expect(DEFAULT_VENUES.length).toBeGreaterThanOrEqual(5);

      const capabilities = df.listVenueCapabilities();
      expect(capabilities.map((c) => c.venue)).toEqual(["binance", "okx"]);

      const binanceCap = df.getVenueCapability("binance");
      expect(binanceCap).not.toBeNull();
      expect(binanceCap?.bars.supportsTakerBuyInBars).toBe(true);
      const binanceOi = binanceCap?.derivatives.find((d) => d.kind === "open_interest");
      expect(binanceOi?.earliestHistoryTs).toBe(Date.UTC(2020, 8, 1));
      expect(binanceOi?.granularities[0]).toEqual({
        granularity: "5m",
        earliestHistoryTs: Date.UTC(2020, 8, 1),
      });
      expect(binanceOi?.granularities.slice(1).map((g) => g.granularity)).toEqual([
        "15m",
        "30m",
        "1h",
        "2h",
        "4h",
        "6h",
        "12h",
        "1d",
      ]);
      expect(binanceOi?.granularities.slice(1).every((g) => g.maxLookbackDays === 30)).toBe(true);
      const binanceMark = binanceCap?.derivatives.find((d) => d.kind === "mark_price");
      expect(binanceMark?.granularities).toHaveLength(15);

      const okxCap = df.getVenueCapability("okx");
      expect(okxCap).not.toBeNull();
      expect(okxCap?.bars.supportsTakerBuyInBars).toBe(false);
      const okxOi = okxCap?.derivatives.find((d) => d.kind === "open_interest");
      expect(okxOi?.tier).toBe("BOUNDED_LOOKBACK");
      expect(okxOi?.granularities).toEqual([
        { granularity: "5m", maxLookbackDays: 5, maxPoints: 1_440 },
        { granularity: "15m", maxLookbackDays: 15, maxPoints: 1_440 },
        { granularity: "30m", maxLookbackDays: 30, maxPoints: 1_440 },
        { granularity: "1h", maxLookbackDays: 60, maxPoints: 1_440 },
        { granularity: "2h", maxLookbackDays: 120, maxPoints: 1_440 },
        { granularity: "4h", maxLookbackDays: 240, maxPoints: 1_440 },
        { granularity: "6h", maxLookbackDays: 360, maxPoints: 1_440 },
        { granularity: "12h", maxLookbackDays: 720, maxPoints: 1_440 },
        { granularity: "1d", maxLookbackDays: 1_440, maxPoints: 1_440 },
      ]);
      const okxTakerBuy = okxCap?.derivatives.find((d) => d.kind === "taker_buy_volume");
      expect(okxTakerBuy?.maxLookbackDays).toBe(1_440);
      expect(okxTakerBuy?.granularities).toHaveLength(9);
      const okxGlobalLs = okxCap?.derivatives.find((d) => d.kind === "global_long_short_ratio");
      expect(okxGlobalLs?.granularities.map((g) => g.granularity)).toEqual(["5m", "1h", "1d"]);

      expect(df.getVenueCapability("bybit")).toBeNull();
    } finally {
      await df.close();
    }
  });

  it("prefixes live Binance discovered instruments with BINANCE: and deduplicates against local catalog defaults", async () => {
    const dataDir = makeTempDataDir();
    const feed = new CcxtBinanceUsdmFeed({
      fetchFn: async (url) => {
        if (url.startsWith("https://fapi.binance.com/fapi/v1/exchangeInfo")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                symbols: [
                  {
                    contractType: "PERPETUAL",
                    quoteAsset: "USDT",
                    baseAsset: "BTC",
                    status: "TRADING",
                    filters: [
                      { filterType: "PRICE_FILTER", tickSize: "0.10" },
                      { filterType: "LOT_SIZE", stepSize: "0.0010" },
                    ],
                  },
                  {
                    contractType: "PERPETUAL",
                    quoteAsset: "USDT",
                    baseAsset: "SOL",
                    status: "TRADING",
                    filters: [
                      { filterType: "PRICE_FILTER", tickSize: "0.0100" },
                      { filterType: "LOT_SIZE", stepSize: "0.01" },
                    ],
                  },
                  {
                    contractType: "CURRENT_QUARTER",
                    quoteAsset: "USDT",
                    baseAsset: "ETH",
                    status: "TRADING",
                    filters: [],
                  },
                ],
              };
            },
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          };
        }
        if (url.startsWith("https://api.binance.com/api/v3/exchangeInfo")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                symbols: [
                  {
                    quoteAsset: "USDT",
                    baseAsset: "SOL",
                    status: "TRADING",
                    isSpotTradingAllowed: true,
                    filters: [
                      { filterType: "PRICE_FILTER", tickSize: "0.01" },
                      { filterType: "LOT_SIZE", stepSize: "0.001" },
                    ],
                  },
                ],
              };
            },
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          };
        }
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
      },
    });

    const directMarkets = await feed.discoverInstruments("binance");
    expect(directMarkets.map((m) => m.instrumentId)).toEqual([
      "BINANCE:BTC-USDT-PERP",
      "BINANCE:SOL-USDT-PERP",
      "BINANCE:SOL-USDT-SPOT",
    ]);
    expect(directMarkets[0]?.priceTick).toBe("0.1");
    expect(directMarkets[0]?.qtyStep).toBe("0.001");
    expect(directMarkets[0]?.priceScale).toBe(1);
    expect(directMarkets[0]?.qtyScale).toBe(3);

    const df = new TalariaDataFoundation({ dataDir, feed });
    try {
      const merged = await df.discoverVenueInstruments("binance", {
        refreshFromExchange: true,
      });
      const ids = merged.map((m) => m.instrumentId);
      expect(ids.every((id) => id.startsWith("BINANCE:"))).toBe(true);
      expect(ids).toEqual([
        "BINANCE:BTC-USDT-PERP",
        "BINANCE:ETH-USDT-PERP",
        "BINANCE:SOL-USDT-PERP",
        "BINANCE:SOL-USDT-SPOT",
      ]);
    } finally {
      await df.close();
    }

    // Verify discoverInstruments respects FAPI 418 ban gate without issuing redundant HTTP calls
    let clock = 1_700_000_000_000;
    const fapiCalls: string[] = [];
    const bannedFeed = new CcxtBinanceUsdmFeed({
      now: () => clock,
      fetchFn: async (url) => {
        if (url.startsWith("https://fapi.binance.com")) {
          fapiCalls.push(url);
          return {
            ok: false,
            status: 418,
            async text() {
              return JSON.stringify({ msg: `IP banned until ${clock + 60_000}.` });
            },
            async json() {
              return { msg: `IP banned until ${clock + 60_000}.` };
            },
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return { symbols: [] };
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      },
    });
    const first = await bannedFeed.discoverInstruments("binance");
    expect(first.some((m) => m.instrumentId === "BINANCE:BTC-USDT-PERP")).toBe(true);
    expect(fapiCalls).toHaveLength(1);
    const second = await bannedFeed.discoverInstruments("binance");
    expect(second.some((m) => m.instrumentId === "BINANCE:BTC-USDT-PERP")).toBe(true);
    expect(fapiCalls).toHaveLength(1);
  });

  it("rejects Binance markets missing positive filter steps despite precision fields and OKX SWAP missing positive ctVal", async () => {
    const binanceFeed = new CcxtBinanceUsdmFeed({
      fetchFn: async (url) => {
        if (url.startsWith("https://fapi.binance.com/fapi/v1/exchangeInfo")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                symbols: [
                  {
                    contractType: "PERPETUAL",
                    quoteAsset: "USDT",
                    baseAsset: "NOPREC",
                    status: "TRADING",
                    pricePrecision: 3,
                    quantityPrecision: 3,
                    filters: [],
                  },
                  {
                    contractType: "PERPETUAL",
                    quoteAsset: "USDT",
                    baseAsset: "ZERO",
                    status: "TRADING",
                    pricePrecision: 2,
                    quantityPrecision: 2,
                    filters: [
                      { filterType: "PRICE_FILTER", tickSize: "0" },
                      { filterType: "LOT_SIZE", stepSize: "0.01" },
                    ],
                  },
                  {
                    contractType: "PERPETUAL",
                    quoteAsset: "USDT",
                    baseAsset: "GOOD",
                    status: "TRADING",
                    filters: [
                      { filterType: "PRICE_FILTER", tickSize: "0.1" },
                      { filterType: "LOT_SIZE", stepSize: "0.01" },
                    ],
                  },
                ],
              };
            },
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return { symbols: [] };
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      },
    });
    const binanceDiscovered = await binanceFeed.discoverInstruments("binance");
    expect(
      binanceDiscovered.filter((m) => m.contractType === "perpetual").map((m) => m.instrumentId),
    ).toEqual(["BINANCE:GOOD-USDT-PERP"]);

    const okxFeed = new CcxtOkxFeed({
      fetchFn: async (url) => {
        if (url.includes("instType=SWAP")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                code: "0",
                data: [
                  { instId: "NOCT-USDT-SWAP", state: "live", settleCcy: "USDT", tickSz: "0.01", lotSz: "1" },
                  { instId: "ZEROCT-USDT-SWAP", state: "live", settleCcy: "USDT", tickSz: "0.01", lotSz: "1", ctVal: "0" },
                  { instId: "GOOD-USDT-SWAP", state: "live", settleCcy: "USDT", tickSz: "0.01", lotSz: "1", ctVal: "10" },
                ],
              };
            },
            async text() {
              return "";
            },
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return { code: "0", data: [] };
          },
          async text() {
            return "";
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      },
    });
    const okxDiscovered = await okxFeed.discoverInstruments("okx");
    expect(
      okxDiscovered.filter((m) => m.contractType === "perpetual").map((m) => m.instrumentId),
    ).toEqual(["OKX:GOOD-USDT-PERP"]);
  });
});
