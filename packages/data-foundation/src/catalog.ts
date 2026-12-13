import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  InstrumentSchema,
  assertDecimalStr,
  type ContractType,
  type DecimalStr,
  type Instrument,
  type InstrumentCatalog,
  type LeverageBracket,
  type MarginMode,
  type PositionMode,
  type VenueDescriptor,
} from "@talaria/types";

export const OKX_VENUE = "okx" as const;
export const BINANCE_VENUE = "binance" as const;
export const BINANCE_USDM_VENUE = BINANCE_VENUE;

export const DEFAULT_VENUES: readonly VenueDescriptor[] = [
  {
    venue: BINANCE_VENUE,
    displayName: "Binance",
    shortName: "Binance",
    category: "crypto",
    supportedContractTypes: ["perpetual", "spot"],
    status: "ACTIVE",
  },
  {
    venue: OKX_VENUE,
    displayName: "OKX",
    shortName: "OKX",
    category: "crypto",
    supportedContractTypes: ["perpetual", "spot"],
    status: "ACTIVE",
  },
  {
    venue: "bybit",
    displayName: "Bybit",
    shortName: "Bybit",
    category: "crypto",
    supportedContractTypes: ["perpetual", "spot"],
    status: "RESERVED",
  },
  {
    venue: "coinbase",
    displayName: "Coinbase",
    shortName: "Coinbase",
    category: "crypto",
    supportedContractTypes: ["spot", "perpetual"],
    status: "RESERVED",
  },
  {
    venue: "us_equities",
    displayName: "NASDAQ / NYSE",
    shortName: "NASDAQ",
    category: "equity",
    supportedContractTypes: ["equity"],
    status: "RESERVED",
  },
];

export const DEFAULT_BINANCE_PERP_BRACKETS: readonly LeverageBracket[] = [
  {
    bracket: 1,
    initialLeverage: 125,
    notionalFloor: assertDecimalStr("0"),
    notionalCap: assertDecimalStr("50000"),
    maintMarginRatio: assertDecimalStr("0.004"),
    cum: assertDecimalStr("0"),
  },
  {
    bracket: 2,
    initialLeverage: 100,
    notionalFloor: assertDecimalStr("50000"),
    notionalCap: assertDecimalStr("250000"),
    maintMarginRatio: assertDecimalStr("0.005"),
    cum: assertDecimalStr("50"),
  },
  {
    bracket: 3,
    initialLeverage: 50,
    notionalFloor: assertDecimalStr("250000"),
    notionalCap: assertDecimalStr("1000000"),
    maintMarginRatio: assertDecimalStr("0.01"),
    cum: assertDecimalStr("1300"),
  },
  {
    bracket: 4,
    initialLeverage: 20,
    notionalFloor: assertDecimalStr("1000000"),
    notionalCap: assertDecimalStr("5000000"),
    maintMarginRatio: assertDecimalStr("0.025"),
    cum: assertDecimalStr("16300"),
  },
];

export const DEFAULT_OKX_PERP_BRACKETS: readonly LeverageBracket[] = [
  {
    bracket: 1,
    initialLeverage: 100,
    notionalFloor: assertDecimalStr("0"),
    notionalCap: assertDecimalStr("100000"),
    maintMarginRatio: assertDecimalStr("0.005"),
    cum: assertDecimalStr("0"),
  },
  {
    bracket: 2,
    initialLeverage: 50,
    notionalFloor: assertDecimalStr("100000"),
    notionalCap: assertDecimalStr("1000000"),
    maintMarginRatio: assertDecimalStr("0.01"),
    cum: assertDecimalStr("500"),
  },
  {
    bracket: 3,
    initialLeverage: 20,
    notionalFloor: assertDecimalStr("1000000"),
    notionalCap: assertDecimalStr("5000000"),
    maintMarginRatio: assertDecimalStr("0.025"),
    cum: assertDecimalStr("15500"),
  },
];

export interface ResolvedInstrumentExecutionSpec {
  readonly minQty: DecimalStr;
  readonly maxQty: DecimalStr;
  readonly minNotional: DecimalStr;
  readonly maxLeverage: number;
  readonly leverageBrackets: readonly LeverageBracket[];
  readonly defaultMakerFeeRate: DecimalStr;
  readonly defaultTakerFeeRate: DecimalStr;
  readonly liquidationFeeRate: DecimalStr;
  readonly supportedPositionModes: readonly PositionMode[];
  readonly supportedMarginModes: readonly MarginMode[];
}

export function resolveInstrumentExecutionSpec(
  instrument: Instrument,
): ResolvedInstrumentExecutionSpec {
  const isSpot = instrument.contractType === "spot" || instrument.contractType === "equity";
  const defaultBrackets =
    instrument.venue === OKX_VENUE ? DEFAULT_OKX_PERP_BRACKETS : DEFAULT_BINANCE_PERP_BRACKETS;
  return {
    minQty: instrument.minQty ?? instrument.qtyStep,
    maxQty: instrument.maxQty ?? assertDecimalStr("1000000"),
    minNotional:
      instrument.minNotional ??
      assertDecimalStr(instrument.venue === OKX_VENUE ? "1" : "5"),
    maxLeverage: instrument.maxLeverage ?? (isSpot ? 1 : instrument.venue === OKX_VENUE ? 100 : 125),
    leverageBrackets:
      instrument.leverageBrackets && instrument.leverageBrackets.length > 0
        ? instrument.leverageBrackets
        : isSpot
          ? [
              {
                bracket: 1,
                initialLeverage: 1,
                notionalFloor: assertDecimalStr("0"),
                notionalCap: assertDecimalStr("100000000"),
                maintMarginRatio: assertDecimalStr("0"),
                cum: assertDecimalStr("0"),
              },
            ]
          : defaultBrackets,
    defaultMakerFeeRate:
      instrument.defaultMakerFeeRate ??
      assertDecimalStr(isSpot ? "0.001" : "0.0002"),
    defaultTakerFeeRate:
      instrument.defaultTakerFeeRate ??
      assertDecimalStr(isSpot ? "0.001" : "0.0005"),
    liquidationFeeRate:
      instrument.liquidationFeeRate ??
      assertDecimalStr(isSpot ? "0" : "0.005"),
    supportedPositionModes: instrument.supportedPositionModes ?? ["one_way"],
    supportedMarginModes:
      instrument.supportedMarginModes ?? (isSpot ? ["isolated"] : ["isolated", "cross"]),
  };
}

function makeBinancePerp(
  baseAsset: string,
  priceTick: string,
  qtyStep: string,
  priceScale: number,
  qtyScale: number,
): Instrument {
  return {
    instrumentId: `BINANCE:${baseAsset}-USDT-PERP`,
    venue: BINANCE_VENUE,
    symbol: `${baseAsset}/USDT:USDT`,
    baseAsset,
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr(priceTick),
    qtyStep: assertDecimalStr(qtyStep),
    priceScale,
    qtyScale,
    fundingIntervalHours: 8,
    minQty: assertDecimalStr(qtyStep),
    maxQty: assertDecimalStr("1000000"),
    minNotional: assertDecimalStr("5"),
    maxLeverage: 125,
    leverageBrackets: [...DEFAULT_BINANCE_PERP_BRACKETS],
    defaultMakerFeeRate: assertDecimalStr("0.0002"),
    defaultTakerFeeRate: assertDecimalStr("0.0005"),
    liquidationFeeRate: assertDecimalStr("0.005"),
    supportedPositionModes: ["one_way"],
    supportedMarginModes: ["isolated", "cross"],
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
    instrumentId: `BINANCE:${baseAsset}-USDT-SPOT`,
    venue: BINANCE_VENUE,
    symbol: `${baseAsset}/USDT`,
    baseAsset,
    quoteAsset: "USDT",
    contractType: "spot",
    priceTick: assertDecimalStr(priceTick),
    qtyStep: assertDecimalStr(qtyStep),
    priceScale,
    qtyScale,
    minQty: assertDecimalStr(qtyStep),
    maxQty: assertDecimalStr("1000000"),
    minNotional: assertDecimalStr("5"),
    maxLeverage: 1,
    defaultMakerFeeRate: assertDecimalStr("0.001"),
    defaultTakerFeeRate: assertDecimalStr("0.001"),
    supportedPositionModes: ["one_way"],
    supportedMarginModes: ["isolated"],
    active: true,
  };
}

function makeOkxPerp(
  baseAsset: string,
  priceTick: string,
  qtyStep: string,
  priceScale: number,
  qtyScale: number,
  contractSize: string,
): Instrument {
  return {
    instrumentId: `OKX:${baseAsset}-USDT-PERP`,
    venue: OKX_VENUE,
    symbol: `${baseAsset}/USDT:USDT`,
    baseAsset,
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr(priceTick),
    qtyStep: assertDecimalStr(qtyStep),
    priceScale,
    qtyScale,
    contractSize: assertDecimalStr(contractSize),
    fundingIntervalHours: 8,
    minQty: assertDecimalStr(qtyStep),
    maxQty: assertDecimalStr("1000000"),
    minNotional: assertDecimalStr("1"),
    maxLeverage: 100,
    leverageBrackets: [...DEFAULT_OKX_PERP_BRACKETS],
    defaultMakerFeeRate: assertDecimalStr("0.0002"),
    defaultTakerFeeRate: assertDecimalStr("0.0005"),
    liquidationFeeRate: assertDecimalStr("0.005"),
    supportedPositionModes: ["one_way"],
    supportedMarginModes: ["isolated", "cross"],
    active: true,
  };
}

function makeOkxSpot(
  baseAsset: string,
  priceTick: string,
  qtyStep: string,
  priceScale: number,
  qtyScale: number,
): Instrument {
  return {
    instrumentId: `OKX:${baseAsset}-USDT-SPOT`,
    venue: OKX_VENUE,
    symbol: `${baseAsset}/USDT`,
    baseAsset,
    quoteAsset: "USDT",
    contractType: "spot",
    priceTick: assertDecimalStr(priceTick),
    qtyStep: assertDecimalStr(qtyStep),
    priceScale,
    qtyScale,
    minQty: assertDecimalStr(qtyStep),
    maxQty: assertDecimalStr("1000000"),
    minNotional: assertDecimalStr("1"),
    maxLeverage: 1,
    defaultMakerFeeRate: assertDecimalStr("0.0008"),
    defaultTakerFeeRate: assertDecimalStr("0.001"),
    supportedPositionModes: ["one_way"],
    supportedMarginModes: ["isolated"],
    active: true,
  };
}

export const OKX_EXCHANGE_MARKETS: readonly Instrument[] = [
  makeOkxPerp("BTC", "0.1", "0.0001", 1, 4, "0.01"),
  makeOkxPerp("ETH", "0.01", "0.001", 2, 3, "0.1"),
  makeOkxPerp("SOL", "0.01", "0.01", 2, 2, "1"),
  makeOkxPerp("BNB", "0.01", "0.01", 2, 2, "0.01"),
  makeOkxPerp("XRP", "0.0001", "1", 4, 0, "100"),
  makeOkxPerp("DOGE", "0.00001", "10", 5, 0, "1000"),
  makeOkxPerp("ADA", "0.0001", "1", 4, 0, "100"),
  makeOkxPerp("AVAX", "0.001", "0.1", 3, 1, "1"),
  makeOkxPerp("LINK", "0.001", "0.1", 3, 1, "1"),
  makeOkxPerp("SUI", "0.0001", "1", 4, 0, "10"),
  makeOkxPerp("DOT", "0.001", "0.1", 3, 1, "1"),
  makeOkxPerp("NEAR", "0.0001", "1", 4, 0, "10"),
  makeOkxPerp("LTC", "0.01", "0.01", 2, 2, "1"),
  makeOkxPerp("APT", "0.0001", "0.1", 4, 1, "1"),
  makeOkxPerp("ARB", "0.0001", "1", 4, 0, "10"),
  makeOkxPerp("OP", "0.0001", "0.1", 4, 1, "1"),
  makeOkxPerp("FIL", "0.001", "0.1", 3, 1, "0.1"),
  makeOkxPerp("ATOM", "0.001", "0.1", 3, 1, "1"),
  makeOkxPerp("UNI", "0.001", "0.1", 3, 1, "1"),
  makeOkxPerp("AAVE", "0.01", "0.01", 2, 2, "0.1"),
  makeOkxSpot("BTC", "0.1", "0.00001", 1, 5),
  makeOkxSpot("ETH", "0.01", "0.0001", 2, 4),
  makeOkxSpot("SOL", "0.01", "0.001", 2, 3),
  makeOkxSpot("BNB", "0.1", "0.001", 1, 3),
  makeOkxSpot("XRP", "0.0001", "0.1", 4, 1),
  makeOkxSpot("DOGE", "0.00001", "1", 5, 0),
  makeOkxSpot("ADA", "0.0001", "0.1", 4, 1),
  makeOkxSpot("AVAX", "0.01", "0.01", 2, 2),
  makeOkxSpot("LINK", "0.01", "0.01", 2, 2),
  makeOkxSpot("SUI", "0.0001", "0.1", 4, 1),
  makeOkxSpot("UNI", "0.001", "0.01", 3, 2),
  makeOkxSpot("AAVE", "0.01", "0.001", 2, 3),
];

export const BINANCE_EXCHANGE_MARKETS: readonly Instrument[] = [
  makeBinancePerp("BTC", "0.1", "0.001", 1, 3),
  makeBinancePerp("ETH", "0.01", "0.001", 2, 3),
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

export const DEFAULT_INSTRUMENTS: readonly Instrument[] = [
  BINANCE_EXCHANGE_MARKETS[0]!, // BINANCE:BTC-USDT-PERP
  BINANCE_EXCHANGE_MARKETS[1]!, // BINANCE:ETH-USDT-PERP
  BINANCE_EXCHANGE_MARKETS[2]!, // BINANCE:SOL-USDT-PERP
  OKX_EXCHANGE_MARKETS[0]!, // OKX:BTC-USDT-PERP
  OKX_EXCHANGE_MARKETS[1]!, // OKX:ETH-USDT-PERP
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
  readonly contractSize?: DecimalStr | string;
  readonly fundingIntervalHours?: number;
  readonly minQty?: DecimalStr | string;
  readonly maxQty?: DecimalStr | string;
  readonly minNotional?: DecimalStr | string;
  readonly maxLeverage?: number;
  readonly leverageBrackets?: readonly LeverageBracket[];
  readonly defaultMakerFeeRate?: DecimalStr | string;
  readonly defaultTakerFeeRate?: DecimalStr | string;
  readonly liquidationFeeRate?: DecimalStr | string;
  readonly supportedPositionModes?: readonly PositionMode[];
  readonly supportedMarginModes?: readonly MarginMode[];
  readonly active: boolean;
}

export interface VenueSymbolResolution {
  readonly venue: string;
  readonly symbol: string;
}

/**
 * Validates that a single path segment contains no traversal tokens, separators, or null bytes.
 */
export function assertSafePathSegment(value: string, label: string): string {
  if (
    value.length === 0 ||
    value.includes("\0") ||
    value.includes("/") ||
    value.includes("\\") ||
    value === "." ||
    value === ".." ||
    value.includes("..")
  ) {
    throw new Error(`Invalid ${label} path segment: ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * Resolves `relPath` under `rootDir` and ensures the final path stays strictly inside `rootDir`.
 */
export function resolvePathInsideRoot(rootDir: string, relPath: string): string {
  if (relPath.length === 0 || relPath.includes("\0") || path.isAbsolute(relPath)) {
    throw new Error(`Unsafe relative path: ${JSON.stringify(relPath)}`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (
    relative.length === 0 ||
    relative === "." ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Path escapes dataDir root: ${JSON.stringify(relPath)}`);
  }
  return resolvedTarget;
}

/**
 * Strips any `<VENUE>:` prefix and replaces colons so cold-store paths stay portable.
 */
export function instrumentStorageSlug(instrumentId: string): string {
  assertSafePathSegment(instrumentId, "instrumentId");
  const idx = instrumentId.indexOf(":");
  const local = idx >= 0 ? instrumentId.slice(idx + 1) : instrumentId;
  const slug = local.replaceAll(":", "-");
  return assertSafePathSegment(slug, "instrumentStorageSlug");
}

export interface FileInstrumentCatalogOptions {
  readonly readOnly?: boolean;
}

/**
 * Persistent JSON-backed InstrumentCatalog shared by online and offline callers.
 * Supports canonical `<VENUE>:<BASE>-<QUOTE>-<TYPE>` IDs plus non-polluting lookup
 * for legacy unprefixed IDs (`BTC-USDT-PERP` -> Binance legacy default).
 */
export class FileInstrumentCatalog implements InstrumentCatalog {
  readonly filePath: string;
  private readonly readOnly: boolean;
  private readonly byId = new Map<string, Instrument>();

  constructor(
    dataDir: string,
    initialInstruments: readonly Instrument[] = DEFAULT_INSTRUMENTS,
    options: FileInstrumentCatalogOptions = {},
  ) {
    this.readOnly = options.readOnly === true;
    this.filePath = path.join(dataDir, "instruments.json");

    if (!this.readOnly) {
      mkdirSync(dataDir, { recursive: true });
    }

    if (existsSync(this.filePath)) {
      this.reload();
    } else {
      for (const spec of initialInstruments) {
        const validated = InstrumentSchema.parse(spec);
        this.byId.set(validated.instrumentId, validated);
      }
      if (!this.readOnly) {
        this.persist();
      }
    }
  }

  get(instrumentId: string): Instrument | null {
    const exact = this.byId.get(instrumentId);
    if (exact) {
      return exact;
    }
    if (!instrumentId.includes(":")) {
      const legacy =
        this.byId.get(`BINANCE:${instrumentId}`) ?? this.byId.get(`OKX:${instrumentId}`);
      if (legacy) {
        return { ...legacy, instrumentId };
      }
    }
    return null;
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
    if (this.readOnly) {
      throw new Error("FileInstrumentCatalog is in read-only mode");
    }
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
      ...(input.contractSize !== undefined ? { contractSize: input.contractSize } : {}),
      ...(input.fundingIntervalHours !== undefined
        ? { fundingIntervalHours: input.fundingIntervalHours }
        : {}),
      ...(input.minQty !== undefined ? { minQty: input.minQty } : {}),
      ...(input.maxQty !== undefined ? { maxQty: input.maxQty } : {}),
      ...(input.minNotional !== undefined ? { minNotional: input.minNotional } : {}),
      ...(input.maxLeverage !== undefined ? { maxLeverage: input.maxLeverage } : {}),
      ...(input.leverageBrackets !== undefined
        ? { leverageBrackets: input.leverageBrackets }
        : {}),
      ...(input.defaultMakerFeeRate !== undefined
        ? { defaultMakerFeeRate: input.defaultMakerFeeRate }
        : {}),
      ...(input.defaultTakerFeeRate !== undefined
        ? { defaultTakerFeeRate: input.defaultTakerFeeRate }
        : {}),
      ...(input.liquidationFeeRate !== undefined
        ? { liquidationFeeRate: input.liquidationFeeRate }
        : {}),
      ...(input.supportedPositionModes !== undefined
        ? { supportedPositionModes: input.supportedPositionModes }
        : {}),
      ...(input.supportedMarginModes !== undefined
        ? { supportedMarginModes: input.supportedMarginModes }
        : {}),
      active: input.active,
    });
    assertSafePathSegment(normalized.venue, "venue");
    instrumentStorageSlug(normalized.instrumentId);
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
