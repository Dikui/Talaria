import { z } from "zod";
import { assertDecimalStr, cmpDec, type DecimalStr } from "./decimal.js";
import { ContractTypeSchema, DecimalStrSchema } from "./market.js";

const ZERO_DEC = assertDecimalStr("0");

const NonNegativeDecimalStrSchema: z.ZodType<DecimalStr> = DecimalStrSchema.refine(
  (value) => cmpDec(value, ZERO_DEC) >= 0,
  { message: "Expected non-negative DecimalStr" },
);

/**
 * In-memory L0 market ticker snapshot normalized across venues (zero raw floats).
 */
export const MarketTickerSnapshotSchema = z.object({
  instrumentId: z.string().min(1),
  venue: z.string().min(1),
  symbol: z.string().min(1),
  contractType: ContractTypeSchema,
  lastPrice: NonNegativeDecimalStrSchema,
  markPrice: NonNegativeDecimalStrSchema.optional(),
  indexPrice: NonNegativeDecimalStrSchema.optional(),
  fundingRate: DecimalStrSchema.optional(),
  nextFundingTs: z.number().int().nonnegative().optional(),
  priceChangePct24h: DecimalStrSchema,
  quoteVolume24h: NonNegativeDecimalStrSchema,
  baseVolume24h: NonNegativeDecimalStrSchema.optional(),
  openInterest: NonNegativeDecimalStrSchema.optional(),
  openInterestValue: NonNegativeDecimalStrSchema.optional(),
  tsEvent: z.number().int().nonnegative(),
  tsAvailable: z.number().int().nonnegative(),
});

export type MarketTickerSnapshot = z.infer<typeof MarketTickerSnapshotSchema>;

export const CANDIDATE_SELECTION_REASONS = [
  "top_volume",
  "price_mover",
  "extreme_funding",
  "volume_spike",
  "oi_mover",
] as const;

export const CandidateSelectionReasonSchema = z.enum(CANDIDATE_SELECTION_REASONS);
export type CandidateSelectionReason = z.infer<typeof CandidateSelectionReasonSchema>;

export const SUPPORTED_SCANNER_VENUES = ["binance", "okx"] as const;
export type SupportedScannerVenue = (typeof SUPPORTED_SCANNER_VENUES)[number];

export const ScannerVenueSchema = z.preprocess(
  (value) => (typeof value === "string" ? value.trim().toLowerCase() : value),
  z.enum(SUPPORTED_SCANNER_VENUES),
);

export const ScannerConfigSchema = z.object({
  enabled: z.boolean(),
  venues: z.array(ScannerVenueSchema).min(1),
  refreshIntervalMs: z.number().int().min(10_000).max(3_600_000),
  topVolumeCount: z.number().int().min(0).max(100),
  anomalyCount: z.number().int().min(0).max(100),
  maxPoolSize: z.number().int().min(1).max(200),
  minQuoteVolume24h: NonNegativeDecimalStrSchema,
  minAbsPriceChangePct24h: NonNegativeDecimalStrSchema,
  minAbsFundingRate: NonNegativeDecimalStrSchema,
  updatedTs: z.number().int().nonnegative(),
  updatedBy: z.string().min(1).optional(),
});

export type ScannerConfig = z.infer<typeof ScannerConfigSchema>;

export const DEFAULT_SCANNER_CONFIG: ScannerConfig = ScannerConfigSchema.parse({
  enabled: true,
  venues: ["binance", "okx"],
  refreshIntervalMs: 300_000,
  topVolumeCount: 30,
  anomalyCount: 20,
  maxPoolSize: 50,
  minQuoteVolume24h: assertDecimalStr("5000000"),
  minAbsPriceChangePct24h: assertDecimalStr("5"),
  minAbsFundingRate: assertDecimalStr("0.0005"),
  updatedTs: 0,
});

export const UpdateScannerConfigInputSchema = z.object({
  enabled: z.boolean().optional(),
  venues: z.array(ScannerVenueSchema).min(1).optional(),
  refreshIntervalMs: z.number().int().min(10_000).max(3_600_000).optional(),
  topVolumeCount: z.number().int().min(0).max(100).optional(),
  anomalyCount: z.number().int().min(0).max(100).optional(),
  maxPoolSize: z.number().int().min(1).max(200).optional(),
  minQuoteVolume24h: NonNegativeDecimalStrSchema.optional(),
  minAbsPriceChangePct24h: NonNegativeDecimalStrSchema.optional(),
  minAbsFundingRate: NonNegativeDecimalStrSchema.optional(),
});

export type UpdateScannerConfigInput = z.infer<typeof UpdateScannerConfigInputSchema>;

export const DynamicCandidateEntrySchema = z.object({
  instrumentId: z.string().min(1),
  venue: z.string().min(1),
  symbol: z.string().min(1),
  reasons: z.array(CandidateSelectionReasonSchema).min(1),
  rank: z.number().int().positive(),
  score: DecimalStrSchema,
  snapshot: MarketTickerSnapshotSchema,
  enteredPoolTs: z.number().int().nonnegative(),
  lastSeenTs: z.number().int().nonnegative(),
});

export type DynamicCandidateEntry = z.infer<typeof DynamicCandidateEntrySchema>;

export const DynamicCandidatePoolSchema = z.object({
  refreshedTs: z.number().int().nonnegative(),
  nextRefreshTs: z.number().int().nonnegative(),
  config: ScannerConfigSchema,
  entries: z.array(DynamicCandidateEntrySchema),
  addedInstrumentIds: z.array(z.string().min(1)),
  removedInstrumentIds: z.array(z.string().min(1)),
  totalUniverseCount: z.number().int().nonnegative(),
});

export type DynamicCandidatePool = z.infer<typeof DynamicCandidatePoolSchema>;
