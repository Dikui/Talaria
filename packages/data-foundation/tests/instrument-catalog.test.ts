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
  BINANCE_USDM_EXCHANGE_MARKETS,
  DEFAULT_VENUES,
  FileInstrumentCatalog,
  TalariaDataFoundation,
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
      venue: "binance_usdm",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: "0.1",
      qtyStep: "0.001",
      priceScale: 1,
      qtyScale: 3,
      active: true,
    });

    const eth = catalog.get("ETH-USDT-PERP");
    expect(eth).toEqual({
      instrumentId: "ETH-USDT-PERP",
      venue: "binance_usdm",
      symbol: "ETH/USDT:USDT",
      baseAsset: "ETH",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: "0.01",
      qtyStep: "0.001",
      priceScale: 2,
      qtyScale: 3,
      active: true,
    });

    expect(catalog.resolveVenueSymbol("BTC-USDT-PERP")).toEqual({
      venue: "binance_usdm",
      symbol: "BTC/USDT:USDT",
    });
    expect(catalog.findBySymbol("binance_usdm", "ETH/USDT:USDT")?.instrumentId).toBe("ETH-USDT-PERP");

    const rawJson = JSON.parse(readFileSync(instrumentsFile, "utf8")) as unknown[];
    expect(rawJson).toHaveLength(2);
  });

  it("persists added instruments and shares identical resolution across online and offline callers", () => {
    const dataDir = makeTempDataDir();
    const onlineCatalog = new FileInstrumentCatalog(dataDir);

    onlineCatalog.add({
      instrumentId: "SOL-USDT-PERP",
      venue: "binance_usdm",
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
    expect(offlineCatalog.list()).toHaveLength(3);
    expect(offlineCatalog.resolveVenueSymbol("SOL-USDT-PERP")).toEqual({
      venue: "binance_usdm",
      symbol: "SOL/USDT:USDT",
    });
    expect(offlineCatalog.get("SOL-USDT-PERP")?.priceTick).toBe("0.001");
    expect(() => offlineCatalog.resolveVenueSymbol("UNKNOWN-PERP")).toThrow();
  });

  it("exposes DEFAULT_VENUES and discovers 20 Binance USDT-M markets without mutating fresh 2-item catalog", async () => {
    const dataDir = makeTempDataDir();
    const df = new TalariaDataFoundation({ dataDir });
    try {
      const venues = df.listVenues();
      expect(venues.some((v) => v.venue === "binance_usdm" && v.status === "ACTIVE")).toBe(true);
      expect(venues.some((v) => v.venue === "okx_swap" && v.status === "RESERVED")).toBe(true);

      const markets = await df.discoverVenueInstruments("binance_usdm");
      expect(markets).toHaveLength(BINANCE_USDM_EXCHANGE_MARKETS.length);
      expect(markets).toHaveLength(20);
      expect(markets.some((m) => m.instrumentId === "SOL-USDT-PERP")).toBe(true);

      const solFiltered = await df.discoverVenueInstruments("binance_usdm", { search: "sol" });
      expect(solFiltered.map((m) => m.instrumentId)).toEqual(["SOL-USDT-PERP"]);

      const reservedMarkets = await df.discoverVenueInstruments("okx_swap");
      expect(reservedMarkets).toEqual([]);
      expect(DEFAULT_VENUES.length).toBeGreaterThanOrEqual(5);
    } finally {
      await df.close();
    }
  });
});
