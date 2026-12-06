import { z } from "zod";
import { DecimalStrSchema, TimeframeSchema } from "./market.js";

export const OUTPUT_SOURCES = ["HUMAN", "DETERMINISTIC", "AGENT", "CO_PILOT"] as const;
export const OutputSourceSchema = z.enum(OUTPUT_SOURCES);
export type OutputSource = z.infer<typeof OutputSourceSchema>;

export const CHART_OVERLAY_KINDS = [
  "key_level",
  "zone",
  "trendline",
  "channel",
  "confluence_band",
  "annotation",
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

export const ChartOverlayGeometrySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("key_level"),
    price: DecimalStrSchema,
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("zone"),
    upperPrice: DecimalStrSchema,
    lowerPrice: DecimalStrSchema,
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("trendline"),
    start: TimePriceAnchorSchema,
    end: TimePriceAnchorSchema,
    extendRight: z.boolean().optional(),
    priceScaleMode: z.enum(["linear", "log"]).optional(),
  }),
  z.object({
    kind: z.literal("channel"),
    upperStart: TimePriceAnchorSchema,
    upperEnd: TimePriceAnchorSchema,
    lowerStart: TimePriceAnchorSchema,
    lowerEnd: TimePriceAnchorSchema,
    extendRight: z.boolean().optional(),
    priceScaleMode: z.enum(["linear", "log"]).optional(),
  }),
  z.object({
    kind: z.literal("confluence_band"),
    upperPrice: DecimalStrSchema,
    lowerPrice: DecimalStrSchema,
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative().optional(),
    constituentIds: z.array(z.string().min(1)).optional(),
  }),
  z.object({
    kind: z.literal("annotation"),
    anchor: TimePriceAnchorSchema,
    text: z.string().min(1),
  }),
]);

export type ChartOverlayGeometry = z.infer<typeof ChartOverlayGeometrySchema>;

export const ChartOverlaySchema = z.object({
  overlayId: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema.optional(),
  kind: ChartOverlayKindSchema,
  source: OutputSourceSchema,
  title: z.string().min(1),
  geometry: ChartOverlayGeometrySchema,
  lineage: z.array(OverlayLineageSchema),
  pluginId: z.string().min(1).optional(),
  snapshotId: z.string().min(1).optional(),
  createdTs: z.number().int().nonnegative(),
  updatedTs: z.number().int().nonnegative(),
  active: z.boolean(),
});

export type ChartOverlay = z.infer<typeof ChartOverlaySchema>;

export const PluginConfigSchema = z.object({
  pluginId: z.string().min(1),
  enabled: z.boolean(),
  params: z.record(z.string(), z.unknown()),
  updatedTs: z.number().int().nonnegative(),
});

export type PluginConfig = z.infer<typeof PluginConfigSchema>;
