import { z } from "zod";
import { assertDecimalStr, normalizeDecimalStr, type DecimalStr } from "./decimal.js";
import { OutputSourceSchema, type OutputSource } from "./output-source.js";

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
  displayName: z.string().min(1),
  shortName: z.string().min(1),
  category: VenueCategorySchema,
  supportedContractTypes: z.array(ContractTypeSchema).min(1),
  status: VenueStatusSchema,
});
export type VenueDescriptor = z.infer<typeof VenueDescriptorSchema>;

export const DERIVATIVE_CAPABILITY_TIERS = [
  "FULL_HISTORY",
  "BOUNDED_LOOKBACK",
  "UNAVAILABLE",
] as const;
export const DerivativeCapabilityTierSchema = z.enum(DERIVATIVE_CAPABILITY_TIERS);
export type DerivativeCapabilityTier = z.infer<typeof DerivativeCapabilityTierSchema>;

export const DerivativeGranularityRuleSchema = z.object({
  granularity: z.string().min(1),
  earliestHistoryTs: z.number().int().nonnegative().optional(),
  maxLookbackDays: z.number().int().positive().optional(),
  maxPoints: z.number().int().positive().optional(),
});
export type DerivativeGranularityRule = z.infer<typeof DerivativeGranularityRuleSchema>;

export const VenueBarCapabilitySchema = z.object({
  supportedTimeframes: z.array(TimeframeSchema).min(1),
  earliestPerpHistoryTs: z.number().int().nonnegative().optional(),
  earliestSpotHistoryTs: z.number().int().nonnegative().optional(),
  supportsTakerBuyInBars: z.boolean(),
  note: z.string().min(1),
});
export type VenueBarCapability = z.infer<typeof VenueBarCapabilitySchema>;

export const MicrostructureHistoryPolicySchema = z.object({
  kind: z.enum(["liquidations", "orderbook_summary"]),
  realtimeOnly: z.literal(true),
  includedInHistoricalDownload: z.literal(false),
  persistedForEvidenceSnapshot: z.literal(true),
  note: z.string().min(1),
});
export type MicrostructureHistoryPolicy = z.infer<typeof MicrostructureHistoryPolicySchema>;

export const MARGIN_MODES = ["isolated", "cross"] as const;
export const MarginModeSchema = z.enum(MARGIN_MODES);
export type MarginMode = z.infer<typeof MarginModeSchema>;

export const POSITION_MODES = ["one_way", "hedge"] as const;
export const PositionModeSchema = z.enum(POSITION_MODES);
export type PositionMode = z.infer<typeof POSITION_MODES>;

export const LeverageBracketSchema = z.object({
  bracket: z.number().int().positive(),
  initialLeverage: z.number().int().positive(),
  notionalFloor: DecimalStrSchema,
  notionalCap: DecimalStrSchema,
  maintMarginRatio: DecimalStrSchema,
  cum: DecimalStrSchema,
});
export type LeverageBracket = z.infer<typeof LeverageBracketSchema>;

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
  contractSize: DecimalStrSchema.optional(),
  fundingIntervalHours: z.number().int().positive().optional(),
  minQty: DecimalStrSchema.optional(),
  maxQty: DecimalStrSchema.optional(),
  minNotional: DecimalStrSchema.optional(),
  maxLeverage: z.number().int().positive().optional(),
  leverageBrackets: z.array(LeverageBracketSchema).min(1).optional(),
  defaultMakerFeeRate: DecimalStrSchema.optional(),
  defaultTakerFeeRate: DecimalStrSchema.optional(),
  liquidationFeeRate: DecimalStrSchema.optional(),
  supportedPositionModes: z.array(PositionModeSchema).min(1).optional(),
  supportedMarginModes: z.array(MarginModeSchema).min(1).optional(),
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
  takerBuyVolume: DecimalStrSchema.optional(),
  takerBuyQuoteVolume: DecimalStrSchema.optional(),
  isClosed: z.boolean(),
  revision: z.number().int().positive().optional(),
});

export type BarRecord = z.infer<typeof BarRecordSchema>;

export const DERIVATIVE_KINDS = [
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
] as const;

export const DerivativeKindSchema = z.enum(DERIVATIVE_KINDS);
export type DerivativeKind = z.infer<typeof DerivativeKindSchema>;

export const DerivativeRecordSchema = z.object({
  instrumentId: z.string().min(1),
  kind: DerivativeKindSchema,
  granularity: z.string().min(1).optional(),
  tsEvent: z.number().int().nonnegative(),
  tsAvailable: z.number().int().nonnegative(),
  value: DecimalStrSchema,
  nextFundingTs: z.number().int().nonnegative().optional(),
  fundingIntervalHours: z.number().int().positive().optional(),
  revision: z.number().int().positive().optional(),
});

export type DerivativeRecord = z.infer<typeof DerivativeRecordSchema>;

export const LIQUIDATION_SIDES = ["long", "short"] as const;
export const LiquidationSideSchema = z.enum(LIQUIDATION_SIDES);
/** `"long"` = liquidated long position; `"short"` = liquidated short position. */
export type LiquidationSide = z.infer<typeof LiquidationSideSchema>;

export const LIQUIDATION_SOURCES = ["ws", "rest"] as const;
export const LiquidationSourceSchema = z.enum(LIQUIDATION_SOURCES);
export type LiquidationSource = z.infer<typeof LiquidationSourceSchema>;

export const LiquidationRecordSchema = z.object({
  instrumentId: z.string().min(1),
  tsEvent: z.number().int().nonnegative(),
  tsAvailable: z.number().int().nonnegative(),
  side: LiquidationSideSchema,
  price: DecimalStrSchema,
  qty: DecimalStrSchema,
  notional: DecimalStrSchema,
  source: LiquidationSourceSchema,
  eventId: z.string().min(1).optional(),
  revision: z.number().int().positive().optional(),
});

export type LiquidationRecord = z.infer<typeof LiquidationRecordSchema>;

/**
 * Canonical deduplication key for LiquidationRecord revisions (prefers `eventId`,
 * otherwise normalizes `price` and `qty` so trailing zeros match across hot/cold stores).
 */
export function liquidationDedupKey(
  record: Pick<
    LiquidationRecord,
    "instrumentId" | "tsEvent" | "side" | "price" | "qty" | "eventId"
  >,
): string {
  if (record.eventId !== undefined) {
    return record.eventId;
  }
  return `${record.instrumentId}|${record.tsEvent}|${record.side}|${normalizeDecimalStr(record.price)}|${normalizeDecimalStr(record.qty)}`;
}

export const OrderBookSummaryRecordSchema = z.object({
  instrumentId: z.string().min(1),
  tsEvent: z.number().int().nonnegative(),
  tsAvailable: z.number().int().nonnegative(),
  bestBid: DecimalStrSchema,
  bestAsk: DecimalStrSchema,
  spreadBps: DecimalStrSchema,
  bidDepth05Pct: DecimalStrSchema,
  askDepth05Pct: DecimalStrSchema,
  obi05Pct: DecimalStrSchema,
  bidDepth20Pct: DecimalStrSchema,
  askDepth20Pct: DecimalStrSchema,
  obi20Pct: DecimalStrSchema,
  wallBandPct: DecimalStrSchema,
  bidWallPrice: DecimalStrSchema,
  bidWallNotional: DecimalStrSchema,
  askWallPrice: DecimalStrSchema,
  askWallNotional: DecimalStrSchema,
  revision: z.number().int().positive().optional(),
});

export type OrderBookSummaryRecord = z.infer<typeof OrderBookSummaryRecordSchema>;

export const MicrostructureCoverageNoticeSchema = z.object({
  instrumentId: z.string().min(1),
  venue: z.string().min(1),
  earliestLiquidationTs: z.number().int().nonnegative().optional(),
  latestLiquidationTs: z.number().int().nonnegative().optional(),
  earliestOrderBookTs: z.number().int().nonnegative().optional(),
  latestOrderBookTs: z.number().int().nonnegative().optional(),
  liquidationNote: z.string(),
  orderBookNote: z.string(),
});

export type MicrostructureCoverageNotice = z.infer<typeof MicrostructureCoverageNoticeSchema>;

export interface MarketTickEvent {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly tsEvent: number;
  readonly tsAvailable: number;
  readonly bar: BarRecord;
  readonly isBarClosed: boolean;
}

export const FEED_CONNECTION_MODES = [
  "LIVE",
  "DEMO",
  "RECONNECTING",
  "BACKFILLING",
  "STALE",
  "OFFLINE",
] as const;

export const FeedConnectionModeSchema = z.enum(FEED_CONNECTION_MODES);
export type FeedConnectionMode = z.infer<typeof FeedConnectionModeSchema>;

export const FeedStreamStatusSchema = z.object({
  streamKey: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema.optional(),
  kind: z.enum(["bars", "derivatives", "liquidations", "orderbook_summary"]),
  mode: FeedConnectionModeSchema,
  lastEventTs: z.number().int().nonnegative().optional(),
  lastAvailableTs: z.number().int().nonnegative().optional(),
  reconnectAttempt: z.number().int().nonnegative(),
  gapCount: z.number().int().nonnegative(),
  message: z.string().optional(),
  updatedTs: z.number().int().nonnegative(),
});

export type FeedStreamStatus = z.infer<typeof FeedStreamStatusSchema>;

export const DOWNLOAD_JOB_STATES = [
  "QUEUED",
  "RUNNING",
  "PAUSED",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
] as const;

export const DownloadJobStateSchema = z.enum(DOWNLOAD_JOB_STATES);
export type DownloadJobState = z.infer<typeof DownloadJobStateSchema>;

export const DOWNLOAD_RANGE_PRESETS = ["7d", "30d", "90d", "1y", "all", "incremental"] as const;
export const DownloadRangePresetSchema = z.enum(DOWNLOAD_RANGE_PRESETS);
export type DownloadRangePreset = z.infer<typeof DownloadRangePresetSchema>;

export const DownloadCoverageSummarySchema = z.object({
  earliestBarTs: z.number().int().nonnegative().optional(),
  latestBarTs: z.number().int().nonnegative().optional(),
  earliestDerivativeTs: z.number().int().nonnegative().optional(),
  latestDerivativeTs: z.number().int().nonnegative().optional(),
  bytesOnDisk: z.number().int().nonnegative(),
  note: z.string().optional(),
});

export type DownloadCoverageSummary = z.infer<typeof DownloadCoverageSummarySchema>;

export const DownloadJobSchema = z.object({
  jobId: z.string().min(1),
  venue: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframes: z.array(TimeframeSchema).min(1),
  includeDerivatives: z.boolean(),
  derivativeGranularities: z.array(z.string().min(1)).min(1).optional(),
  rangePreset: DownloadRangePresetSchema,
  startTs: z.number().int().nonnegative(),
  endTs: z.number().int().nonnegative(),
  state: DownloadJobStateSchema,
  source: OutputSourceSchema.optional(),
  progressPct: z.number().int().min(0).max(100),
  barsDownloaded: z.number().int().nonnegative(),
  derivativesDownloaded: z.number().int().nonnegative(),
  currentStep: z.string().optional(),
  errorMessage: z.string().optional(),
  coverage: DownloadCoverageSummarySchema,
  createdTs: z.number().int().nonnegative(),
  updatedTs: z.number().int().nonnegative(),
});

export type DownloadJob = z.infer<typeof DownloadJobSchema>;

export function resolveDownloadJobSource(job: Pick<DownloadJob, "source">): OutputSource {
  return job.source ?? "HUMAN";
}

export const CreateDownloadJobInputSchema = z.object({
  instrumentId: z.string().min(1),
  timeframes: z.array(TimeframeSchema).min(1).optional(),
  includeDerivatives: z.boolean().optional(),
  derivativeGranularities: z.array(z.string().min(1)).min(1).optional(),
  rangePreset: DownloadRangePresetSchema.optional(),
  startTs: z.number().int().nonnegative().optional(),
  endTs: z.number().int().nonnegative().optional(),
  source: OutputSourceSchema.optional(),
});

export type CreateDownloadJobInput = z.infer<typeof CreateDownloadJobInputSchema>;

export const BarGapWindowSchema = z.object({
  startTs: z.number().int().nonnegative(),
  endTs: z.number().int().nonnegative(),
});
export type BarGapWindow = z.infer<typeof BarGapWindowSchema>;

export const LocalTimeframeCoverageSchema = z.object({
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  isArchived: z.boolean(),
  earliestBarTs: z.number().int().nonnegative().nullable(),
  latestBarTs: z.number().int().nonnegative().nullable(),
  barCount: z.number().int().nonnegative(),
  coveredIntervals: z.array(BarGapWindowSchema),
  gapWindows: z.array(BarGapWindowSchema),
  venueEarliestBarTs: z.number().int().nonnegative().optional(),
});
export type LocalTimeframeCoverage = z.infer<typeof LocalTimeframeCoverageSchema>;

export const TimeframeCoverageSummarySchema = z.object({
  timeframe: TimeframeSchema,
  earliestBarTs: z.number().int().nonnegative(),
  latestBarTs: z.number().int().nonnegative(),
  barCount: z.number().int().nonnegative(),
  gapWindows: z.array(BarGapWindowSchema),
  missingTailBars: z.number().int().nonnegative().optional(),
});
export type TimeframeCoverageSummary = z.infer<typeof TimeframeCoverageSummarySchema>;

export const DERIVATIVE_COVERAGE_AVAILABILITY = [
  "AVAILABLE",
  "MISSING",
  "VENUE_UNAVAILABLE",
  "NOT_APPLICABLE",
] as const;
export const DerivativeCoverageAvailabilitySchema = z.enum(DERIVATIVE_COVERAGE_AVAILABILITY);
export type DerivativeCoverageAvailability = z.infer<typeof DerivativeCoverageAvailabilitySchema>;

export const VenueDerivativeKindCapabilitySchema = z.object({
  kind: DerivativeKindSchema,
  downloadable: z.boolean(),
  tier: DerivativeCapabilityTierSchema,
  granularities: z.array(DerivativeGranularityRuleSchema),
  earliestHistoryTs: z.number().int().nonnegative().optional(),
  maxLookbackDays: z.number().int().positive().optional(),
  summaryNote: z.string().min(1),
});
export type VenueDerivativeKindCapability = z.infer<typeof VenueDerivativeKindCapabilitySchema>;

export const VenueDataCapabilitySchema = z.object({
  venue: z.string().min(1),
  displayName: z.string().min(1),
  status: VenueStatusSchema,
  supportedContractTypes: z.array(ContractTypeSchema).min(1),
  bars: VenueBarCapabilitySchema,
  derivatives: z.array(VenueDerivativeKindCapabilitySchema),
  microstructure: z.array(MicrostructureHistoryPolicySchema),
  summaryNote: z.string().min(1),
});
export type VenueDataCapability = z.infer<typeof VenueDataCapabilitySchema>;

export const DerivativeCoverageSummarySchema = z.object({
  kind: DerivativeKindSchema,
  earliestTs: z.number().int().nonnegative().optional(),
  latestTs: z.number().int().nonnegative().optional(),
  recordCount: z.number().int().nonnegative(),
  availability: DerivativeCoverageAvailabilitySchema,
  granularities: z.array(z.string().min(1)).optional(),
  venueTier: DerivativeCapabilityTierSchema.optional(),
  venueEarliestHistoryTs: z.number().int().nonnegative().optional(),
  venueMaxLookbackDays: z.number().int().positive().optional(),
});
export type DerivativeCoverageSummary = z.infer<typeof DerivativeCoverageSummarySchema>;

export const LocalDatasetSummarySchema = z.object({
  instrumentId: z.string().min(1),
  venue: z.string().min(1),
  contractType: ContractTypeSchema,
  timeframes: z.array(TimeframeCoverageSummarySchema),
  hasDerivatives: z.boolean(),
  earliestDerivativeTs: z.number().int().nonnegative().optional(),
  latestDerivativeTs: z.number().int().nonnegative().optional(),
  derivativeCoverages: z.array(DerivativeCoverageSummarySchema).optional(),
  bytesOnDisk: z.number().int().nonnegative(),
  hasGaps: z.boolean(),
  hasPendingSync: z.boolean().optional(),
});
export type LocalDatasetSummary = z.infer<typeof LocalDatasetSummarySchema>;

export const SyncLocalDatasetsInputSchema = z.object({
  instrumentId: z.string().min(1).optional(),
  endTs: z.number().int().nonnegative().optional(),
});
export type SyncLocalDatasetsInput = z.infer<typeof SyncLocalDatasetsInputSchema>;

export const IncrementalSyncResultSchema = z.object({
  enqueuedJobs: z.array(DownloadJobSchema),
  skippedUpToDate: z.array(z.string().min(1)),
});
export type IncrementalSyncResult = z.infer<typeof IncrementalSyncResultSchema>;

export const ARCHIVE_PROMOTION_REASONS = [
  "download_job",
  "alert_rule",
  "pinned_collector",
  "legacy_migration",
  "manual_ingest",
] as const;
export const ArchivePromotionReasonSchema = z.enum(ARCHIVE_PROMOTION_REASONS);
export type ArchivePromotionReason = z.infer<typeof ArchivePromotionReasonSchema>;

export const ViewingCacheStatsSchema = z.object({
  instrumentIds: z.array(z.string().min(1)),
  instrumentCount: z.number().int().nonnegative(),
  barCount: z.number().int().nonnegative(),
  derivativeCount: z.number().int().nonnegative(),
  liquidationCount: z.number().int().nonnegative(),
  orderBookSummaryCount: z.number().int().nonnegative(),
  totalRowCount: z.number().int().nonnegative(),
  bytesOnDisk: z.number().int().nonnegative(),
  maxRetentionDays: z.number().int().positive(),
  maxBarsPerInstrument: z.number().int().positive(),
});
export type ViewingCacheStats = z.infer<typeof ViewingCacheStatsSchema>;

export const ClearViewingCacheResultSchema = z.object({
  clearedInstrumentIds: z.array(z.string().min(1)),
  clearedRowCount: z.number().int().nonnegative(),
  remainingStats: ViewingCacheStatsSchema,
});
export type ClearViewingCacheResult = z.infer<typeof ClearViewingCacheResultSchema>;

export const DeleteArchivedDatasetResultSchema = z.object({
  instrumentId: z.string().min(1),
  deletedColdPartitions: z.number().int().nonnegative(),
  deletedColdFiles: z.number().int().nonnegative(),
  deletedHotRows: z.number().int().nonnegative(),
  freedBytesOnDisk: z.number().int().nonnegative(),
  removed: z.boolean(),
});
export type DeleteArchivedDatasetResult = z.infer<typeof DeleteArchivedDatasetResultSchema>;

export const RESEARCH_COVERAGE_WARNING_SEVERITIES = ["warning", "error"] as const;
export const ResearchCoverageWarningSeveritySchema = z.enum(RESEARCH_COVERAGE_WARNING_SEVERITIES);
export type ResearchCoverageWarningSeverity = z.infer<typeof ResearchCoverageWarningSeveritySchema>;

export const ResearchCoverageDataKindSchema = z.enum([
  "bars",
  ...DERIVATIVE_KINDS,
  "liquidations",
  "orderbook_summary",
]);
export type ResearchCoverageDataKind = z.infer<typeof ResearchCoverageDataKindSchema>;

export const RESEARCH_COVERAGE_WARNING_CODES = [
  "UNARCHIVED_INSTRUMENT",
  "NO_LOCAL_BARS",
  "PARTIAL_BAR_COVERAGE",
  "VENUE_BAR_HISTORY_BOUND",
  "MISSING_LOCAL_DERIVATIVE",
  "PARTIAL_DERIVATIVE_COVERAGE",
  "VENUE_DERIVATIVE_HISTORY_BOUND",
  "VENUE_DERIVATIVE_LOOKBACK_BOUND",
  "VENUE_DERIVATIVE_UNAVAILABLE",
  "REALTIME_ONLY_MICROSTRUCTURE",
] as const;
export const ResearchCoverageWarningCodeSchema = z.enum(RESEARCH_COVERAGE_WARNING_CODES);
export type ResearchCoverageWarningCode = z.infer<typeof ResearchCoverageWarningCodeSchema>;

export const ResearchCoverageWarningSchema = z.object({
  code: ResearchCoverageWarningCodeSchema,
  severity: ResearchCoverageWarningSeveritySchema,
  instrumentId: z.string().min(1),
  venue: z.string().min(1),
  dataKind: ResearchCoverageDataKindSchema,
  pluginIds: z.array(z.string().min(1)).min(1),
  requestedStartTs: z.number().int().nonnegative(),
  requestedEndTs: z.number().int().nonnegative(),
  localEarliestTs: z.number().int().nonnegative().optional(),
  localLatestTs: z.number().int().nonnegative().optional(),
  venueEarliestTs: z.number().int().nonnegative().optional(),
  venueMaxLookbackDays: z.number().int().positive().optional(),
  message: z.string().min(1),
});
export type ResearchCoverageWarning = z.infer<typeof ResearchCoverageWarningSchema>;

export const HistoricalRangeQueryOptionsSchema = z
  .object({
    instrumentId: z.string().min(1),
    timeframe: TimeframeSchema,
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative(),
    cutoffTs: z.number().int().nonnegative(),
    includeExecutionBars1m: z.boolean().optional(),
    includeDerivatives: z.boolean().optional(),
    derivativeKinds: z.array(DerivativeKindSchema).min(1).optional(),
    includeOrderBookSummaries: z.boolean().optional(),
    localOnly: z.boolean().optional(),
  })
  .refine((value) => value.endTs >= value.startTs, {
    message: "endTs must be >= startTs",
    path: ["endTs"],
  });
export type HistoricalRangeQueryOptions = z.infer<typeof HistoricalRangeQueryOptionsSchema>;

export interface HistoricalRangeDataset {
  readonly instrument: Instrument;
  readonly timeframe: Timeframe;
  readonly startTs: number;
  readonly endTs: number;
  readonly cutoffTs: number;
  readonly bars: readonly BarRecord[];
  readonly executionBars1m: readonly BarRecord[];
  readonly fundingRates: readonly DerivativeRecord[];
  readonly markPrices: readonly DerivativeRecord[];
  readonly indexPrices: readonly DerivativeRecord[];
  readonly orderBookSummaries: readonly OrderBookSummaryRecord[];
}
