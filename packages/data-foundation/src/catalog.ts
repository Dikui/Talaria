import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  InstrumentSchema,
  assertDecimalStr,
  type ContractType,
  type DecimalStr,
  type Instrument,
  type InstrumentCatalog,
  type VenueDescriptor,
} from "@talaria/types";

export const BINANCE_USDM_VENUE = "binance_usdm" as const;

export const DEFAULT_VENUES: readonly VenueDescriptor[] = [
  {
    venue: BINANCE_USDM_VENUE,
    displayNameZh: "币安 U 本位永续",
    displayNameEn: "Binance USDT-M",
    shortNameZh: "币安永续",
    shortNameEn: "Binance UM",
    marketCategory: "crypto_perpetual",
    status: "ACTIVE",
  },
  {
    venue: "binance_spot",
    displayNameZh: "币安现货",
    displayNameEn: "Binance Spot",
    shortNameZh: "币安现货",
    shortNameEn: "Binance Spot",
    marketCategory: "crypto_spot",
    status: "RESERVED",
  },
  {
    venue: "okx_swap",
    displayNameZh: "OKX U 本位永续",
    displayNameEn: "OKX USDT Swap",
    shortNameZh: "OKX永续",
    shortNameEn: "OKX Swap",
    marketCategory: "crypto_perpetual",
    status: "RESERVED",
  },
  {
    venue: "bybit_linear",
    displayNameZh: "Bybit U 本位永续",
    displayNameEn: "Bybit USDT Perp",
    shortNameZh: "Bybit永续",
    shortNameEn: "Bybit Perp",
    marketCategory: "crypto_perpetual",
    status: "RESERVED",
  },
  {
    venue: "us_equities",
    displayNameZh: "美股现货",
    displayNameEn: "US Equities",
    shortNameZh: "美股",
    shortNameEn: "US Stock",
    marketCategory: "equity",
    status: "RESERVED",
  },
];

export const DEFAULT_INSTRUMENTS: readonly Instrument[] = [
  {
    instrumentId: "BTC-USDT-PERP",
    venue: BINANCE_USDM_VENUE,
    symbol: "BTC/USDT:USDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 1,
    qtyScale: 3,
    active: true,
  },
  {
    instrumentId: "ETH-USDT-PERP",
    venue: BINANCE_USDM_VENUE,
    symbol: "ETH/USDT:USDT",
    baseAsset: "ETH",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.01"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 2,
    qtyScale: 3,
    active: true,
  },
];

function makeBinanceUsdmPerp(
  baseAsset: string,
  priceTick: string,
  qtyStep: string,
  priceScale: number,
  qtyScale: number,
): Instrument {
  return {
    instrumentId: `${baseAsset}-USDT-PERP`,
    venue: BINANCE_USDM_VENUE,
    symbol: `${baseAsset}/USDT:USDT`,
    baseAsset,
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr(priceTick),
    qtyStep: assertDecimalStr(qtyStep),
    priceScale,
    qtyScale,
    active: true,
  };
}

export const BINANCE_USDM_EXCHANGE_MARKETS: readonly Instrument[] = [
  ...DEFAULT_INSTRUMENTS,
  makeBinanceUsdmPerp("SOL", "0.01", "0.01", 2, 2),
  makeBinanceUsdmPerp("BNB", "0.01", "0.01", 2, 2),
  makeBinanceUsdmPerp("XRP", "0.0001", "0.1", 4, 1),
  makeBinanceUsdmPerp("DOGE", "0.00001", "1", 5, 0),
  makeBinanceUsdmPerp("ADA", "0.0001", "1", 4, 0),
  makeBinanceUsdmPerp("AVAX", "0.001", "0.1", 3, 1),
  makeBinanceUsdmPerp("LINK", "0.001", "0.01", 3, 2),
  makeBinanceUsdmPerp("SUI", "0.0001", "0.1", 4, 1),
  makeBinanceUsdmPerp("DOT", "0.001", "0.1", 3, 1),
  makeBinanceUsdmPerp("NEAR", "0.0001", "1", 4, 0),
  makeBinanceUsdmPerp("LTC", "0.01", "0.001", 2, 3),
  makeBinanceUsdmPerp("APT", "0.0001", "0.1", 4, 1),
  makeBinanceUsdmPerp("ARB", "0.0001", "0.1", 4, 1),
  makeBinanceUsdmPerp("OP", "0.0001", "0.1", 4, 1),
  makeBinanceUsdmPerp("FIL", "0.001", "0.1", 3, 1),
  makeBinanceUsdmPerp("ATOM", "0.001", "0.01", 3, 2),
  makeBinanceUsdmPerp("UNI", "0.001", "0.1", 3, 1),
  makeBinanceUsdmPerp("AAVE", "0.01", "0.01", 2, 2),
];

export interface InstrumentInput {
  readonly instrumentId: string;
  readonly venue: string;
  readonly symbol: string;
  readonly baseAsset: string;
  readonly quoteAsset: string;
  readonly contractType: ContractType;
  readonly priceTick?: DecimalStr | string;
  readonly tickSize?: DecimalStr | string;
  readonly qtyStep?: DecimalStr | string;
  readonly lotSize?: DecimalStr | string;
  readonly priceScale: number;
  readonly qtyScale: number;
  readonly active: boolean;
}

export interface VenueSymbolResolution {
  readonly venue: string;
  readonly symbol: string;
}

/**
 * Persistent JSON-backed InstrumentCatalog shared by online and offline callers.
 */
export class FileInstrumentCatalog implements InstrumentCatalog {
  readonly filePath: string;
  private readonly byId = new Map<string, Instrument>();

  constructor(dataDir: string, initialInstruments: readonly Instrument[] = DEFAULT_INSTRUMENTS) {
    mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, "instruments.json");

    if (existsSync(this.filePath)) {
      this.reload();
    } else {
      for (const spec of initialInstruments) {
        const validated = InstrumentSchema.parse(spec);
        this.byId.set(validated.instrumentId, validated);
      }
      this.persist();
    }
  }

  get(instrumentId: string): Instrument | null {
    return this.byId.get(instrumentId) ?? null;
  }

  list(filter?: { readonly venue?: string; readonly activeOnly?: boolean }): readonly Instrument[] {
    const out: Instrument[] = [];
    for (const item of this.byId.values()) {
      if (filter?.venue !== undefined && item.venue !== filter.venue) {
        continue;
      }
      if (filter?.activeOnly && !item.active) {
        continue;
      }
      out.push(item);
    }
    return out;
  }

  findBySymbol(venue: string, symbol: string): Instrument | null {
    for (const item of this.byId.values()) {
      if (item.venue === venue && item.symbol === symbol) {
        return item;
      }
    }
    return null;
  }

  resolveVenueSymbol(instrumentId: string): VenueSymbolResolution {
    const inst = this.get(instrumentId);
    if (!inst) {
      throw new Error(`Unknown instrumentId in catalog: ${instrumentId}`);
    }
    return {
      venue: inst.venue,
      symbol: inst.symbol,
    };
  }

  add(input: InstrumentInput): Instrument {
    const normalized = InstrumentSchema.parse({
      instrumentId: input.instrumentId,
      venue: input.venue,
      symbol: input.symbol,
      baseAsset: input.baseAsset,
      quoteAsset: input.quoteAsset,
      contractType: input.contractType,
      priceTick: input.priceTick ?? input.tickSize,
      qtyStep: input.qtyStep ?? input.lotSize,
      priceScale: input.priceScale,
      qtyScale: input.qtyScale,
      active: input.active,
    });
    this.byId.set(normalized.instrumentId, normalized);
    this.persist();
    return normalized;
  }

  reload(): void {
    const raw = readFileSync(this.filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error(`Expected array in instruments catalog at ${this.filePath}`);
    }
    this.byId.clear();
    for (const entry of parsed) {
      const inst = InstrumentSchema.parse(entry);
      this.byId.set(inst.instrumentId, inst);
    }
  }

  private persist(): void {
    const items = Array.from(this.byId.values()).sort((a, b) =>
      a.instrumentId.localeCompare(b.instrumentId),
    );
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmpPath, `${JSON.stringify(items, null, 2)}\n`, "utf8");
    renameSync(tmpPath, this.filePath);
  }
}
