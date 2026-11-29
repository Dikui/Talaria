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

export const BINANCE_VENUE = "binance" as const;
export const BINANCE_USDM_VENUE = BINANCE_VENUE;

export const DEFAULT_VENUES: readonly VenueDescriptor[] = [
  {
    venue: BINANCE_VENUE,
    displayNameZh: "币安",
    displayNameEn: "Binance",
    shortNameZh: "币安",
    shortNameEn: "Binance",
    category: "crypto",
    supportedContractTypes: ["perpetual", "spot"],
    status: "ACTIVE",
  },
  {
    venue: "okx",
    displayNameZh: "OKX",
    displayNameEn: "OKX",
    shortNameZh: "OKX",
    shortNameEn: "OKX",
    category: "crypto",
    supportedContractTypes: ["perpetual", "spot"],
    status: "RESERVED",
  },
  {
    venue: "bybit",
    displayNameZh: "Bybit",
    displayNameEn: "Bybit",
    shortNameZh: "Bybit",
    shortNameEn: "Bybit",
    category: "crypto",
    supportedContractTypes: ["perpetual", "spot"],
    status: "RESERVED",
  },
  {
    venue: "coinbase",
    displayNameZh: "Coinbase",
    displayNameEn: "Coinbase",
    shortNameZh: "Coinbase",
    shortNameEn: "Coinbase",
    category: "crypto",
    supportedContractTypes: ["spot", "perpetual"],
    status: "RESERVED",
  },
  {
    venue: "us_equities",
    displayNameZh: "美股市场",
    displayNameEn: "US Equities",
    shortNameZh: "美股",
    shortNameEn: "US Equities",
    category: "equity",
    supportedContractTypes: ["equity"],
    status: "RESERVED",
  },
];

export const DEFAULT_INSTRUMENTS: readonly Instrument[] = [
  {
    instrumentId: "BTC-USDT-PERP",
    venue: BINANCE_VENUE,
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
    venue: BINANCE_VENUE,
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

function makeBinancePerp(
  baseAsset: string,
  priceTick: string,
  qtyStep: string,
  priceScale: number,
  qtyScale: number,
): Instrument {
  return {
    instrumentId: `${baseAsset}-USDT-PERP`,
    venue: BINANCE_VENUE,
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

function makeBinanceSpot(
  baseAsset: string,
  priceTick: string,
  qtyStep: string,
  priceScale: number,
  qtyScale: number,
): Instrument {
  return {
    instrumentId: `${baseAsset}-USDT-SPOT`,
    venue: BINANCE_VENUE,
    symbol: `${baseAsset}/USDT`,
    baseAsset,
    quoteAsset: "USDT",
    contractType: "spot",
    priceTick: assertDecimalStr(priceTick),
    qtyStep: assertDecimalStr(qtyStep),
    priceScale,
    qtyScale,
    active: true,
  };
}

export const BINANCE_EXCHANGE_MARKETS: readonly Instrument[] = [
  ...DEFAULT_INSTRUMENTS,
  makeBinancePerp("SOL", "0.01", "0.01", 2, 2),
  makeBinancePerp("BNB", "0.01", "0.01", 2, 2),
  makeBinancePerp("XRP", "0.0001", "0.1", 4, 1),
  makeBinancePerp("DOGE", "0.00001", "1", 5, 0),
  makeBinancePerp("ADA", "0.0001", "1", 4, 0),
  makeBinancePerp("AVAX", "0.001", "0.1", 3, 1),
  makeBinancePerp("LINK", "0.001", "0.01", 3, 2),
  makeBinancePerp("SUI", "0.0001", "0.1", 4, 1),
  makeBinancePerp("DOT", "0.001", "0.1", 3, 1),
  makeBinancePerp("NEAR", "0.0001", "1", 4, 0),
  makeBinancePerp("LTC", "0.01", "0.001", 2, 3),
  makeBinancePerp("APT", "0.0001", "0.1", 4, 1),
  makeBinancePerp("ARB", "0.0001", "0.1", 4, 1),
  makeBinancePerp("OP", "0.0001", "0.1", 4, 1),
  makeBinancePerp("FIL", "0.001", "0.1", 3, 1),
  makeBinancePerp("ATOM", "0.001", "0.01", 3, 2),
  makeBinancePerp("UNI", "0.001", "0.1", 3, 1),
  makeBinancePerp("AAVE", "0.01", "0.01", 2, 2),
  makeBinanceSpot("BTC", "0.01", "0.00001", 2, 5),
  makeBinanceSpot("ETH", "0.01", "0.0001", 2, 4),
  makeBinanceSpot("SOL", "0.01", "0.001", 2, 3),
  makeBinanceSpot("BNB", "0.1", "0.001", 1, 3),
  makeBinanceSpot("XRP", "0.0001", "0.1", 4, 1),
  makeBinanceSpot("DOGE", "0.00001", "1", 5, 0),
  makeBinanceSpot("ADA", "0.0001", "0.1", 4, 1),
  makeBinanceSpot("AVAX", "0.01", "0.01", 2, 2),
  makeBinanceSpot("LINK", "0.01", "0.01", 2, 2),
  makeBinanceSpot("SUI", "0.0001", "0.1", 4, 1),
  makeBinanceSpot("UNI", "0.001", "0.01", 3, 2),
  makeBinanceSpot("AAVE", "0.01", "0.001", 2, 3),
];

export const BINANCE_USDM_EXCHANGE_MARKETS = BINANCE_EXCHANGE_MARKETS;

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
