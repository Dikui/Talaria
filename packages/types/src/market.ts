import { z } from "zod";
import { assertDecimalStr, type DecimalStr } from "./decimal.js";

/**
 * Zod schema validating and branding finite base-10 decimal strings.
 */
export const DecimalStrSchema: z.ZodType<DecimalStr> = z.string().transform((val, ctx) => {
  try {
    return assertDecimalStr(val);
  } catch (error) {
    ctx.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : "Invalid DecimalStr",
    });
    return z.NEVER;
  }
});

export const TIMEFRAMES = [
  "1m",
  "3m",
  "5m",
  "15m",
  "30m",
  "1h",
  "2h",
  "4h",
  "6h",
  "8h",
  "12h",
  "1d",
  "3d",
  "1w",
  "1M",
] as const;

export const TimeframeSchema = z.enum(TIMEFRAMES);
export type Timeframe = z.infer<typeof TimeframeSchema>;

export const ContractTypeSchema = z.enum(["perpetual", "spot", "futures", "equity"]);
export type ContractType = z.infer<typeof ContractTypeSchema>;

export const VenueStatusSchema = z.enum(["ACTIVE", "RESERVED"]);
export type VenueStatus = z.infer<typeof VenueStatusSchema>;

export const VenueCategorySchema = z.enum(["crypto", "equity"]);
export type VenueCategory = z.infer<typeof VenueCategorySchema>;

export const VenueDescriptorSchema = z.object({
  venue: z.string().min(1),
  displayNameZh: z.string().min(1),
  displayNameEn: z.string().min(1),
  shortNameZh: z.string().min(1),
  shortNameEn: z.string().min(1),
  category: VenueCategorySchema,
  supportedContractTypes: z.array(ContractTypeSchema).min(1),
  status: VenueStatusSchema,
});
export type VenueDescriptor = z.infer<typeof VenueDescriptorSchema>;

export type VenueId = string;

export const InstrumentSchema = z.object({
  instrumentId: z.string().min(1),
  venue: z.string().min(1),
  symbol: z.string().min(1),
  baseAsset: z.string().min(1),
  quoteAsset: z.string().min(1),
  contractType: ContractTypeSchema,
  priceTick: DecimalStrSchema,
  qtyStep: DecimalStrSchema,
  priceScale: z.number().int().nonnegative(),
  qtyScale: z.number().int().nonnegative(),
  active: z.boolean(),
});

export type Instrument = z.infer<typeof InstrumentSchema>;

export interface InstrumentCatalog {
  get(instrumentId: string): Instrument | null;
  list(filter?: { readonly venue?: string; readonly activeOnly?: boolean }): readonly Instrument[];
  findBySymbol(venue: string, symbol: string): Instrument | null;
}

export const BarRecordSchema = z.object({
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  tsEvent: z.number().int().nonnegative(),
  tsAvailable: z.number().int().nonnegative(),
  open: DecimalStrSchema,
  high: DecimalStrSchema,
  low: DecimalStrSchema,
  close: DecimalStrSchema,
  volume: DecimalStrSchema,
  quoteVolume: DecimalStrSchema.optional(),
  isClosed: z.boolean(),
  revision: z.number().int().positive().optional(),
});

export type BarRecord = z.infer<typeof BarRecordSchema>;

export const DERIVATIVE_KINDS = [
  "funding_rate",
  "mark_price",
  "index_price",
  "open_interest",
] as const;

export const DerivativeKindSchema = z.enum(DERIVATIVE_KINDS);
export type DerivativeKind = z.infer<typeof DerivativeKindSchema>;

export const DerivativeRecordSchema = z.object({
  instrumentId: z.string().min(1),
  kind: DerivativeKindSchema,
  tsEvent: z.number().int().nonnegative(),
  tsAvailable: z.number().int().nonnegative(),
  value: DecimalStrSchema,
  nextFundingTs: z.number().int().nonnegative().optional(),
  revision: z.number().int().positive().optional(),
});

export type DerivativeRecord = z.infer<typeof DerivativeRecordSchema>;

export interface MarketTickEvent {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly tsEvent: number;
  readonly tsAvailable: number;
  readonly bar: BarRecord;
  readonly isBarClosed: boolean;
}
