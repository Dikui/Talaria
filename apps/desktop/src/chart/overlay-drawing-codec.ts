import {
  overlayCaption,
  levelWidth,
  OVERLAY_TONE_COLORS,
  resolveOverlayBaseColor,
  statusColor,
  withColorAlpha,
} from "./overlay-lifecycle.js";
import type {
  DrawingStyle,
  DrawingText,
  DrawingTypeKey,
  SerializedDrawing,
} from "@talaria/vela";
import {
  addDec,
  cmpDec,
  maxDec,
  minDec,
  normalizeDecimalStr,
  overlayStatus,
  roundToTick,
  subDec,
  type ChartOverlay,
  type ChartOverlayGeometry,
  type ChartOverlayKind,
  type DecimalStr,
  type DrawingOverlayStyle,
  type DrawingOverlayText,
  type OutputSource,
} from "@talaria/types";

export const SEMANTIC_DRAWING_TOOLS = [
  "hline",
  "trendline",
  "box",
  "parallelchannel",
  "text",
] as const;

export type SemanticDrawingTool = (typeof SEMANTIC_DRAWING_TOOLS)[number];

export const EXTENDED_DRAWING_TOOLS = [
  // Levels & Lines
  "hray",
  "vline",
  "crossline",
  "ray",
  "extendedline",
  "arrow",
  "trendangle",
  "infoline",
  // Channels & Pitchforks
  "disjointchannel",
  "flattopbottom",
  "pitchfork",
  // Fibonacci
  "fibretracement",
  "fibextensiontrend",
  "fibextension",
  "fibchannel",
  "fibtimezones",
  "fibfan",
  // Shapes & Paths
  "triangle",
  "ellipse",
  "circle",
  "arc",
  "polyline",
  "path",
  "freehand",
  // Forecast & Patterns
  "position",
  "datepricerange",
  "headshoulders",
  "xabcd",
  "abcd",
  "elliottimpulse",
  "elliottcorrection",
  // Annotations
  "callout",
  "pricelabel",
  "pricenote",
] as const;

export type ExtendedDrawingTool = (typeof EXTENDED_DRAWING_TOOLS)[number];

export const PERSISTENT_DRAWING_TOOLS = [
  ...SEMANTIC_DRAWING_TOOLS,
  ...EXTENDED_DRAWING_TOOLS,
] as const;

export type PersistentDrawingTool = (typeof PERSISTENT_DRAWING_TOOLS)[number];

const SEMANTIC_DRAWING_TOOL_SET = new Set<string>(SEMANTIC_DRAWING_TOOLS);
const EXTENDED_DRAWING_TOOL_SET = new Set<string>(EXTENDED_DRAWING_TOOLS);
const PERSISTENT_DRAWING_TOOL_SET = new Set<string>(PERSISTENT_DRAWING_TOOLS);

export function isSemanticDrawingTool(tool: string): tool is SemanticDrawingTool {
  return SEMANTIC_DRAWING_TOOL_SET.has(tool);
}

export function isExtendedDrawingTool(tool: string): tool is ExtendedDrawingTool {
  return EXTENDED_DRAWING_TOOL_SET.has(tool);
}

export interface PriceQuantizationSpec {
  readonly priceTick?: DecimalStr | string;
  readonly priceScale?: number;
  readonly fallbackEndTs?: number;
  readonly priceScaleMode?: "linear" | "log";
}

export interface OverlayToDrawingOptions {
  readonly drawingId?: string;
  readonly fallbackEndTs?: number;
  readonly zIndex?: number;
  readonly includeLabelText?: boolean;
  readonly suppressInlineKeyLevelLabel?: boolean;
}

const DEFAULT_PRICE_SCALE = 8;

const SOURCE_STYLE_MAP: Readonly<Record<OutputSource, Pick<DrawingStyle, "lineWidth" | "lineStyle" | "fillOpacity">>> = {
  HUMAN: {
    lineWidth: 2,
    lineStyle: "solid",
    fillOpacity: 0.12,
  },
  SCRIPT: {
    lineWidth: 1.5,
    lineStyle: "dashed",
    fillOpacity: 0.10,
  },
  AI: {
    lineWidth: 1.5,
    lineStyle: "dashed",
    fillOpacity: 0.10,
  },
};

type SemanticOverlayKind = Exclude<ChartOverlayKind, "confluence_band" | "drawing">;

const KIND_TO_VELA_TYPE: Readonly<Record<SemanticOverlayKind, SemanticDrawingTool>> = {
  key_level: "hline",
  trendline: "trendline",
  zone: "box",
  channel: "parallelchannel",
  annotation: "text",
};

const VELA_TYPE_TO_KIND: Readonly<
  Record<PersistentDrawingTool, Exclude<ChartOverlayKind, "confluence_band">>
> = {
  hline: "key_level",
  trendline: "trendline",
  box: "zone",
  parallelchannel: "channel",
  text: "annotation",
  hray: "drawing",
  vline: "drawing",
  crossline: "drawing",
  ray: "drawing",
  extendedline: "drawing",
  arrow: "drawing",
  trendangle: "drawing",
  infoline: "drawing",
  disjointchannel: "drawing",
  flattopbottom: "drawing",
  pitchfork: "drawing",
  fibretracement: "drawing",
  fibextensiontrend: "drawing",
  fibextension: "drawing",
  fibchannel: "drawing",
  fibtimezones: "drawing",
  fibfan: "drawing",
  triangle: "drawing",
  ellipse: "drawing",
  circle: "drawing",
  arc: "drawing",
  polyline: "drawing",
  path: "drawing",
  freehand: "drawing",
  position: "drawing",
  datepricerange: "drawing",
  headshoulders: "drawing",
  xabcd: "drawing",
  abcd: "drawing",
  elliottimpulse: "drawing",
  elliottcorrection: "drawing",
  callout: "drawing",
  pricelabel: "drawing",
  pricenote: "drawing",
};

/**
 * Resolves the positive tick size `DecimalStr` from instrument `priceTick` or `priceScale`.
 */
export function resolvePriceTick(spec?: PriceQuantizationSpec): DecimalStr {
  if (spec?.priceTick !== undefined) {
    try {
      const candidate = normalizeDecimalStr(spec.priceTick);
      if (cmpDec(candidate, "0" as DecimalStr) > 0) {
        return candidate;
      }
    } catch {
      // Fall back to priceScale if priceTick is invalid
    }
  }
  const scale =
    typeof spec?.priceScale === "number" &&
    Number.isInteger(spec.priceScale) &&
    spec.priceScale >= 0 &&
    spec.priceScale <= 18
      ? spec.priceScale
      : DEFAULT_PRICE_SCALE;
  if (scale === 0) {
    return "1" as DecimalStr;
  }
  return `0.${"0".repeat(scale - 1)}1` as DecimalStr;
}

/**
 * Quantizes a canvas price number to the instrument's tick size as a canonical `DecimalStr`.
 */
export function quantizePriceToDecimalStr(
  price: number,
  spec?: PriceQuantizationSpec,
): DecimalStr {
  if (!Number.isFinite(price)) {
    throw new RangeError(`Cannot quantize non-finite price: ${String(price)}`);
  }
  const tick = resolvePriceTick(spec);
  const fixed = Math.abs(price) < 1e18 ? price.toFixed(12) : String(price);
  const rawStr = normalizeDecimalStr(fixed === "-0.000000000000" ? "0" : fixed);
  return roundToTick(rawStr, tick, "nearest");
}

/**
 * Normalizes a canvas timestamp into a non-negative integer millisecond epoch.
 */
export function normalizeDrawingTimestamp(time: number): number {
  if (!Number.isFinite(time)) {
    throw new RangeError(`Cannot normalize non-finite timestamp: ${String(time)}`);
  }
  return Math.max(0, Math.round(time));
}

export function isBosFollowThrough(overlay: ChartOverlay): boolean {
  return overlay.source === "SCRIPT" &&
    overlay.pluginId === "structure.bos-choch" &&
    overlay.kind === "annotation" &&
    /:follow:[123]$/.test(overlay.overlayId);
}

/**
 * Returns true if the overlay should be rendered as an interactive Vela drawing
 * rather than a read-only core indicator primitive.
 */
export function isEditableDrawingOverlay(overlay: ChartOverlay): boolean {
  if (!overlay.active) {
    return false;
  }
  if ((overlay.source === "SCRIPT" || (overlay.source === "AI" && overlay.lifecycle?.dormantAtTs !== undefined && overlay.kind !== "drawing")) && overlayStatus(overlay) === "dormant") {
    return false;
  }
  if (overlay.kind === "confluence_band" || isBosFollowThrough(overlay)) {
    return false;
  }
  return (
    overlay.kind === "key_level" ||
    overlay.kind === "trendline" ||
    overlay.kind === "zone" ||
    overlay.kind === "channel" ||
    overlay.kind === "annotation" ||
    overlay.kind === "drawing"
  );
}

export function overlayKindToVelaType(
  kind: ChartOverlayKind,
): SemanticDrawingTool | null {
  if (kind === "confluence_band" || kind === "drawing") {
    return null;
  }
  return KIND_TO_VELA_TYPE[kind] ?? null;
}

export function velaTypeToOverlayKind(
  type: DrawingTypeKey | string,
): Exclude<ChartOverlayKind, "confluence_band"> | null {
  return (VELA_TYPE_TO_KIND as Record<string, Exclude<ChartOverlayKind, "confluence_band">>)[type] ?? null;
}

export function getOverlayDrawingStyle(
  source: OutputSource,
  baseColor: string = OVERLAY_TONE_COLORS.neutral,
): DrawingStyle {
  const sourceStyle = SOURCE_STYLE_MAP[source];
  const fillOpacity = sourceStyle.fillOpacity ?? (source === "HUMAN" ? 0.12 : 0.10);
  return {
    lineColor: baseColor,
    lineWidth: sourceStyle.lineWidth,
    lineStyle: sourceStyle.lineStyle,
    fillColor: withColorAlpha(baseColor, fillOpacity),
    fillOpacity,
  };
}

export function resolveOverlayDrawingStyle(overlay: ChartOverlay): DrawingStyle {
  return getOverlayDrawingStyle(overlay.source, resolveOverlayBaseColor(overlay));
}

/**
 * Converts a persistent/projected `ChartOverlay` into a Vela `SerializedDrawing`.
 * Returns `null` for read-only overlays such as `confluence_band`.
 */
export function overlayToSerializedDrawing(
  overlay: ChartOverlay,
  opts?: OverlayToDrawingOptions,
): SerializedDrawing | null {
  if (!isEditableDrawingOverlay(overlay)) {
    return null;
  }

  const baseStyle = resolveOverlayDrawingStyle(overlay);
  const width = levelWidth(overlay);
  if (width) baseStyle.lineWidth = width;
  if (baseStyle.lineColor) baseStyle.lineColor = statusColor(overlay, baseStyle.lineColor);
  const id = opts?.drawingId ?? overlay.overlayId;
  const zIndex = opts?.zIndex ?? 0;
  const g = overlay.geometry;

  switch (g.kind) {
    case "key_level": {
      const price = Number(g.price);
      if (!Number.isFinite(price)) return null;
      const isAutoFib = overlay.pluginId === "structure.auto-fibonacci";
      const isFibExt = isAutoFib && overlay.overlayId.includes(":ext:");
      const isFibKey =
        isAutoFib &&
        (overlay.overlayId.includes(":ret:0.618:") ||
          overlay.overlayId.includes(":ret:0.5:"));
      return {
        id,
        type: isAutoFib ? "hray" : "hline",
        paneId: "price",
        anchors: [{ time: normalizeDrawingTimestamp(g.startTs), price }],
        style: {
          ...baseStyle,
          ...(isFibExt ? { lineStyle: "dotted" as const } : {}),
          ...(isFibKey ? { lineWidth: 2 } : {}),
        },
        ...(opts?.includeLabelText ||
        (!opts?.suppressInlineKeyLevelLabel && overlay.source !== "HUMAN")
          ? {
              text: {
                value: overlayCaption(overlay),
                color: baseStyle.lineColor,
                size: "tiny",
                hAlign: "right",
                vAlign: "bottom",
              },
            }
          : {}),
        locked: false,
        visible: true,
        zIndex,
        createdAt: overlay.createdTs,
      };
    }
    case "trendline": {
      const y1 = Number(g.start.price);
      const y2 = Number(g.end.price);
      if (!Number.isFinite(y1) || !Number.isFinite(y2)) return null;
      const isAutoTrendline = overlay.pluginId === "structure.auto-trendlines";
      const isChannelRail =
        isAutoTrendline && overlay.overlayId.includes(":channel_");
      return {
        id,
        type: "trendline",
        paneId: "price",
        anchors: [
          { time: normalizeDrawingTimestamp(g.start.ts), price: y1 },
          { time: normalizeDrawingTimestamp(g.end.ts), price: y2 },
        ],
        style: {
          ...baseStyle,
          ...(isChannelRail ? { lineStyle: "dotted" as const, lineWidth: 1.5 } : {}),
          ...(g.extendRight ? { extendRight: true } : {}),
        },
        ...(g.priceScaleMode !== undefined
          ? { props: { priceScaleMode: g.priceScaleMode } }
          : {}),
        ...(opts?.includeLabelText || overlay.lifecycle?.level || isAutoTrendline
          ? {
              text: {
                value: overlayCaption(overlay),
                color: baseStyle.lineColor,
                size: "tiny",
                hAlign: "center",
                vAlign: "top",
              },
            }
          : {}),
        locked: false,
        visible: true,
        zIndex,
        createdAt: overlay.createdTs,
      };
    }
    case "zone": {
      const upper = Number(g.upperPrice);
      const lower = Number(g.lowerPrice);
      if (!Number.isFinite(upper) || !Number.isFinite(lower)) return null;
      const startTs = normalizeDrawingTimestamp(g.startTs);
      const rawEnd = g.endTs ?? opts?.fallbackEndTs ?? startTs;
      const endTs = Math.max(startTs, normalizeDrawingTimestamp(rawEnd));
      const isAutoFibGp = overlay.pluginId === "structure.auto-fibonacci";
      return {
        id,
        type: "box",
        paneId: "price",
        anchors: [
          { time: startTs, price: upper },
          { time: endTs, price: lower },
        ],
        style: {
          ...baseStyle,
          ...(isAutoFibGp ? { lineStyle: "dashed" as const, fillOpacity: 0.22 } : {}),
        },
        ...(overlay.pluginId === "structure.trading-range"
          ? { props: { midline: true, midStyle: "dashed" } }
          : {}),
        ...(opts?.includeLabelText || overlay.source !== "HUMAN"
          ? {
              text: {
                value: overlayCaption(overlay),
                color: baseStyle.lineColor,
                size: "tiny",
                hAlign: "right",
                vAlign: "center",
                outsideRight: true,
              },
            }
          : {}),
        locked: false,
        visible: true,
        zIndex,
        createdAt: overlay.createdTs,
      };
    }
    case "channel": {
      const ls = Number(g.lowerStart.price);
      const le = Number(g.lowerEnd.price);
      const us = Number(g.upperStart.price);
      const ue = Number(g.upperEnd.price);
      if (
        !Number.isFinite(ls) ||
        !Number.isFinite(le) ||
        !Number.isFinite(us) ||
        !Number.isFinite(ue)
      ) {
        return null;
      }
      const t1 = normalizeDrawingTimestamp(g.lowerStart.ts);
      const t2 = normalizeDrawingTimestamp(g.lowerEnd.ts);
      const midTime = Math.round((t1 + t2) / 2);
      const midUpperPrice = (us + ue) / 2;
      return {
        id,
        type: "parallelchannel",
        paneId: "price",
        anchors: [
          { time: t1, price: ls },
          { time: t2, price: le },
          { time: midTime, price: midUpperPrice },
        ],
        style: {
          ...baseStyle,
          ...(g.extendRight ? { extendRight: true } : {}),
        },
        ...(opts?.includeLabelText || overlay.lifecycle?.level
          ? {
              text: {
                value: overlayCaption(overlay),
                color: baseStyle.lineColor,
                size: "tiny",
                hAlign: "center",
                vAlign: "top",
              },
            }
          : {}),
        locked: false,
        visible: true,
        zIndex,
        createdAt: overlay.createdTs,
      };
    }
    case "annotation": {
      const price = Number(g.anchor.price);
      if (!Number.isFinite(price)) return null;
      return {
        id,
        type: "text",
        paneId: "price",
        anchors: [{ time: normalizeDrawingTimestamp(g.anchor.ts), price }],
        style: baseStyle,
        text: {
          value: g.text,
          color: baseStyle.lineColor,
          size: "small",
          hAlign: "left",
          vAlign: "top",
        },
        locked: false,
        visible: true,
        zIndex,
        createdAt: overlay.createdTs,
      };
    }
    case "drawing": {
      if (!PERSISTENT_DRAWING_TOOL_SET.has(g.drawingType) || g.anchors.length === 0) {
        return null;
      }
      const anchors: Array<{ time: number; price: number }> = [];
      for (const anchor of g.anchors) {
        const price = Number(anchor.price);
        if (!Number.isFinite(price)) return null;
        anchors.push({
          time: normalizeDrawingTimestamp(anchor.ts),
          price,
        });
      }
      const style = buildSerializedDrawingStyle(g.drawingType, g.style, baseStyle);
      if (width) style.lineWidth = width;
      if (style.lineColor) {
        style.lineColor = statusColor(overlay, style.lineColor);
      }
      const stop = overlay.lifecycle?.dormantAtTs;
      if (stop !== undefined) {
        for (const anchor of anchors) anchor.time = Math.min(anchor.time, stop);
        style.extendRight = false;
        style.fillOpacity = 0.06;
      }
      const text = stop !== undefined
        ? toVelaDrawingText({ ...g.text, value: "✕ " + (g.text?.value ?? overlay.title) })
        : g.text ? toVelaDrawingText(g.text) : undefined;
      const props = clonePlainJsonRecord(g.props);
      return {
        id,
        type: g.drawingType as DrawingTypeKey,
        paneId: "price",
        anchors,
        style,
        ...(text ? { text } : {}),
        ...(props ? { props } : {}),
        locked: false,
        visible: true,
        zIndex,
        createdAt: overlay.createdTs,
      };
    }
    default:
      return null;
  }
}

function clonePlainJsonValue(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.map((item) => clonePlainJsonValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined && typeof v !== "function" && typeof v !== "symbol") {
        out[k] = clonePlainJsonValue(v);
      }
    }
    return out;
  }
  return undefined;
}

function clonePlainJsonRecord(
  record: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> | undefined {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return undefined;
  }
  const cloned = clonePlainJsonValue(record) as Record<string, unknown>;
  return Object.keys(cloned).length > 0 ? cloned : undefined;
}

function canonicalizeJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v)}`)
    .join(",")}}`;
}

function buildSerializedDrawingStyle(
  drawingType: string,
  style: DrawingOverlayStyle | undefined,
  fallbackStyle: DrawingStyle,
): DrawingStyle {
  const result: DrawingStyle = {
    lineColor: style?.lineColor ?? fallbackStyle.lineColor,
    lineWidth: style?.lineWidth ?? 2,
    lineStyle: style?.lineStyle ?? "solid",
    ...(style?.fillColor !== undefined ? { fillColor: style.fillColor } : {}),
    ...(style?.fillOpacity !== undefined ? { fillOpacity: style.fillOpacity } : {}),
    ...(style?.arrowLeft !== undefined ? { arrowLeft: style.arrowLeft } : {}),
    ...(style?.arrowRight !== undefined
      ? { arrowRight: style.arrowRight }
      : drawingType === "arrow"
        ? { arrowRight: true }
        : {}),
    ...(style?.extendLeft !== undefined ? { extendLeft: style.extendLeft } : {}),
    ...(style?.extendRight !== undefined ? { extendRight: style.extendRight } : {}),
  };
  return result;
}

function toDrawingOverlayStyle(
  style: Partial<DrawingStyle> | undefined,
): DrawingOverlayStyle | undefined {
  if (!style) return undefined;
  const out: {
    lineColor?: string;
    lineWidth?: number;
    lineStyle?: "solid" | "dashed" | "dotted";
    fillColor?: string;
    fillOpacity?: number;
    arrowLeft?: boolean;
    arrowRight?: boolean;
    extendLeft?: boolean;
    extendRight?: boolean;
  } = {};
  if (typeof style.lineColor === "string" && style.lineColor.length > 0) {
    out.lineColor = style.lineColor;
  }
  if (typeof style.lineWidth === "number" && Number.isFinite(style.lineWidth) && style.lineWidth > 0) {
    out.lineWidth = style.lineWidth;
  }
  if (style.lineStyle === "solid" || style.lineStyle === "dashed" || style.lineStyle === "dotted") {
    out.lineStyle = style.lineStyle;
  }
  if (typeof style.fillColor === "string" && style.fillColor.length > 0) {
    out.fillColor = style.fillColor;
  }
  if (
    typeof style.fillOpacity === "number" &&
    Number.isFinite(style.fillOpacity) &&
    style.fillOpacity >= 0 &&
    style.fillOpacity <= 1
  ) {
    out.fillOpacity = style.fillOpacity;
  }
  if (typeof style.arrowLeft === "boolean") out.arrowLeft = style.arrowLeft;
  if (typeof style.arrowRight === "boolean") out.arrowRight = style.arrowRight;
  if (typeof style.extendLeft === "boolean") out.extendLeft = style.extendLeft;
  if (typeof style.extendRight === "boolean") out.extendRight = style.extendRight;
  return Object.keys(out).length > 0 ? out : undefined;
}

function toDrawingOverlayText(
  text: DrawingText | undefined,
): DrawingOverlayText | undefined {
  if (!text || typeof text.value !== "string") return undefined;
  return {
    value: text.value,
    ...(typeof text.color === "string" && text.color.length > 0 ? { color: text.color } : {}),
    ...(text.size ? { size: text.size } : {}),
    ...(text.hAlign ? { hAlign: text.hAlign } : {}),
    ...(text.vAlign ? { vAlign: text.vAlign } : {}),
    ...(typeof text.bold === "boolean" ? { bold: text.bold } : {}),
    ...(typeof text.italic === "boolean" ? { italic: text.italic } : {}),
    ...(text.place ? { place: text.place } : {}),
    ...(text.side ? { side: text.side } : {}),
  };
}

function toVelaDrawingText(text: DrawingOverlayText): DrawingText {
  return {
    value: text.value,
    ...(text.color !== undefined ? { color: text.color } : {}),
    size: text.size ?? "small",
    hAlign: text.hAlign ?? "left",
    vAlign: text.vAlign ?? "top",
    ...(text.bold !== undefined ? { bold: text.bold } : {}),
    ...(text.italic !== undefined ? { italic: text.italic } : {}),
    ...(text.place !== undefined ? { place: text.place } : {}),
    ...(text.side !== undefined ? { side: text.side } : {}),
  };
}

/**
 * Converts a Vela `SerializedDrawing` back into a quantized `ChartOverlayGeometry`.
 * Returns `null` if the drawing type is not one of the 5 persistent types, lacks required
 * anchors, or is a text annotation with empty content.
 */
export function serializedDrawingToOverlayGeometry(
  drawing: Pick<SerializedDrawing, "type" | "anchors" | "style" | "text" | "props">,
  spec?: PriceQuantizationSpec,
  prevGeometry?: ChartOverlayGeometry,
): ChartOverlayGeometry | null {
  switch (drawing.type) {
    case "hline":
    case "hray": {
      if (drawing.type === "hray" && prevGeometry?.kind !== "key_level") {
        // Standalone human Horizontal Ray remains an extended "drawing" rather than collapsing to "key_level".
        if (!isExtendedDrawingTool(drawing.type) || drawing.anchors.length === 0) {
          return null;
        }
        const anchors: Array<{ ts: number; price: DecimalStr }> = [];
        for (const anchor of drawing.anchors) {
          if (!anchor || !Number.isFinite(anchor.price) || !Number.isFinite(anchor.time)) {
            return null;
          }
          anchors.push({
            ts: normalizeDrawingTimestamp(anchor.time),
            price: quantizePriceToDecimalStr(anchor.price, spec),
          });
        }
        const style = toDrawingOverlayStyle(drawing.style);
        const text = toDrawingOverlayText(drawing.text);
        const props = clonePlainJsonRecord(drawing.props);
        return {
          kind: "drawing",
          drawingType: drawing.type,
          anchors,
          ...(text ? { text } : {}),
          ...(style ? { style } : {}),
          ...(props ? { props } : {}),
        };
      }
      const a = drawing.anchors[0];
      if (!a || !Number.isFinite(a.price) || !Number.isFinite(a.time)) return null;
      const price = quantizePriceToDecimalStr(a.price, spec);
      const startTs = normalizeDrawingTimestamp(a.time);
      const endTs =
        prevGeometry?.kind === "key_level" && prevGeometry.endTs !== undefined
          ? prevGeometry.endTs
          : undefined;
      const preservedColor =
        prevGeometry && prevGeometry.kind !== "drawing" ? prevGeometry.color : undefined;
      return {
        kind: "key_level",
        price,
        startTs,
        ...(endTs !== undefined ? { endTs } : {}),
        ...(preservedColor !== undefined ? { color: preservedColor } : {}),
      };
    }
    case "trendline": {
      const a = drawing.anchors[0];
      const b = drawing.anchors[1];
      if (
        !a ||
        !b ||
        !Number.isFinite(a.price) ||
        !Number.isFinite(a.time) ||
        !Number.isFinite(b.price) ||
        !Number.isFinite(b.time)
      ) {
        return null;
      }
      const extendRight =
        drawing.style.extendRight === true
          ? true
          : prevGeometry?.kind === "trendline"
            ? prevGeometry.extendRight
            : undefined;
      const propMode =
        drawing.props?.priceScaleMode === "linear" ||
        drawing.props?.priceScaleMode === "log"
          ? drawing.props.priceScaleMode
          : undefined;
      const priceScaleMode =
        propMode ??
        (prevGeometry?.kind === "trendline"
          ? prevGeometry.priceScaleMode
          : spec?.priceScaleMode);
      const preservedColor =
        prevGeometry && prevGeometry.kind !== "drawing" ? prevGeometry.color : undefined;
      return {
        kind: "trendline",
        start: {
          ts: normalizeDrawingTimestamp(a.time),
          price: quantizePriceToDecimalStr(a.price, spec),
        },
        end: {
          ts: normalizeDrawingTimestamp(b.time),
          price: quantizePriceToDecimalStr(b.price, spec),
        },
        ...(extendRight !== undefined ? { extendRight } : {}),
        ...(priceScaleMode !== undefined ? { priceScaleMode } : {}),
        ...(preservedColor !== undefined ? { color: preservedColor } : {}),
      };
    }
    case "box": {
      const a = drawing.anchors[0];
      const b = drawing.anchors[1];
      if (
        !a ||
        !b ||
        !Number.isFinite(a.price) ||
        !Number.isFinite(a.time) ||
        !Number.isFinite(b.price) ||
        !Number.isFinite(b.time)
      ) {
        return null;
      }
      const p1 = quantizePriceToDecimalStr(a.price, spec);
      const p2 = quantizePriceToDecimalStr(b.price, spec);
      const t1 = normalizeDrawingTimestamp(a.time);
      const t2 = normalizeDrawingTimestamp(b.time);
      const startTs = Math.min(t1, t2);
      const rawEndTs = Math.max(t1, t2);
      const preserveUndefinedEndTs =
        prevGeometry?.kind === "zone" &&
        prevGeometry.endTs === undefined &&
        spec?.fallbackEndTs !== undefined &&
        rawEndTs === normalizeDrawingTimestamp(spec.fallbackEndTs);
      const preservedColor =
        prevGeometry && prevGeometry.kind !== "drawing" ? prevGeometry.color : undefined;
      return {
        kind: "zone",
        upperPrice: maxDec(p1, p2),
        lowerPrice: minDec(p1, p2),
        startTs,
        ...(preserveUndefinedEndTs ? {} : { endTs: rawEndTs }),
        ...(preservedColor !== undefined ? { color: preservedColor } : {}),
      };
    }
    case "parallelchannel": {
      const a = drawing.anchors[0];
      const b = drawing.anchors[1];
      const c = drawing.anchors[2];
      if (
        !a ||
        !b ||
        !c ||
        !Number.isFinite(a.price) ||
        !Number.isFinite(a.time) ||
        !Number.isFinite(b.price) ||
        !Number.isFinite(b.time) ||
        !Number.isFinite(c.price) ||
        !Number.isFinite(c.time)
      ) {
        return null;
      }
      const t1 = normalizeDrawingTimestamp(a.time);
      const t2 = normalizeDrawingTimestamp(b.time);
      const baseStart = quantizePriceToDecimalStr(a.price, spec);
      const baseEnd = quantizePriceToDecimalStr(b.price, spec);
      const midBase = (a.price + b.price) / 2;
      const rawOffset = c.price - midBase;
      const quantizedOffset = quantizePriceToDecimalStr(rawOffset, spec);
      const offsetStart = addDec(baseStart, quantizedOffset);
      const offsetEnd = addDec(baseEnd, quantizedOffset);

      const isUpperOffset = cmpDec(quantizedOffset, "0" as DecimalStr) >= 0;
      const lowerStart = { ts: t1, price: isUpperOffset ? baseStart : offsetStart };
      const lowerEnd = { ts: t2, price: isUpperOffset ? baseEnd : offsetEnd };
      const upperStart = { ts: t1, price: isUpperOffset ? offsetStart : baseStart };
      const upperEnd = { ts: t2, price: isUpperOffset ? offsetEnd : baseEnd };

      const extendRight =
        drawing.style.extendRight === true
          ? true
          : prevGeometry?.kind === "channel"
            ? prevGeometry.extendRight
            : undefined;
      const priceScaleMode =
        prevGeometry?.kind === "channel"
          ? prevGeometry.priceScaleMode
          : spec?.priceScaleMode;

      const preservedColor =
        prevGeometry && prevGeometry.kind !== "drawing" ? prevGeometry.color : undefined;
      return {
        kind: "channel",
        upperStart,
        upperEnd,
        lowerStart,
        lowerEnd,
        ...(extendRight !== undefined ? { extendRight } : {}),
        ...(priceScaleMode !== undefined ? { priceScaleMode } : {}),
        ...(preservedColor !== undefined ? { color: preservedColor } : {}),
      };
    }
    case "text": {
      const a = drawing.anchors[0];
      const text = drawing.text?.value?.trim() ?? "";
      if (!a || !Number.isFinite(a.price) || !Number.isFinite(a.time) || text.length === 0) {
        return null;
      }
      const preservedColor =
        prevGeometry && prevGeometry.kind !== "drawing" ? prevGeometry.color : undefined;
      return {
        kind: "annotation",
        anchor: {
          ts: normalizeDrawingTimestamp(a.time),
          price: quantizePriceToDecimalStr(a.price, spec),
        },
        text,
        ...(preservedColor !== undefined ? { color: preservedColor } : {}),
      };
    }
    default: {
      if (!isExtendedDrawingTool(drawing.type)) {
        return null;
      }
      if (drawing.anchors.length === 0) {
        return null;
      }
      const anchors: Array<{ ts: number; price: DecimalStr }> = [];
      for (const anchor of drawing.anchors) {
        if (!anchor || !Number.isFinite(anchor.price) || !Number.isFinite(anchor.time)) {
          return null;
        }
        anchors.push({
          ts: normalizeDrawingTimestamp(anchor.time),
          price: quantizePriceToDecimalStr(anchor.price, spec),
        });
      }
      const style = toDrawingOverlayStyle(drawing.style);
      const text = toDrawingOverlayText(drawing.text);
      const props = clonePlainJsonRecord(drawing.props);
      return {
        kind: "drawing",
        drawingType: drawing.type,
        anchors,
        ...(text ? { text } : {}),
        ...(style ? { style } : {}),
        ...(props ? { props } : {}),
      };
    }
  }
}

const DRAWING_TYPE_TITLE_NAMES: Readonly<Record<string, string>> = {
  hray: "Horizontal Ray",
  vline: "Vertical Line",
  crossline: "Cross Line",
  ray: "Ray",
  extendedline: "Extended Line",
  arrow: "Arrow",
  trendangle: "Trend Angle",
  infoline: "Info Line",
  disjointchannel: "Disjoint Channel",
  flattopbottom: "Flat Top/Bottom",
  pitchfork: "Pitchfork",
  fibretracement: "Fib Retracement",
  fibextensiontrend: "Trend-Based Fib Extension",
  fibextension: "Fib Extension",
  fibchannel: "Fib Channel",
  fibtimezones: "Fib Time Zones",
  fibfan: "Fib Fan",
  triangle: "Triangle",
  ellipse: "Ellipse",
  circle: "Circle",
  arc: "Arc",
  polyline: "Polyline",
  path: "Path",
  freehand: "Brush",
  position: "Position",
  datepricerange: "Date & Price Range",
  headshoulders: "Head & Shoulders",
  xabcd: "XABCD Pattern",
  abcd: "ABCD Pattern",
  elliottimpulse: "Elliott Impulse (1-5)",
  elliottcorrection: "Elliott Correction (ABC)",
  callout: "Callout",
  pricelabel: "Price Label",
  pricenote: "Price Note",
};

const DRAWING_TYPE_TITLE_NAMES_ZH: Readonly<Record<string, string>> = {
  hray: "水平射线",
  vline: "垂直线",
  crossline: "十字线",
  ray: "射线",
  extendedline: "延长线",
  arrow: "箭头",
  trendangle: "趋势角度",
  infoline: "信息线",
  disjointchannel: "分离通道",
  flattopbottom: "平顶/平底通道",
  pitchfork: "分叉线",
  fibretracement: "斐波那契回撤",
  fibextensiontrend: "趋势斐波那契延伸",
  fibextension: "斐波那契延伸",
  fibchannel: "斐波那契通道",
  fibtimezones: "斐波那契时间周期",
  fibfan: "斐波那契扇形",
  triangle: "三角形",
  ellipse: "椭圆",
  circle: "圆",
  arc: "弧线",
  polyline: "折线",
  path: "路径",
  freehand: "画笔",
  position: "仓位工具",
  datepricerange: "时间与价格区间",
  headshoulders: "头肩形态",
  xabcd: "XABCD 形态",
  abcd: "ABCD 形态",
  elliottimpulse: "艾略特推动浪 (1-5)",
  elliottcorrection: "艾略特调整浪 (ABC)",
  callout: "标注框",
  pricelabel: "价格标签",
  pricenote: "价格备注",
};

export function buildDefaultOverlayTitle(
  geometry: ChartOverlayGeometry,
  locale: "zh-CN" | "en" = "en",
): string {
  const isZh = locale === "zh-CN";
  switch (geometry.kind) {
    case "key_level":
      return isZh ? `关键价位 @ ${geometry.price}` : `Key Level @ ${geometry.price}`;
    case "trendline":
      return isZh
        ? `趋势线 ${geometry.start.price} → ${geometry.end.price}`
        : `Trendline ${geometry.start.price} → ${geometry.end.price}`;
    case "zone":
    case "confluence_band":
      return isZh
        ? `区间 ${geometry.lowerPrice} – ${geometry.upperPrice}`
        : `Zone ${geometry.lowerPrice} – ${geometry.upperPrice}`;
    case "channel":
      return isZh
        ? `通道 ${geometry.lowerStart.price}..${geometry.upperStart.price}`
        : `Channel ${geometry.lowerStart.price}..${geometry.upperStart.price}`;
    case "annotation":
      return geometry.text.slice(0, 48);
    case "drawing": {
      const label =
        (isZh ? DRAWING_TYPE_TITLE_NAMES_ZH[geometry.drawingType] : undefined) ??
        DRAWING_TYPE_TITLE_NAMES[geometry.drawingType] ??
        geometry.drawingType;
      const trimmedText = geometry.text?.value?.trim();
      if (trimmedText) {
        return `${label}: ${trimmedText}`.slice(0, 48);
      }
      const first = geometry.anchors[0];
      const last = geometry.anchors[geometry.anchors.length - 1];
      if (!first) return label;
      if (
        geometry.drawingType === "vline" ||
        geometry.drawingType === "fibtimezones"
      ) {
        return label;
      }
      if (geometry.anchors.length === 1 || geometry.drawingType === "position") {
        return `${label} @ ${first.price}`;
      }
      return `${label} ${first.price} → ${last!.price}`.slice(0, 48);
    }
  }
}

export function areOverlayGeometriesEquivalent(
  a: ChartOverlayGeometry,
  b: ChartOverlayGeometry,
): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "key_level": {
      const bb = b as Extract<ChartOverlayGeometry, { kind: "key_level" }>;
      return (
        a.price === bb.price &&
        a.startTs === bb.startTs &&
        a.endTs === bb.endTs &&
        (a.color ?? undefined) === (bb.color ?? undefined)
      );
    }
    case "zone": {
      const bb = b as Extract<ChartOverlayGeometry, { kind: "zone" }>;
      return (
        a.upperPrice === bb.upperPrice &&
        a.lowerPrice === bb.lowerPrice &&
        a.startTs === bb.startTs &&
        a.endTs === bb.endTs &&
        (a.color ?? undefined) === (bb.color ?? undefined)
      );
    }
    case "confluence_band": {
      const bb = b as Extract<ChartOverlayGeometry, { kind: "confluence_band" }>;
      return (
        a.upperPrice === bb.upperPrice &&
        a.lowerPrice === bb.lowerPrice &&
        a.startTs === bb.startTs &&
        a.endTs === bb.endTs &&
        (a.color ?? undefined) === (bb.color ?? undefined)
      );
    }
    case "trendline": {
      const bb = b as Extract<ChartOverlayGeometry, { kind: "trendline" }>;
      return (
        a.start.ts === bb.start.ts &&
        a.start.price === bb.start.price &&
        a.end.ts === bb.end.ts &&
        a.end.price === bb.end.price &&
        Boolean(a.extendRight) === Boolean(bb.extendRight) &&
        a.priceScaleMode === bb.priceScaleMode &&
        (a.color ?? undefined) === (bb.color ?? undefined)
      );
    }
    case "channel": {
      const bb = b as Extract<ChartOverlayGeometry, { kind: "channel" }>;
      return (
        a.upperStart.ts === bb.upperStart.ts &&
        a.upperStart.price === bb.upperStart.price &&
        a.upperEnd.ts === bb.upperEnd.ts &&
        a.upperEnd.price === bb.upperEnd.price &&
        a.lowerStart.ts === bb.lowerStart.ts &&
        a.lowerStart.price === bb.lowerStart.price &&
        a.lowerEnd.ts === bb.lowerEnd.ts &&
        a.lowerEnd.price === bb.lowerEnd.price &&
        Boolean(a.extendRight) === Boolean(bb.extendRight) &&
        a.priceScaleMode === bb.priceScaleMode &&
        (a.color ?? undefined) === (bb.color ?? undefined)
      );
    }
    case "annotation": {
      const bb = b as Extract<ChartOverlayGeometry, { kind: "annotation" }>;
      return (
        a.anchor.ts === bb.anchor.ts &&
        a.anchor.price === bb.anchor.price &&
        a.text === bb.text &&
        (a.color ?? undefined) === (bb.color ?? undefined)
      );
    }
    case "drawing": {
      const bb = b as Extract<ChartOverlayGeometry, { kind: "drawing" }>;
      if (
        a.drawingType !== bb.drawingType ||
        a.anchors.length !== bb.anchors.length
      ) {
        return false;
      }
      for (let i = 0; i < a.anchors.length; i += 1) {
        if (
          a.anchors[i]!.ts !== bb.anchors[i]!.ts ||
          a.anchors[i]!.price !== bb.anchors[i]!.price
        ) {
          return false;
        }
      }
      return (
        canonicalizeJson(a.text) === canonicalizeJson(bb.text) &&
        canonicalizeJson(a.style) === canonicalizeJson(bb.style) &&
        canonicalizeJson(a.props) === canonicalizeJson(bb.props)
      );
    }
  }
}

/**
 * Helper used when shifting channel prices cleanly by decimal difference.
 */
export function computeChannelOffsetDecimal(
  lowerPrice: DecimalStr,
  upperPrice: DecimalStr,
): DecimalStr {
  return subDec(upperPrice, lowerPrice);
}
