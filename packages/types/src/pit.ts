import { z } from "zod";
import {
  TimeframeSchema,
  type BarRecord,
  type DerivativeRecord,
  type Instrument,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
  type Timeframe,
} from "./market.js";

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
  version: z.string().min(1),
  enabled: z.boolean(),
  params: z.record(z.string(), z.unknown()),
});

export type SnapshotPluginContextEntry = z.infer<typeof SnapshotPluginContextEntrySchema>;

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
