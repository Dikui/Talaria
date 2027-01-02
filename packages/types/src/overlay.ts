import { z } from "zod";
import { DecimalStrSchema, TimeframeSchema } from "./market.js";
import {
  ANALYSIS_MODES,
  AnalysisModeSchema,
  LEGACY_OUTPUT_SOURCE_MAP,
  migrateLegacyOutputSource,
  OUTPUT_SOURCES,
  OutputSourceSchema,
  type AnalysisMode,
  type OutputSource,
} from "./output-source.js";

export {
  ANALYSIS_MODES,
  AnalysisModeSchema,
  LEGACY_OUTPUT_SOURCE_MAP,
  migrateLegacyOutputSource,
  OUTPUT_SOURCES,
  OutputSourceSchema,
  type AnalysisMode,
  type OutputSource,
};

export const CHART_OVERLAY_KINDS = [
  "key_level",
  "zone",
  "trendline",
  "channel",
  "confluence_band",
  "annotation",
  "drawing",
] as const;

export const ChartOverlayKindSchema = z.enum(CHART_OVERLAY_KINDS);
export type ChartOverlayKind = z.infer<typeof ChartOverlayKindSchema>;

export const OverlayLineageSchema = z.object({
  parentOverlayId: z.string().min(1),
  rootOverlayId: z.string().min(1),
  previousSource: OutputSourceSchema,
  editedBy: z.string().min(1),
  editedTs: z.number().int().nonnegative(),
});

export type OverlayLineage = z.infer<typeof OverlayLineageSchema>;

export const TimePriceAnchorSchema = z.object({
  ts: z.number().int().nonnegative(),
  price: DecimalStrSchema,
});

export type TimePriceAnchor = z.infer<typeof TimePriceAnchorSchema>;

export const DEFAULT_OVERLAY_EXTEND_RIGHT = false as const;

export const DrawingOverlayStyleSchema = z.object({
  lineColor: z.string().min(1).optional(),
  lineWidth: z.number().positive().optional(),
  lineStyle: z.enum(["solid", "dashed", "dotted"]).optional(),
  fillColor: z.string().min(1).optional(),
  fillOpacity: z.number().min(0).max(1).optional(),
  arrowLeft: z.boolean().optional(),
  arrowRight: z.boolean().optional(),
  extendLeft: z.boolean().optional(),
  extendRight: z.boolean().optional(),
});

export type DrawingOverlayStyle = z.infer<typeof DrawingOverlayStyleSchema>;

export const DrawingOverlayTextSchema = z.object({
  value: z.string(),
  color: z.string().min(1).optional(),
  size: z.enum(["tiny", "small", "normal", "large", "huge", "auto"]).optional(),
  hAlign: z.enum(["left", "center", "right"]).optional(),
  vAlign: z.enum(["top", "center", "bottom"]).optional(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  place: z.enum(["start", "middle", "end"]).optional(),
  side: z.enum(["above", "below"]).optional(),
});

export type DrawingOverlayText = z.infer<typeof DrawingOverlayTextSchema>;

export const ChartOverlayGeometrySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("key_level"),
    price: DecimalStrSchema,
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative().optional(),
    color: z.string().trim().min(1).optional(),
  }),
  z.object({
    kind: z.literal("zone"),
    upperPrice: DecimalStrSchema,
    lowerPrice: DecimalStrSchema,
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative().optional(),
    color: z.string().trim().min(1).optional(),
  }),
  z.object({
    kind: z.literal("trendline"),
    start: TimePriceAnchorSchema,
    end: TimePriceAnchorSchema,
    extendRight: z.boolean().optional(),
    priceScaleMode: z.enum(["linear", "log"]).optional(),
    color: z.string().trim().min(1).optional(),
  }),
  z.object({
    kind: z.literal("channel"),
    upperStart: TimePriceAnchorSchema,
    upperEnd: TimePriceAnchorSchema,
    lowerStart: TimePriceAnchorSchema,
    lowerEnd: TimePriceAnchorSchema,
    extendRight: z.boolean().optional(),
    priceScaleMode: z.enum(["linear", "log"]).optional(),
    color: z.string().trim().min(1).optional(),
  }),
  z.object({
    kind: z.literal("confluence_band"),
    upperPrice: DecimalStrSchema,
    lowerPrice: DecimalStrSchema,
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative().optional(),
    constituentIds: z.array(z.string().min(1)).optional(),
    color: z.string().trim().min(1).optional(),
  }),
  z.object({
    kind: z.literal("annotation"),
    anchor: TimePriceAnchorSchema,
    text: z.string().min(1),
    color: z.string().trim().min(1).optional(),
  }),
  z.object({
    kind: z.literal("drawing"),
    drawingType: z.string().min(1),
    anchors: z.array(TimePriceAnchorSchema).min(1),
    text: DrawingOverlayTextSchema.optional(),
    style: DrawingOverlayStyleSchema.optional(),
    props: z.record(z.string(), z.unknown()).optional(),
  }),
]);

export type ChartOverlayGeometry = z.infer<typeof ChartOverlayGeometrySchema>;

export const OverlayStatusSchema = z.enum(["active", "dormant", "invalid"]);
export const OVERLAY_TONES = [
  "support",
  "resistance",
  "invalidation",
  "target",
  "neutral",
] as const;
export const OverlayToneSchema = z.enum(OVERLAY_TONES);
export type OverlayTone = z.infer<typeof OverlayToneSchema>;
export const OverlayPurposeKindSchema = z.enum(["structure", "trade", "observation"]);
export const InvalidationRuleSchema = z.object({
  kind: z.enum(["close_below", "close_above"]),
  price: DecimalStrSchema,
  timeframe: TimeframeSchema.optional(),
});
export type InvalidationRule = z.infer<typeof InvalidationRuleSchema>;
export const ThesisConditionSchema = z.object({
  invalidation: InvalidationRuleSchema.optional(),
  validUntilTs: z.number().int().nonnegative().optional(),
});
const thesisFields = {
  ...ThesisConditionSchema.shape,
  evaluationTimeframe: TimeframeSchema.optional(),
  breachBarTs: z.number().int().nonnegative().optional(),
  breaches: z.array(z.object({ barTs: z.number(), closeTs: z.number(), availableTs: z.number() })).optional(),
  dormantAtTs: z.number().int().nonnegative().optional(),
  dormantReason: z.enum(["expired", "close_below", "close_above"]).optional(),
};
export const OverlayLifecycleSchema = z.object({
  ...thesisFields,
  level: TimeframeSchema.optional(),
  role: z.string().trim().min(1).optional(),
  tone: OverlayToneSchema.optional(),
  color: z.string().trim().min(1).optional(),
  status: OverlayStatusSchema,
  reason: z.string().trim().min(1),
  // The current uses only. Retired uses remain in the previous revision.
  purposes: z.array(z.object({
    kind: OverlayPurposeKindSchema,
    description: z.string().trim().min(1),
    invalidWhen: z.string().trim().min(1).optional(),
  })),
}).refine(value => (value.status === "invalid") === (value.purposes.length === 0), {
  message: "Only invalid overlays have no remaining purposes",
});
export type OverlayLifecycle = z.infer<typeof OverlayLifecycleSchema>;
export type OverlayStatus = z.infer<typeof OverlayStatusSchema>;

const OverlayRevisionSchema = z.object({
  timeframe: TimeframeSchema.optional(),
  title: z.string(),
  geometry: ChartOverlayGeometrySchema,
  lifecycle: OverlayLifecycleSchema.optional(),
  active: z.boolean(),
  updatedTs: z.number().int().nonnegative(),
  snapshotId: z.string().optional(),
});

export const ChartOverlaySchema = z.object({
  overlayId: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema.optional(),
  kind: ChartOverlayKindSchema,
  source: OutputSourceSchema,
  title: z.string().min(1),
  geometry: ChartOverlayGeometrySchema,
  lineage: z.array(OverlayLineageSchema),
  lifecycle: OverlayLifecycleSchema.optional(),
  history: z.array(OverlayRevisionSchema).optional(),
  pluginId: z.string().min(1).optional(),
  instanceId: z.string().min(1).optional(),
  snapshotId: z.string().min(1).optional(),
  createdTs: z.number().int().nonnegative(),
  updatedTs: z.number().int().nonnegative(),
  active: z.boolean(),
});

export type ChartOverlay = z.infer<typeof ChartOverlaySchema>;

export function overlayStatus(overlay: ChartOverlay): OverlayStatus {
  return overlay.active ? overlay.lifecycle?.status ?? "active" : "invalid";
}

export const MarketBriefingSchema = z.object({
  ...thesisFields,
  status: OverlayStatusSchema.optional(),
  inheritedOverlay: z.object({ id: z.string(), updatedTs: z.number() }).optional(),
  briefingId: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema.optional(),
  source: OutputSourceSchema,
  title: z.string().trim().min(1),
  summary: z.string().trim().min(1),
  keyFindings: z.array(z.string().trim().min(1)),
  rationale: z.string().trim().min(1).optional(),
  evidenceRefs: z.array(z.string().trim().min(1)).default([]),
  snapshotId: z.string().min(1),
  wakeupId: z.string().min(1).optional(),
  analysisMode: AnalysisModeSchema.optional(),
  cutoffTs: z.number().int().nonnegative().optional(),
  conclusionId: z.string().min(1).optional(),
  createdBy: z.string().min(1).optional(),
  createdTs: z.number().int().nonnegative(),
  updatedTs: z.number().int().nonnegative(),
  contentUpdatedTs: z.number().int().nonnegative().optional(),
  deactivatedTs: z.number().int().nonnegative().optional(),
  active: z.boolean(),
});

export type MarketBriefing = z.infer<typeof MarketBriefingSchema>;

/** Erase only automatic dormancy beyond the historical close. Manual status is preserved. */
export function thesisAt<T extends ChartOverlay | MarketBriefing>(item: T, cutoffTs: number): T {
  const state = "overlayId" in item ? item.lifecycle : item as MarketBriefing;
  if (state?.dormantAtTs === undefined) return item;
  const { dormantAtTs, dormantReason, breaches, breachBarTs, ...rest } = state;
  if (!breaches && dormantAtTs <= cutoffTs) return item;
  // A later backfill can move the first crossing left. Keep the earlier observation
  // until that backfill itself is available. Never return future evidence to callers.
  const visible = breaches?.filter(b => b.availableTs <= cutoffTs && b.closeTs <= cutoffTs);
  const first = visible?.[0];
  const expiry = rest.validUntilTs ?? Infinity;
  const projection = first && first.closeTs <= expiry
    ? { status: "dormant", dormantReason: rest.invalidation?.kind, dormantAtTs: first.closeTs,
        breachBarTs: first.barTs, breaches: visible }
    : expiry <= cutoffTs && Number.isFinite(expiry)
      ? { status: "dormant", dormantReason: "expired", dormantAtTs: expiry }
      : { status: "active" };
  return ("overlayId" in item
    ? { ...item, lifecycle: { ...rest, ...projection } }
    : { ...rest, ...projection }) as T;
}

export const PluginConfigSchema = z.object({
  pluginId: z.string().min(1),
  instanceId: z.string().min(1).optional(),
  enabled: z.boolean(),
  params: z.record(z.string(), z.unknown()),
  updatedTs: z.number().int().nonnegative(),
});

export type PluginConfig = z.infer<typeof PluginConfigSchema>;

export const PLUGIN_KINDS = ["indicator", "structure", "signal"] as const;
export const PluginKindSchema = z.enum(PLUGIN_KINDS);
export type PluginKind = z.infer<typeof PluginKindSchema>;

export const PLUGIN_SIGNAL_DIRECTIONS = ["bullish", "bearish", "neutral"] as const;
export const PluginSignalDirectionSchema = z.enum(PLUGIN_SIGNAL_DIRECTIONS);
export type PluginSignalDirection = z.infer<typeof PluginSignalDirectionSchema>;

export const PluginSignalSpecSchema = z.object({
  label: z.string().trim().min(1),
  direction: PluginSignalDirectionSchema,
  description: z.string().trim().min(1).optional(),
});

export type PluginSignalSpec = z.infer<typeof PluginSignalSpecSchema>;

export const PluginSeriesRenderMetaSchema = z.object({
  label: z.string().min(1),
  pane: z.enum(["price", "subpane"]),
  style: z.enum(["line", "histogram"]).optional(),
  subpaneGroup: z.string().min(1).optional(),
});

export const PluginManifestSchema = z.object({
  id: z.string().min(1),
  version: z.string().min(1),
  kind: PluginKindSchema,
  displayName: z.string().min(1),
  description: z.string().optional(),
  classic: z.boolean().optional(),
  paramsSchema: z.record(z.string(), z.unknown()),
  seriesSchema: z.record(z.string(), PluginSeriesRenderMetaSchema).optional(),
  signalsSchema: z.record(z.string().min(1), PluginSignalSpecSchema).optional(),
});

export type PluginManifestDescriptor = z.infer<typeof PluginManifestSchema>;

export const PLUGIN_ORIGINS = ["BUILTIN", "HUMAN", "AI"] as const;
export const PluginOriginSchema = z.enum(PLUGIN_ORIGINS);
export type PluginOrigin = z.infer<typeof PluginOriginSchema>;

export const PLUGIN_VALIDATION_GATES = [
  "schema_and_purity",
  "sample_run",
  "pit_lookahead",
] as const;
export const PluginValidationGateSchema = z.enum(PLUGIN_VALIDATION_GATES);
export type PluginValidationGate = z.infer<typeof PluginValidationGateSchema>;

export const PluginValidationDiagnosticSchema = z.object({
  gate: PluginValidationGateSchema,
  code: z.string().min(1),
  message: z.string().min(1),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
});

export type PluginValidationDiagnostic = z.infer<typeof PluginValidationDiagnosticSchema>;

export const PluginValidationReportSchema = z.object({
  valid: z.boolean(),
  pluginId: z.string().min(1).optional(),
  manifest: PluginManifestSchema.optional(),
  diagnostics: z.array(PluginValidationDiagnosticSchema),
  gates: z.object({
    schemaAndPurity: z.enum(["pass", "fail"]),
    sampleRun: z.enum(["pass", "fail", "skipped"]),
    pitLookahead: z.enum(["pass", "fail", "skipped"]),
  }),
});

export type PluginValidationReport = z.infer<typeof PluginValidationReportSchema>;

export const PluginDescriptorSchema = z.object({
  manifest: PluginManifestSchema,
  config: PluginConfigSchema.nullable(),
  origin: PluginOriginSchema.optional(),
  removable: z.boolean().optional(),
  classic: z.boolean().optional(),
});

export type PluginDescriptor = z.infer<typeof PluginDescriptorSchema>;
