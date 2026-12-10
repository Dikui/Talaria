import { z } from "zod";
import type { DecimalStr } from "./decimal.js";
import type { CoreIndicatorPoint, PluginSeriesRenderMeta } from "./events.js";
import {
  TimeframeSchema,
  type BarRecord,
  type DerivativeRecord,
  type Instrument,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
  type Timeframe,
} from "./market.js";
import { OutputSourceSchema, type OutputSource } from "./output-source.js";
import type { ChartOverlay, PluginSignalDirection } from "./overlay.js";

export const PitQueryOptionsSchema = z.object({
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  cutoffTs: z.number().int().nonnegative(),
  limitBars: z.number().int().positive(),
  beforeTs: z.number().int().nonnegative().optional(),
  maxEventTs: z.number().int().nonnegative().optional(),
  includeDerivatives: z.boolean(),
  includeLiquidations: z.boolean().optional(),
  includeOrderBookSummaries: z.boolean().optional(),
  /** When true, live auto-backfill must not raise the effective read cutoff past `cutoffTs`. */
  strictCutoff: z.boolean().optional(),
  /** When true, read strictly from local archives/viewing cache and never trigger exchange backfill. */
  localOnly: z.boolean().optional(),
});

export type PitQueryOptions = z.infer<typeof PitQueryOptionsSchema>;

export interface PointInTimeView {
  readonly instrument: Instrument;
  readonly timeframe: PitQueryOptions["timeframe"];
  readonly cutoffTs: number;
  readonly bars: readonly BarRecord[];
  readonly derivatives: readonly DerivativeRecord[];
  readonly liquidations?: readonly LiquidationRecord[];
  readonly orderBookSummaries?: readonly OrderBookSummaryRecord[];
  readonly extraTimeframeBars?: Readonly<Partial<Record<Timeframe, readonly BarRecord[]>>>;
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
  liquidationCount: z.number().int().nonnegative().optional(),
  orderBookSummaryCount: z.number().int().nonnegative().optional(),
  parquetPath: z.string().min(1).optional(),
  pluginContext: z.array(SnapshotPluginContextEntrySchema).readonly().optional(),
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

export interface SnapshotReplayPayload {
  readonly snapshot: EvidenceSnapshot;
  readonly parameterSource: SnapshotReplayParameterSource;
  readonly bars: readonly BarRecord[];
  readonly derivatives: readonly DerivativeRecord[];
  readonly liquidations: readonly LiquidationRecord[];
  readonly orderBookSummaries: readonly OrderBookSummaryRecord[];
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
  readonly pluginWarnings?: readonly string[];
}

export interface ListEvidenceSnapshotsFilter {
  readonly instrumentId?: string;
  readonly timeframe?: Timeframe;
  readonly reason?: SnapshotReason;
  readonly limit?: number;
}
