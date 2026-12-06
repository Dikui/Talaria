import type {
  DrawingStyle,
  DrawingTypeKey,
  SerializedDrawing,
} from "@luxalgo/vela";
import {
  addDec,
  assertDecimalStr,
  cmpDec,
  maxDec,
  minDec,
  normalizeDecimalStr,
  roundToTick,
  subDec,
  type ChartOverlay,
  type ChartOverlayGeometry,
  type ChartOverlayKind,
  type DecimalStr,
  type OutputSource,
} from "@talaria/types";

export const PERSISTENT_DRAWING_TOOLS = [
  "hline",
  "trendline",
  "box",
  "parallelchannel",
  "text",
] as const;

export type PersistentDrawingTool = (typeof PERSISTENT_DRAWING_TOOLS)[number];

export interface PriceQuantizationSpec {
  readonly priceTick?: DecimalStr | string;
  readonly priceScale?: number;
  readonly fallbackEndTs?: number;
}

export interface OverlayToDrawingOptions {
  readonly drawingId?: string;
  readonly fallbackEndTs?: number;
  readonly zIndex?: number;
  readonly includeLabelText?: boolean;
}

const DEFAULT_PRICE_SCALE = 8;

const SOURCE_STYLE_MAP: Readonly<Record<OutputSource, DrawingStyle>> = {
  HUMAN: {
    lineColor: "#f59e0b",
    lineWidth: 2,
    lineStyle: "solid",
    fillColor: "#f59e0b26",
    fillOpacity: 0.15,
  },
  DETERMINISTIC: {
    lineColor: "#06b6d4",
    lineWidth: 1.5,
    lineStyle: "dashed",
    fillColor: "#06b6d424",
    fillOpacity: 0.14,
  },
  AGENT: {
    lineColor: "#a855f7",
    lineWidth: 1.5,
    lineStyle: "dashed",
    fillColor: "#a855f724",
    fillOpacity: 0.14,
  },
  CO_PILOT: {
    lineColor: "#10b981",
    lineWidth: 1.5,
    lineStyle: "dashed",
    fillColor: "#10b98124",
    fillOpacity: 0.14,
  },
};

const KIND_TO_VELA_TYPE: Readonly<
  Record<Exclude<ChartOverlayKind, "confluence_band">, PersistentDrawingTool>
> = {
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
};

const READ_ONLY_MICROSTRUCTURE_PLUGINS = new Set<string>([
  "indicator.orderbook-liquidity",
  "indicator.liquidation-flow",
]);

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

/**
 * Returns true if the overlay should be rendered as an interactive Vela drawing
 * rather than a read-only core indicator primitive.
 */
export function isEditableDrawingOverlay(overlay: ChartOverlay): boolean {
  if (!overlay.active) {
    return false;
  }
  if (overlay.kind === "confluence_band") {
    return false;
  }
  if (overlay.pluginId && READ_ONLY_MICROSTRUCTURE_PLUGINS.has(overlay.pluginId)) {
    return false;
  }
  return (
    overlay.kind === "key_level" ||
    overlay.kind === "trendline" ||
    overlay.kind === "zone" ||
    overlay.kind === "channel" ||
    overlay.kind === "annotation"
  );
}

export function overlayKindToVelaType(
  kind: ChartOverlayKind,
): PersistentDrawingTool | null {
  if (kind === "confluence_band") {
    return null;
  }
  return KIND_TO_VELA_TYPE[kind] ?? null;
}

export function velaTypeToOverlayKind(
  type: DrawingTypeKey | string,
): Exclude<ChartOverlayKind, "confluence_band"> | null {
  return (VELA_TYPE_TO_KIND as Record<string, Exclude<ChartOverlayKind, "confluence_band">>)[type] ?? null;
}

export function getOverlayDrawingStyle(source: OutputSource): DrawingStyle {
  return { ...SOURCE_STYLE_MAP[source] };
}

/**
 * Converts a persistent/projected `ChartOverlay` into a Vela `SerializedDrawing`.
 * Returns `null` for read-only overlays such as `confluence_band` or microstructure walls/markers.
 */
export function overlayToSerializedDrawing(
  overlay: ChartOverlay,
  opts?: OverlayToDrawingOptions,
): SerializedDrawing | null {
  if (!isEditableDrawingOverlay(overlay)) {
    return null;
  }

  const baseStyle = getOverlayDrawingStyle(overlay.source);
  const id = opts?.drawingId ?? overlay.overlayId;
  const zIndex = opts?.zIndex ?? 0;
  const g = overlay.geometry;

  switch (g.kind) {
    case "key_level": {
      const price = Number(g.price);
      if (!Number.isFinite(price)) return null;
      return {
        id,
        type: "hline",
        paneId: "price",
        anchors: [{ time: normalizeDrawingTimestamp(g.startTs), price }],
        style: baseStyle,
        ...(opts?.includeLabelText || overlay.source !== "HUMAN"
          ? {
              text: {
                value: overlay.title,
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
          ...(g.extendRight ? { extendRight: true } : {}),
        },
        ...(opts?.includeLabelText
          ? {
              text: {
                value: overlay.title,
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
      return {
        id,
        type: "box",
        paneId: "price",
        anchors: [
          { time: startTs, price: upper },
          { time: endTs, price: lower },
        ],
        style: baseStyle,
        ...(opts?.includeLabelText || overlay.source !== "HUMAN"
          ? {
              text: {
                value: overlay.title,
                color: baseStyle.lineColor,
                size: "tiny",
                hAlign: "left",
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
        ...(opts?.includeLabelText
          ? {
              text: {
                value: overlay.title,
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
    default:
      return null;
  }
}

/**
 * Converts a Vela `SerializedDrawing` back into a quantized `ChartOverlayGeometry`.
 * Returns `null` if the drawing type is not one of the 5 persistent types, lacks required
 * anchors, or is a text annotation with empty content.
 */
export function serializedDrawingToOverlayGeometry(
  drawing: Pick<SerializedDrawing, "type" | "anchors" | "style" | "text">,
  spec?: PriceQuantizationSpec,
  prevGeometry?: ChartOverlayGeometry,
): ChartOverlayGeometry | null {
  switch (drawing.type) {
    case "hline": {
      const a = drawing.anchors[0];
      if (!a || !Number.isFinite(a.price) || !Number.isFinite(a.time)) return null;
      const price = quantizePriceToDecimalStr(a.price, spec);
      const startTs = normalizeDrawingTimestamp(a.time);
      const endTs =
        prevGeometry?.kind === "key_level" && prevGeometry.endTs !== undefined
          ? prevGeometry.endTs
          : undefined;
      return {
        kind: "key_level",
        price,
        startTs,
        ...(endTs !== undefined ? { endTs } : {}),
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
      const priceScaleMode =
        prevGeometry?.kind === "trendline" ? prevGeometry.priceScaleMode : undefined;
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
      return {
        kind: "zone",
        upperPrice: maxDec(p1, p2),
        lowerPrice: minDec(p1, p2),
        startTs,
        ...(preserveUndefinedEndTs ? {} : { endTs: rawEndTs }),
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
        prevGeometry?.kind === "channel" ? prevGeometry.priceScaleMode : undefined;

      return {
        kind: "channel",
        upperStart,
        upperEnd,
        lowerStart,
        lowerEnd,
        ...(extendRight !== undefined ? { extendRight } : {}),
        ...(priceScaleMode !== undefined ? { priceScaleMode } : {}),
      };
    }
    case "text": {
      const a = drawing.anchors[0];
      const text = drawing.text?.value?.trim() ?? "";
      if (!a || !Number.isFinite(a.price) || !Number.isFinite(a.time) || text.length === 0) {
        return null;
      }
      return {
        kind: "annotation",
        anchor: {
          ts: normalizeDrawingTimestamp(a.time),
          price: quantizePriceToDecimalStr(a.price, spec),
        },
        text,
      };
    }
    default:
      return null;
  }
}

export function buildDefaultOverlayTitle(geometry: ChartOverlayGeometry): string {
  switch (geometry.kind) {
    case "key_level":
      return `Key Level @ ${geometry.price}`;
    case "trendline":
      return `Trendline ${geometry.start.price} → ${geometry.end.price}`;
    case "zone":
    case "confluence_band":
      return `Zone ${geometry.lowerPrice} – ${geometry.upperPrice}`;
    case "channel":
      return `Channel ${geometry.lowerStart.price}..${geometry.upperStart.price}`;
    case "annotation":
      return geometry.text.slice(0, 48);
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
        a.endTs === bb.endTs
      );
    }
    case "zone": {
      const bb = b as Extract<ChartOverlayGeometry, { kind: "zone" }>;
      return (
        a.upperPrice === bb.upperPrice &&
        a.lowerPrice === bb.lowerPrice &&
        a.startTs === bb.startTs &&
        a.endTs === bb.endTs
      );
    }
    case "confluence_band": {
      const bb = b as Extract<ChartOverlayGeometry, { kind: "confluence_band" }>;
      return (
        a.upperPrice === bb.upperPrice &&
        a.lowerPrice === bb.lowerPrice &&
        a.startTs === bb.startTs &&
        a.endTs === bb.endTs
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
        a.priceScaleMode === bb.priceScaleMode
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
        a.priceScaleMode === bb.priceScaleMode
      );
    }
    case "annotation": {
      const bb = b as Extract<ChartOverlayGeometry, { kind: "annotation" }>;
      return (
        a.anchor.ts === bb.anchor.ts &&
        a.anchor.price === bb.anchor.price &&
        a.text === bb.text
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
