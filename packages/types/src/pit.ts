import { z } from "zod";
import type { DecimalStr } from "./decimal.js";
import type { CoreIndicatorPoint, PluginSeriesRenderMeta } from "./events.js";
import {
  BarRecordSchema,
  DecimalStrSchema,
  TimeframeSchema,
  type BarRecord,
  type DerivativeRecord,
  type Instrument,
  type Timeframe,
} from "./market.js";
import { OutputSourceSchema, type OutputSource } from "./output-source.js";
import type { ChartOverlay, MarketBriefing, PluginSignalDirection } from "./overlay.js";

export const PitQueryOptionsSchema = z.object({
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  cutoffTs: z.number().int().nonnegative(),
  limitBars: z.number().int().positive(),
  beforeTs: z.number().int().nonnegative().optional(),
  maxEventTs: z.number().int().nonnegative().optional(),
  includeDerivatives: z.boolean(),
  /** When true, live auto-backfill must not raise the effective read cutoff past `cutoffTs`. */
  strictCutoff: z.boolean().optional(),
  /** When true, read strictly from local archives/viewing cache and never trigger exchange backfill. */
  localOnly: z.boolean().optional(),
  /** When true on a non-strict live query, synchronously await tail catch-up (bounded by timeout) before returning. */
  awaitTailCatchup: z.boolean().optional(),
  /** When true on a non-strict, non-localOnly open-ended live query, append the in-memory live forming bar if strictly contiguous (never persisted; ADR-0003). */
  includeLiveFormingBar: z.boolean().optional(),
});

export type PitQueryOptions = z.infer<typeof PitQueryOptionsSchema>;

export interface PointInTimeView {
  readonly instrument: Instrument;
  readonly timeframe: PitQueryOptions["timeframe"];
  readonly cutoffTs: number;
  readonly bars: readonly BarRecord[];
  readonly derivatives: readonly DerivativeRecord[];
  readonly extraTimeframeBars?: Readonly<Partial<Record<Timeframe, readonly BarRecord[]>>>;
  readonly frozenExtraTimeframes?: readonly Timeframe[];
  readonly pairedSpotInstrumentId?: string;
  readonly pairedSpotBars?: readonly BarRecord[];
}

export const SNAPSHOT_REASONS = [
  "MANUAL_VIEW",
  "ALERT_TRIGGER",
  "AGENT_PROPOSAL",
  "RESEARCH_AUDIT",
] as const;

export const SnapshotReasonSchema = z.enum(SNAPSHOT_REASONS);
export type SnapshotReason = z.infer<typeof SnapshotReasonSchema>;

export const SnapshotPluginContextEntrySchema = z.object({
  pluginId: z.string().min(1),
  instanceId: z.string().min(1).optional(),
  version: z.string().min(1),
  enabled: z.boolean(),
  params: z.record(z.string(), z.unknown()),
  classic: z.boolean().optional(),
  displayName: z.string().min(1).optional(),
  source: OutputSourceSchema.optional(),
});

export type SnapshotPluginContextEntry = z.infer<typeof SnapshotPluginContextEntrySchema>;

export const PluginInstanceDescriptorSchema = z.object({
  pluginId: z.string().min(1),
  instanceId: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  classic: z.boolean().optional(),
  displayName: z.string().min(1).optional(),
  source: OutputSourceSchema.optional(),
});

export type PluginInstanceDescriptor = z.infer<typeof PluginInstanceDescriptorSchema>;

export const InstanceParamsMapSchema = z.record(
  z.string().min(1),
  z.record(z.string(), z.unknown()),
);

export type InstanceParamsMap = z.infer<typeof InstanceParamsMapSchema>;

export const FreezeEvidenceSnapshotOptionsSchema = z.object({
  pluginContext: z.array(SnapshotPluginContextEntrySchema).readonly().optional(),
  pluginInstances: z.array(PluginInstanceDescriptorSchema).readonly().optional(),
  instanceParams: InstanceParamsMapSchema.optional(),
  extraTimeframeBars: z.partialRecord(TimeframeSchema, z.array(BarRecordSchema).readonly()).optional(),
  frozenExtraTimeframes: z.array(TimeframeSchema).readonly().optional(),
  pairedSpotInstrumentId: z.string().min(1).optional(),
  pairedSpotBars: z.array(BarRecordSchema).readonly().optional(),
});

export const EvidenceSnapshotSchema = z.object({
  snapshotId: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  cutoffTs: z.number().int().nonnegative(),
  reason: SnapshotReasonSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  createdTs: z.number().int().nonnegative(),
  barCount: z.number().int().nonnegative(),
  derivativeCount: z.number().int().nonnegative(),
  parquetPath: z.string().min(1).optional(),
  pluginContext: z.array(SnapshotPluginContextEntrySchema).readonly().optional(),
  frozenExtraTimeframes: z.array(TimeframeSchema).readonly().optional(),
  pairedSpotInstrumentId: z.string().min(1).optional(),
  pairedSpotBars: z.array(BarRecordSchema).readonly().optional(),
});

export type EvidenceSnapshot = z.infer<typeof EvidenceSnapshotSchema> & {
  readonly view?: PointInTimeView;
};

export type SnapshotReplayParameterSource = "SNAPSHOT_CONTEXT" | "CURRENT_CONFIG_FALLBACK";

export interface SnapshotReplaySignal {
  readonly pluginId: string;
  readonly instanceId?: string;
  readonly signal: {
    readonly signalName: string;
    readonly tsEvent: number;
    readonly price: DecimalStr;
    readonly direction: PluginSignalDirection;
    readonly metadata?: Readonly<Record<string, string | boolean | DecimalStr>>;
  };
}

export interface SnapshotReplayInstance {
  readonly pluginId: string;
  readonly instanceId: string;
  readonly version: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly classic?: boolean;
  readonly displayName?: string;
  readonly source?: OutputSource;
  readonly series: readonly CoreIndicatorPoint[];
  readonly seriesMeta?: Readonly<Record<string, PluginSeriesRenderMeta>>;
  readonly overlays: readonly ChartOverlay[];
  readonly signals: readonly SnapshotReplaySignal[];
}

export const IndependentMarketQuoteSchema = z.object({
  instrumentId: z.string().min(1),
  price: DecimalStrSchema,
  source: z.string().min(1),
  tsAvailable: z.number().int().nonnegative(),
  tsEvent: z.number().int().nonnegative().optional(),
  timeframe: TimeframeSchema.optional(),
});

export type IndependentMarketQuote = z.infer<typeof IndependentMarketQuoteSchema>;

export const CLIMATE_CODES = [
  "expansion",
  "bullish",
  "bearish",
  "range",
  "squeeze",
  "chop",
  "unknown",
] as const;
export const ClimateCodeSchema = z.enum(CLIMATE_CODES);
export type ClimateCode = z.infer<typeof ClimateCodeSchema>;

export const CLIMATE_VOLATILITY_STATES = ["compressed", "normal", "expanded", "unknown"] as const;
export const ClimateVolatilityStateSchema = z.enum(CLIMATE_VOLATILITY_STATES);
export type ClimateVolatilityState = z.infer<typeof ClimateVolatilityStateSchema>;

export const CLIMATE_FLOW_DRIVERS = ["spot", "perp", "balanced", "unavailable"] as const;
export const ClimateFlowDriverSchema = z.enum(CLIMATE_FLOW_DRIVERS);
export type ClimateFlowDriver = z.infer<typeof ClimateFlowDriverSchema>;

export interface ClimateTimeframeSummary {
  readonly timeframe: Timeframe;
  readonly ema20: DecimalStr | null;
  readonly ema50: DecimalStr | null;
  readonly maSpreadPct: DecimalStr | null;
  readonly bftr: DecimalStr | null;
  readonly volRatio: DecimalStr | null;
  readonly regimeCode: number | null;
  readonly climate: ClimateCode;
  readonly volState: ClimateVolatilityState;
  readonly driver: ClimateFlowDriver;
  readonly asOfTs: number | null;
}

export interface ClimateSummaryProjection {
  readonly instrumentId: string;
  readonly cutoffTs: number;
  readonly pairedSpotInstrumentId?: string;
  readonly rows: readonly ClimateTimeframeSummary[];
}

export type SignalTier = 1 | 2 | 3;

export type AggregatedSignalAlertCategory = "overheat" | "whipsaw" | "compression";

export interface AggregatedSignalItem {
  readonly pluginId: string;
  readonly instanceId?: string;
  readonly signalName: string;
  readonly direction: PluginSignalDirection;
  readonly family: string;
  readonly price: DecimalStr;
  readonly metadata?: Readonly<Record<string, string | boolean | DecimalStr>>;
}

export interface AggregatedSignalCluster {
  readonly id: string;
  readonly tsEvent: number;
  readonly direction: PluginSignalDirection;
  readonly tier: SignalTier;
  readonly signalCount: number;
  readonly familyCount: number;
  readonly families: readonly string[];
  readonly anchorPrice: DecimalStr;
  readonly items: readonly AggregatedSignalItem[];
  readonly alertCategory?: AggregatedSignalAlertCategory;
  readonly hasCoreSignal?: boolean;
}

export type MarketDataCvdMode = "paired" | "single" | "unavailable";

export interface MarketDataSeriesPoint {
  readonly tsEvent: number;
  readonly cvdUsd?: DecimalStr | null;
  readonly spotCvdUsd?: DecimalStr | null;
  readonly perpCvdUsd?: DecimalStr | null;
  readonly basis?: DecimalStr | null;
  readonly basisBps?: DecimalStr | null;
  readonly fundingBps?: DecimalStr | null;
  readonly openInterestUsd?: DecimalStr | null;
  readonly topTraderLsRatio?: DecimalStr | null;
}

export interface MarketDataSeriesProjection {
  readonly pairedSpotInstrumentId?: string;
  readonly cvdMode: MarketDataCvdMode;
  readonly points: readonly MarketDataSeriesPoint[];
}

export interface SnapshotReplayPayload {
  readonly briefings?: readonly MarketBriefing[];
  readonly snapshot: EvidenceSnapshot;
  readonly parameterSource: SnapshotReplayParameterSource;
  readonly bars: readonly BarRecord[];
  readonly derivatives: readonly DerivativeRecord[];
  readonly extraTimeframeBars?: Readonly<Partial<Record<Timeframe, readonly BarRecord[]>>>;
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByPlugin: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly instances?: readonly SnapshotReplayInstance[];
  readonly seriesByInstance?: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByInstance?: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly overlays: readonly ChartOverlay[];
  readonly signals: readonly SnapshotReplaySignal[];
  readonly climateSummary?: ClimateSummaryProjection;
  readonly aggregatedSignals?: readonly AggregatedSignalCluster[];
  readonly marketDataSeries?: MarketDataSeriesProjection;
  readonly pluginWarnings?: readonly string[];
}

export interface ListEvidenceSnapshotsFilter {
  readonly instrumentId?: string;
  readonly timeframe?: Timeframe;
  readonly reason?: SnapshotReason;
  readonly limit?: number;
}
