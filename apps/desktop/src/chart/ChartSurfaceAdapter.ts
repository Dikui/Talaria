import {
  Vela,
  type DrawingBox,
  type DrawingLabel,
  type DrawingLine,
  type ExecutionHandlers,
  type IndicatorHandle,
  type IndicatorModel,
  type LineLikeSeries,
  type MarketDataFeed,
  type OHLCV,
  type PriceFormatContext,
  type PriceLine,
  type ScriptingEngine,
  type SeriesSpec,
  type SerializedDrawing,
  type VelaDeps,
  type VelaOptions,
  type VisibleRange,
} from "@luxalgo/vela";
import type {
  BarRecord,
  ChartOverlay,
  CoreIndicatorPoint,
  DecimalStr,
  OutputSource,
  PluginSeriesRenderMeta,
  Timeframe,
} from "@talaria/types";
import {
  DrawingBridge,
  type DrawingBridgeCallbacks,
  type DrawingBridgeContext,
} from "./drawing-bridge.js";
import { isEditableDrawingOverlay } from "./overlay-drawing-codec.js";
import {
  getWorkbenchMessages,
  localizePluginSeriesLabel,
  localizePluginSubpaneTitle,
  type WorkbenchLocale,
} from "../renderer/lib/i18n.js";
import type { ChartCrosshairMoveEvent } from "./chart-sync-hub.js";

export type ChartPriceScaleMode = "linear" | "log";

export interface ChartSurfaceData {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly bars: readonly BarRecord[];
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByPlugin?: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly overlays: readonly ChartOverlay[];
  readonly selectedOverlayIds?: readonly string[];
  readonly theme: "dark" | "light";
  readonly priceScaleMode?: ChartPriceScaleMode;
  readonly showVolume?: boolean;
  readonly locale?: WorkbenchLocale;
  readonly priceTick?: DecimalStr | string;
  readonly priceScale?: number;
  readonly drawingCallbacks?: DrawingBridgeCallbacks;
  readonly onNeedOlderBars?: (oldestLoadedTs: number) => void;
  readonly readOnly?: boolean;
}

export interface ChartSurfaceAdapterOptions {
  readonly canMountVela?: () => boolean;
  readonly createVela?: (
    container: HTMLElement,
    options: VelaOptions,
    deps: VelaDeps,
  ) => Vela;
  readonly convertBars?: (bars: readonly BarRecord[]) => OHLCV[];
}

export type VelaBarDiff =
  | { readonly kind: "unchanged" }
  | { readonly kind: "tail"; readonly bars: readonly OHLCV[] }
  | { readonly kind: "prepend"; readonly prependedCount: number; readonly tailBars: readonly OHLCV[] }
  | { readonly kind: "reload" };

export interface ChartRenderedSnapshot {
  readonly mode: "vela" | "fallback";
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly barCount: number;
  readonly seriesKeys: readonly string[];
  readonly overlayIds: readonly string[];
  readonly theme: "dark" | "light";
  readonly priceScaleMode: ChartPriceScaleMode;
  readonly showVolume: boolean;
}

const SOURCE_COLORS: Record<OutputSource, string> = {
  HUMAN: "#f59e0b",
  DETERMINISTIC: "#06b6d4",
  AGENT: "#a855f7",
  CO_PILOT: "#10b981",
};

const SERIES_PALETTE = ["#38bdf8", "#fbbf24", "#34d399", "#f472b6", "#c084fc"];

const TIMEFRAME_MS_MAP: Record<Timeframe, number> = {
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "2h": 7_200_000,
  "4h": 14_400_000,
  "6h": 21_600_000,
  "8h": 28_800_000,
  "12h": 43_200_000,
  "1d": 86_400_000,
  "3d": 259_200_000,
  "1w": 604_800_000,
  "1M": 2_592_000_000,
};

export interface BarPriceBounds {
  readonly min: number;
  readonly max: number;
}

export function computeBarPriceBounds(bars: readonly OHLCV[]): BarPriceBounds | null {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const bar of bars) {
    if (Number.isFinite(bar.low) && bar.low < min) min = bar.low;
    if (Number.isFinite(bar.high) && bar.high > max) max = bar.high;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= 0) {
    return null;
  }
  return { min, max };
}

export function formatCompactChartNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  const formatScaled = (divisor: number, suffix: string): string => {
    const scaled = abs / divisor;
    const decimals = scaled < 100 ? 2 : 1;
    return `${sign}${scaled.toFixed(decimals)}${suffix}`;
  };
  if (abs >= 1e12) return formatScaled(1e12, "T");
  if (abs >= 1e9) return formatScaled(1e9, "B");
  if (abs >= 1e6) return formatScaled(1e6, "M");
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`;
  return value.toFixed(2);
}

export function formatChartPriceWithCompactFallback(
  value: number,
  ctx: Pick<PriceFormatContext, "mode" | "surface" | "paneId" | "fallback">,
  barPriceBounds: BarPriceBounds | null,
): string {
  if (
    !Number.isFinite(value) ||
    ctx.mode !== "price" ||
    ctx.surface === "lastPrice" ||
    ctx.surface === "drawing" ||
    ctx.paneId === "price"
  ) {
    return ctx.fallback();
  }
  if (Math.abs(value) < 100_000) {
    return ctx.fallback();
  }
  // Vela 0.10.17 leaves ctx.paneId undefined in formatPriceLabel, so guard values near the asset's price range.
  if (
    ctx.paneId === undefined &&
    barPriceBounds !== null &&
    value >= 0 &&
    value >= barPriceBounds.min * 0.05 &&
    value <= barPriceBounds.max * 10
  ) {
    return ctx.fallback();
  }
  return formatCompactChartNumber(value);
}

function toVelaBars(bars: readonly BarRecord[]): OHLCV[] {
  const byTime = new Map<number, OHLCV>();
  for (const bar of bars) {
    byTime.set(bar.tsEvent, {
      time: bar.tsEvent,
      open: Number(bar.open),
      high: Number(bar.high),
      low: Number(bar.low),
      close: Number(bar.close),
      volume: Number(bar.volume),
    });
  }
  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

function cloneOhlcvBars(bars: readonly OHLCV[]): OHLCV[] {
  return bars.map((bar) => ({ ...bar }));
}

function sameOhlcvBar(a: OHLCV, b: OHLCV): boolean {
  return (
    a.time === b.time &&
    a.open === b.open &&
    a.high === b.high &&
    a.low === b.low &&
    a.close === b.close &&
    a.volume === b.volume
  );
}

export function diffVelaBars(prev: readonly OHLCV[], next: readonly OHLCV[]): VelaBarDiff {
  if (prev.length === 0 || next.length === 0 || next.length < prev.length) {
    return { kind: "reload" };
  }

  if (next.length > prev.length && next[0]!.time < prev[0]!.time) {
    const k = next.findIndex((b) => b.time === prev[0]!.time);
    if (k > 0 && next.length >= k + prev.length) {
      let monotonicPrefix = true;
      for (let i = 1; i <= k; i += 1) {
        if (next[i]!.time <= next[i - 1]!.time) {
          monotonicPrefix = false;
          break;
        }
      }
      if (monotonicPrefix) {
        let prefixMatched = true;
        for (let i = 0; i < prev.length - 1; i += 1) {
          if (!sameOhlcvBar(prev[i]!, next[k + i]!)) {
            prefixMatched = false;
            break;
          }
        }
        const lastPrevIdx = prev.length - 1;
        if (prefixMatched && next[k + lastPrevIdx]!.time === prev[lastPrevIdx]!.time) {
          const tailBars: OHLCV[] = [];
          if (!sameOhlcvBar(prev[lastPrevIdx]!, next[k + lastPrevIdx]!)) {
            tailBars.push({ ...next[k + lastPrevIdx]! });
          }
          let monotonicTail = true;
          for (let i = k + prev.length; i < next.length; i += 1) {
            if (next[i]!.time <= next[i - 1]!.time) {
              monotonicTail = false;
              break;
            }
            tailBars.push({ ...next[i]! });
          }
          if (monotonicTail) {
            return { kind: "prepend", prependedCount: k, tailBars };
          }
        }
      }
    }
    return { kind: "reload" };
  }

  for (let i = 0; i < prev.length - 1; i += 1) {
    if (!sameOhlcvBar(prev[i]!, next[i]!)) {
      return { kind: "reload" };
    }
  }

  const lastPrevIdx = prev.length - 1;
  if (next[lastPrevIdx]!.time !== prev[lastPrevIdx]!.time) {
    return { kind: "reload" };
  }

  const tailBars: OHLCV[] = [];
  if (!sameOhlcvBar(prev[lastPrevIdx]!, next[lastPrevIdx]!)) {
    tailBars.push({ ...next[lastPrevIdx]! });
  }

  for (let i = prev.length; i < next.length; i += 1) {
    if (next[i]!.time <= next[i - 1]!.time) {
      return { kind: "reload" };
    }
    tailBars.push({ ...next[i]! });
  }

  if (tailBars.length === 0) {
    return { kind: "unchanged" };
  }
  return { kind: "tail", bars: tailBars };
}

function extractSeriesKeys(
  seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>,
): string[] {
  const keys: string[] = [];
  for (const [pluginId, points] of Object.entries(seriesByPlugin)) {
    const fieldNames = new Set<string>();
    for (const pt of points) {
      for (const field of Object.keys(pt.values)) {
        fieldNames.add(field);
      }
    }
    for (const field of fieldNames) {
      keys.push(`${pluginId}:${field}`);
    }
  }
  return keys;
}

const FALLBACK_SUBPANE_STYLES: Readonly<
  Record<string, (field: string) => "line" | "histogram">
> = {
  "indicator.orderflow-cvd": (field) => (field === "delta" ? "histogram" : "line"),
  "indicator.perp-derivatives": (field) =>
    field === "fundingRate" || field === "basisBps" ? "histogram" : "line",
  "indicator.orderbook-liquidity": (field) =>
    field === "obi05" || field === "obi20" ? "histogram" : "line",
  "indicator.liquidation-flow": () => "histogram",
};

function resolveSeriesMeta(
  data: ChartSurfaceData,
  pluginId: string,
  field: string,
): PluginSeriesRenderMeta {
  const explicit = data.seriesMetaByPlugin?.[pluginId]?.[field];
  if (explicit) return explicit;
  const fallbackStyleFn = FALLBACK_SUBPANE_STYLES[pluginId];
  if (fallbackStyleFn) {
    return {
      label: field,
      pane: "subpane",
      style: fallbackStyleFn(field),
    };
  }
  return {
    label: field,
    pane: "price",
    style: "line",
  };
}

interface ActiveSubpaneSpec {
  readonly key: string;
  readonly pluginId: string;
  readonly subpaneGroup?: string;
}

function buildSubpaneKey(pluginId: string, subpaneGroup?: string): string {
  return subpaneGroup ? `${pluginId}::${subpaneGroup}` : pluginId;
}

function getActiveSubpaneSpecs(data: ChartSurfaceData): ActiveSubpaneSpec[] {
  const active: ActiveSubpaneSpec[] = [];
  const seenKeys = new Set<string>();
  for (const [pluginId, points] of Object.entries(data.seriesByPlugin)) {
    const fieldNames = new Set<string>();
    for (const pt of points) {
      for (const field of Object.keys(pt.values)) {
        fieldNames.add(field);
      }
    }
    for (const field of fieldNames) {
      const meta = resolveSeriesMeta(data, pluginId, field);
      if (meta.pane !== "subpane") continue;
      const hasNonNullPoint = points.some(
        (pt) => pt.values[field] !== null && pt.values[field] !== undefined,
      );
      if (!hasNonNullPoint) continue;
      const subpaneGroup = meta.subpaneGroup || undefined;
      const key = buildSubpaneKey(pluginId, subpaneGroup);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        active.push({
          key,
          pluginId,
          ...(subpaneGroup !== undefined ? { subpaneGroup } : {}),
        });
      }
    }
  }
  return active;
}

function getSortedUniqueBarTimes(bars: readonly BarRecord[]): number[] {
  const uniqueTimes = new Set<number>();
  for (const bar of bars) {
    uniqueTimes.add(bar.tsEvent);
  }
  return Array.from(uniqueTimes).sort((a, b) => a - b);
}

function buildSeriesStructureSignature(series: readonly SeriesSpec[]): string {
  return series
    .map((s) => {
      const color = "style" in s && s.style && "color" in s.style ? s.style.color : "";
      return `${s.id}|${s.kind}|${color}|${s.title}`;
    })
    .join("\n");
}

type ParsedIndicatorSource =
  | { readonly kind: "price"; readonly logicalKey: "price" }
  | {
      readonly kind: "subpane";
      readonly key: string;
      readonly pluginId: string;
      readonly subpaneGroup?: string;
      readonly logicalKey: string;
    };

function parseIndicatorSource(source: string): ParsedIndicatorSource {
  const hashIdx = source.indexOf("#");
  const baseSource = hashIdx >= 0 ? source.slice(0, hashIdx) : source;
  if (baseSource.startsWith("subpane:")) {
    const key = baseSource.slice("subpane:".length);
    const sepIdx = key.indexOf("::");
    const pluginId = sepIdx >= 0 ? key.slice(0, sepIdx) : key;
    const subpaneGroup = sepIdx >= 0 ? key.slice(sepIdx + 2) || undefined : undefined;
    return {
      kind: "subpane",
      key,
      pluginId,
      ...(subpaneGroup !== undefined ? { subpaneGroup } : {}),
      logicalKey: `subpane:${key}`,
    };
  }
  return {
    kind: "price",
    logicalKey: "price",
  };
}

function buildPluginSeries(
  data: ChartSurfaceData,
  sortedBarTimes: readonly number[],
  targetPane: "price" | "subpane",
  filterPluginId?: string,
  filterSubpaneGroup?: string,
): LineLikeSeries[] {
  const series: LineLikeSeries[] = [];
  let colorIndex = 0;

  for (const [pluginId, points] of Object.entries(data.seriesByPlugin)) {
    if (filterPluginId && pluginId !== filterPluginId) continue;
    const byTs = new Map<number, CoreIndicatorPoint>();
    const fieldNames = new Set<string>();
    for (const pt of points) {
      byTs.set(pt.tsEvent, pt);
      for (const field of Object.keys(pt.values)) {
        fieldNames.add(field);
      }
    }

    for (const field of fieldNames) {
      const meta = resolveSeriesMeta(data, pluginId, field);
      if (meta.pane !== targetPane) {
        colorIndex += 1;
        continue;
      }
      if (
        targetPane === "subpane" &&
        filterPluginId !== undefined &&
        (meta.subpaneGroup || undefined) !== filterSubpaneGroup
      ) {
        colorIndex += 1;
        continue;
      }
      const mappedPoints = sortedBarTimes.map((time) => {
        const raw = byTs.get(time)?.values[field] ?? null;
        return {
          time,
          value: raw !== null ? Number(raw) : null,
        };
      });
      if (targetPane === "subpane" && !mappedPoints.some((p) => p.value !== null)) {
        colorIndex += 1;
        continue;
      }
      const color = SERIES_PALETTE[colorIndex % SERIES_PALETTE.length]!;
      colorIndex += 1;
      const isHistogram = meta.style === "histogram";
      const localizedTitle = localizePluginSeriesLabel(
        data.locale ?? "en",
        pluginId,
        field,
        meta.label || `${pluginId} (${field})`,
      );
      series.push({
        id: `core:${pluginId}:${field}`,
        title: localizedTitle,
        paneId: targetPane === "price" ? "price" : "",
        overlay: targetPane === "price",
        kind: isHistogram ? "columns" : "line",
        style: {
          color,
          width: 2,
          lineStyle: "solid",
          ...(isHistogram ? { base: 0 } : {}),
        },
        points: mappedPoints,
      });
    }
  }

  return series;
}

function buildCorePriceIndicatorModel(data: ChartSurfaceData, instanceId = "talaria-core-projection"): IndicatorModel {
  const sortedBarTimes = getSortedUniqueBarTimes(data.bars);
  const lastTs = sortedBarTimes[sortedBarTimes.length - 1] ?? Date.now();
  const series = buildPluginSeries(data, sortedBarTimes, "price");

  const priceLines: PriceLine[] = [];
  const lines: DrawingLine[] = [];
  const boxes: DrawingBox[] = [];
  const labels: DrawingLabel[] = [];

  const t = getWorkbenchMessages(data.locale ?? "en");

  for (const overlay of data.overlays) {
    if (!overlay.active || (!data.readOnly && isEditableDrawingOverlay(overlay))) continue;
    const color = SOURCE_COLORS[overlay.source];
    const sourceLabel = t.outputSources[overlay.source];
    const g = overlay.geometry;
    switch (g.kind) {
      case "key_level": {
        priceLines.push({
          id: overlay.overlayId,
          paneId: "price",
          price: Number(g.price),
          color,
          lineStyle: overlay.source === "HUMAN" ? "solid" : "dashed",
          width: overlay.source === "HUMAN" ? 2 : 1,
          title: `[${sourceLabel}] ${overlay.title}`,
        });
        break;
      }
      case "zone":
      case "confluence_band": {
        const isWallZone = overlay.pluginId === "indicator.orderbook-liquidity";
        boxes.push({
          id: overlay.overlayId,
          paneId: "price",
          xloc: "bar_time",
          left: g.startTs,
          right: g.endTs ?? lastTs,
          top: Number(g.upperPrice),
          bottom: Number(g.lowerPrice),
          extend: g.endTs ? "none" : "right",
          bgColor: `${color}26`,
          borderColor: color,
          borderWidth: 1,
          borderStyle: g.kind === "confluence_band" ? "dashed" : "solid",
          text: overlay.title,
          textColor: color,
          textSize: "tiny",
          hAlign: isWallZone ? "right" : "left",
          vAlign: "top",
          wrap: false,
          fontFamily: "monospace",
          bold: false,
          italic: false,
          overlay: true,
        });
        break;
      }
      case "trendline": {
        lines.push({
          id: overlay.overlayId,
          paneId: "price",
          xloc: "bar_time",
          x1: g.start.ts,
          y1: Number(g.start.price),
          x2: g.end.ts,
          y2: Number(g.end.price),
          extend: g.extendRight ? "right" : "none",
          color,
          invisible: false,
          width: 2,
          style: "solid",
          arrowLeft: false,
          arrowRight: false,
          overlay: true,
        });
        break;
      }
      case "channel": {
        lines.push(
          {
            id: `${overlay.overlayId}:upper`,
            paneId: "price",
            xloc: "bar_time",
            x1: g.upperStart.ts,
            y1: Number(g.upperStart.price),
            x2: g.upperEnd.ts,
            y2: Number(g.upperEnd.price),
            extend: g.extendRight ? "right" : "none",
            color,
            invisible: false,
            width: 1.5,
            style: "solid",
            arrowLeft: false,
            arrowRight: false,
            overlay: true,
          },
          {
            id: `${overlay.overlayId}:lower`,
            paneId: "price",
            xloc: "bar_time",
            x1: g.lowerStart.ts,
            y1: Number(g.lowerStart.price),
            x2: g.lowerEnd.ts,
            y2: Number(g.lowerEnd.price),
            extend: g.extendRight ? "right" : "none",
            color,
            invisible: false,
            width: 1.5,
            style: "solid",
            arrowLeft: false,
            arrowRight: false,
            overlay: true,
          },
        );
        break;
      }
      case "annotation": {
        const isTriggerMarker = overlay.overlayId.startsWith("replay-trigger:");
        const isShortAnnotation = /\bSHORT\b/i.test(g.text);
        labels.push({
          id: overlay.overlayId,
          paneId: "price",
          xloc: "bar_time",
          x: g.anchor.ts,
          y: Number(g.anchor.price),
          yloc: "price",
          text: g.text,
          style: isShortAnnotation ? "label_down" : "label_up",
          color: isTriggerMarker ? "#f59e0b" : color,
          textColor: isTriggerMarker ? "#0f172a" : "#ffffff",
          size: isTriggerMarker ? "small" : "tiny",
          textAlign: "left",
          fontFamily: "default",
          overlay: true,
        });
        break;
      }
      case "drawing":
        break;
    }
  }

  return {
    id: instanceId,
    title: "Talaria Core",
    shorttitle: "Core",
    overlay: true,
    legend: false,
    paneHint: "price",
    paneId: "price",
    ...(series.length > 0 && sortedBarTimes.length > 0 ? { anchorTime: sortedBarTimes[0]! } : {}),
    inputs: [],
    inputValues: {},
    series,
    fills: [],
    backgrounds: [],
    priceLines,
    lines,
    boxes,
    labels,
  };
}

function buildCoreSubpaneIndicatorModel(
  data: ChartSurfaceData,
  pluginId: string,
  subpaneGroup: string | undefined,
  instanceId: string,
): IndicatorModel {
  const sortedBarTimes = getSortedUniqueBarTimes(data.bars);
  const series = buildPluginSeries(data, sortedBarTimes, "subpane", pluginId, subpaneGroup);
  const title = localizePluginSubpaneTitle(
    data.locale ?? "en",
    pluginId,
    subpaneGroup,
    pluginId,
  );
  return {
    id: instanceId,
    title,
    shorttitle: title,
    overlay: false,
    legend: true,
    paneHint: "new",
    paneId: "",
    ...(series.length > 0 && sortedBarTimes.length > 0 ? { anchorTime: sortedBarTimes[0]! } : {}),
    inputs: [],
    inputValues: {},
    series,
    fills: [],
    backgrounds: [],
    priceLines: [],
    lines: [],
    boxes: [],
    labels: [],
  };
}

function canMountVela(): boolean {
  if (typeof document === "undefined" || typeof ResizeObserver === "undefined") {
    return false;
  }
  if (typeof navigator !== "undefined" && navigator.userAgent.includes("jsdom")) {
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    const ctx2d = canvas.getContext("2d");
    const ctxGl = canvas.getContext("webgl2");
    return ctx2d !== null || ctxGl !== null;
  } catch {
    return false;
  }
}

/**
 * Thin adapter wrapping `@luxalgo/vela@0.10.17` (`Vela`) with a graceful SVG/DOM fallback.
 * Strictly renders bars, core-computed indicator series, and single-layer `ChartOverlay`s
 * pushed from `DeterministicCore` via `PermissionGateway` — performs zero technical analysis
 * calculations in the frontend.
 */
export class ChartSurfaceAdapter {
  private readonly root: HTMLElement;
  private readonly wrapperEl: HTMLDivElement;
  private readonly hostEl: HTMLDivElement;
  private readonly attributionEl: HTMLDivElement;
  private readonly enginePrefixEl: HTMLSpanElement;

  private readonly canMountVelaFn: () => boolean;
  private readonly createVelaFn: (
    container: HTMLElement,
    options: VelaOptions,
    deps: VelaDeps,
  ) => Vela;
  private readonly convertBarsFn: (bars: readonly BarRecord[]) => OHLCV[];

  private data: ChartSurfaceData;
  private mode: "vela" | "fallback" = "fallback";
  private velaChart: Vela | null = null;
  private readonly sessionBySource = new Map<
    string,
    { readonly instanceId: string; readonly handlers: ExecutionHandlers }
  >();
  private priceHandle: IndicatorHandle | null = null;
  private volumeHandle: IndicatorHandle | null = null;
  private readonly subpaneHandles = new Map<string, IndicatorHandle>();
  private readonly mountedSeriesSignatureBySource = new Map<string, string>();
  private sourceRevisionCounter = 0;
  private currentMarketIdentity = "";
  private cachedInputBars: readonly BarRecord[] | null = null;
  private cachedInputBarsLength = -1;
  private cachedInputFirstBar: BarRecord | undefined = undefined;
  private cachedInputLastBar: BarRecord | undefined = undefined;
  private latestVelaBars: OHLCV[] = [];
  private latestBarPriceBounds: BarPriceBounds | null = null;
  private syncedVelaBars: OHLCV[] = [];
  private liveBarListener: ((bar: OHLCV) => void) | null = null;
  private viewportUnsub: (() => void) | null = null;
  private crosshairUnsub: (() => void) | null = null;
  private loadStartUnsub: (() => void) | null = null;
  private loadEndUnsub: (() => void) | null = null;
  private draftUnsub: (() => void) | null = null;
  private configChangedUnsub: (() => void) | null = null;
  private indicatorVisibilityUnsub: (() => void) | null = null;
  private indicatorRemovedUnsub: (() => void) | null = null;
  private readonly crosshairListeners = new Set<(event: ChartCrosshairMoveEvent) => void>();
  private readonly viewportListeners = new Set<(range: VisibleRange) => void>();
  private readonly marketLoadedListeners = new Set<() => void>();
  private readonly draftListeners = new Set<(doc: SerializedDrawing | null) => void>();
  private readonly priceScaleModeListeners = new Set<(mode: ChartPriceScaleMode) => void>();
  private readonly showVolumeListeners = new Set<(visible: boolean) => void>();
  private applyingExternalCrosshair = false;
  private applyingExternalViewport = false;
  private applyingPriceScaleMode = false;
  private applyingVolumeVisibility = false;
  private isMarketLoading = false;
  private lastRequestedOldestTs: number | null = null;
  private lastRequestedMarketIdentity = "";
  private lastVisibleRange: VisibleRange | null = null;
  private pendingVisibleRange: VisibleRange | null = null;
  private destroyed = false;
  private readonly drawingBridge: DrawingBridge;

  constructor(
    container: HTMLElement,
    initialData: ChartSurfaceData,
    options?: ChartSurfaceAdapterOptions,
  ) {
    this.canMountVelaFn = options?.canMountVela ?? canMountVela;
    this.createVelaFn =
      options?.createVela ?? ((el, opts, deps) => new Vela(el, opts, deps));
    this.convertBarsFn = options?.convertBars ?? toVelaBars;
    this.root = container;
    this.data = initialData;
    this.drawingBridge = new DrawingBridge(
      this.getDrawingBridgeContext(initialData),
      initialData.drawingCallbacks,
    );
    const t = getWorkbenchMessages(initialData.locale ?? "en");

    this.wrapperEl = document.createElement("div");
    this.wrapperEl.className = "talaria-chart-surface";
    this.wrapperEl.dataset.theme = initialData.theme;
    this.wrapperEl.dataset.priceScaleMode = initialData.priceScaleMode ?? "linear";
    this.wrapperEl.dataset.showVolume = String(Boolean(initialData.showVolume));
    this.wrapperEl.style.position = "relative";
    this.wrapperEl.style.width = "100%";
    this.wrapperEl.style.height = "100%";
    this.wrapperEl.style.display = "flex";
    this.wrapperEl.style.flexDirection = "column";
    this.wrapperEl.style.minHeight = "260px";

    this.hostEl = document.createElement("div");
    this.hostEl.className = "talaria-chart-host";
    this.hostEl.style.flex = "1 1 auto";
    this.hostEl.style.minHeight = "220px";
    this.hostEl.style.position = "relative";
    this.hostEl.style.overflow = "hidden";

    this.attributionEl = document.createElement("div");
    this.attributionEl.className = "talaria-vela-attribution";
    this.attributionEl.dataset.testid = "vela-attribution";
    this.attributionEl.style.display = "flex";
    this.attributionEl.style.alignItems = "center";
    this.attributionEl.style.justifyContent = "space-between";
    this.attributionEl.style.height = "26px";
    this.attributionEl.style.minHeight = "26px";
    this.attributionEl.style.padding = "0 10px";
    this.attributionEl.style.fontSize = "11px";
    this.attributionEl.style.whiteSpace = "nowrap";
    this.attributionEl.style.borderTop = "1px solid var(--talaria-border, rgba(148, 163, 184, 0.25))";

    const leftSpan = document.createElement("span");
    leftSpan.className = "talaria-chart-meta";
    const rightSpan = document.createElement("span");
    this.enginePrefixEl = document.createElement("span");
    this.enginePrefixEl.className = "talaria-chart-engine-prefix";
    this.enginePrefixEl.textContent = t.chartEnginePrefix;
    const velaLink = document.createElement("a");
    velaLink.href = "https://velacharts.dev";
    velaLink.target = "_blank";
    velaLink.rel = "noreferrer";
    velaLink.textContent = "Vela";
    velaLink.style.fontWeight = "600";
    velaLink.style.textDecoration = "underline";
    rightSpan.append(this.enginePrefixEl, velaLink);

    this.attributionEl.append(leftSpan, rightSpan);
    this.wrapperEl.append(this.hostEl, this.attributionEl);
    this.root.appendChild(this.wrapperEl);

    this.initializeChart();
  }

  private getDrawingBridgeContext(data: ChartSurfaceData = this.data): DrawingBridgeContext {
    let fallbackEndTs: number | undefined;
    for (const bar of data.bars) {
      if (fallbackEndTs === undefined || bar.tsEvent > fallbackEndTs) {
        fallbackEndTs = bar.tsEvent;
      }
    }
    return {
      instrumentId: data.instrumentId,
      priceTick: data.priceTick,
      priceScale: data.priceScale,
      fallbackEndTs,
      priceScaleMode: data.priceScaleMode,
    };
  }

  private buildMarketIdentity(instrumentId: string, timeframe: Timeframe): string {
    return `${instrumentId}:${timeframe}`;
  }

  private flushPendingTailBars(): boolean {
    if (!this.liveBarListener) return false;
    const diff = diffVelaBars(this.syncedVelaBars, this.latestVelaBars);
    if (diff.kind !== "tail") return false;
    this.syncedVelaBars = cloneOhlcvBars(this.latestVelaBars);
    for (const bar of diff.bars) {
      this.liveBarListener({ ...bar });
    }
    return true;
  }

  private cleanupVelaSubscriptions(): void {
    this.viewportUnsub?.();
    this.viewportUnsub = null;
    this.crosshairUnsub?.();
    this.crosshairUnsub = null;
    this.loadStartUnsub?.();
    this.loadStartUnsub = null;
    this.loadEndUnsub?.();
    this.loadEndUnsub = null;
    this.draftUnsub?.();
    this.draftUnsub = null;
    this.configChangedUnsub?.();
    this.configChangedUnsub = null;
    this.indicatorVisibilityUnsub?.();
    this.indicatorVisibilityUnsub = null;
    this.indicatorRemovedUnsub?.();
    this.indicatorRemovedUnsub = null;
  }

  private teardownVelaInstance(): void {
    this.drawingBridge.detach();
    this.liveBarListener = null;
    this.syncedVelaBars = [];
    this.currentMarketIdentity = "";
    this.lastRequestedOldestTs = null;
    this.lastRequestedMarketIdentity = "";
    this.isMarketLoading = false;
    this.pendingVisibleRange = null;
    this.cleanupVelaSubscriptions();
    if (this.priceHandle) {
      try {
        this.priceHandle.remove();
      } catch {
        // Ignore removal failure during teardown
      }
      this.priceHandle = null;
    }
    this.volumeHandle = null;
    for (const handle of this.subpaneHandles.values()) {
      try {
        handle.remove();
      } catch {
        // Ignore removal failure during teardown
      }
    }
    this.subpaneHandles.clear();
    this.mountedSeriesSignatureBySource.clear();
    this.sessionBySource.clear();
    if (this.velaChart) {
      try {
        this.velaChart.destroy();
      } catch {
        // Ignore cleanup failure during teardown
      }
      this.velaChart = null;
    }
    this.hostEl.innerHTML = "";
  }

  private handleViewportChanged(range: VisibleRange): void {
    if (this.data.readOnly || !this.data.onNeedOlderBars || this.syncedVelaBars.length === 0) {
      return;
    }
    const oldestTs = this.syncedVelaBars[0]!.time;
    const tfMs = TIMEFRAME_MS_MAP[this.data.timeframe] ?? 60_000;
    const span = Math.max(range.to - range.from, tfMs);
    const thresholdTs = oldestTs + Math.max(tfMs * 25, span * 0.25);
    if (range.from > thresholdTs) {
      return;
    }
    if (
      this.lastRequestedMarketIdentity === this.currentMarketIdentity &&
      this.lastRequestedOldestTs === oldestTs
    ) {
      return;
    }
    this.lastRequestedMarketIdentity = this.currentMarketIdentity;
    this.lastRequestedOldestTs = oldestTs;
    this.data.onNeedOlderBars(oldestTs);
  }

  private getOrConvertVelaBars(bars: readonly BarRecord[]): OHLCV[] {
    const firstBar = bars[0];
    const lastBar = bars.length > 0 ? bars[bars.length - 1] : undefined;
    if (
      this.cachedInputBars === bars &&
      this.cachedInputBarsLength === bars.length &&
      this.cachedInputFirstBar === firstBar &&
      this.cachedInputLastBar === lastBar
    ) {
      return this.latestVelaBars;
    }
    const converted = this.convertBarsFn(bars);
    this.cachedInputBars = bars;
    this.cachedInputBarsLength = bars.length;
    this.cachedInputFirstBar = firstBar;
    this.cachedInputLastBar = lastBar;
    this.latestVelaBars = converted;
    this.latestBarPriceBounds = computeBarPriceBounds(converted);
    return converted;
  }

  private initializeChart(): void {
    const ohlcvBars = this.getOrConvertVelaBars(this.data.bars);

    // Vela treats `data: []` as an unresolved remote market and blocks in `whenResolvable()`.
    // Defer mounting Vela until at least one bar is present, and render the clean empty fallback meanwhile.
    if (this.canMountVelaFn() && ohlcvBars.length > 0) {
      try {
        this.hostEl.innerHTML = "";
        this.syncedVelaBars = [];
        this.liveBarListener = null;
        this.lastRequestedOldestTs = null;
        this.currentMarketIdentity = this.buildMarketIdentity(
          this.data.instrumentId,
          this.data.timeframe,
        );
        this.lastRequestedMarketIdentity = this.currentMarketIdentity;

        const dataFeed: MarketDataFeed = {
          load: async () => {
            const snapshot = cloneOhlcvBars(this.latestVelaBars);
            this.syncedVelaBars = cloneOhlcvBars(snapshot);
            return snapshot;
          },
          loadRange: async (_cfg, range) => {
            const toBound = range.to ?? Number.MAX_SAFE_INTEGER;
            const fromBound = range.from ?? Number.NEGATIVE_INFINITY;
            const filtered = this.latestVelaBars.filter(
              (b) => b.time >= fromBound && b.time <= toBound,
            );
            const limit = range.limit ?? filtered.length;
            const chunk =
              limit < filtered.length ? filtered.slice(filtered.length - limit) : filtered;
            const currentOldest = this.syncedVelaBars[0]?.time;
            if (currentOldest === undefined) {
              this.syncedVelaBars = cloneOhlcvBars(chunk);
            } else {
              const older = chunk.filter((b) => b.time < currentOldest);
              if (older.length > 0) {
                this.syncedVelaBars = [...cloneOhlcvBars(older), ...this.syncedVelaBars];
              }
            }
            queueMicrotask(() => {
              this.flushPendingTailBars();
            });
            return cloneOhlcvBars(chunk);
          },
          subscribe: (_cfg, onBar) => {
            this.liveBarListener = onBar;
            this.flushPendingTailBars();
            return () => {
              if (this.liveBarListener === onBar) {
                this.liveBarListener = null;
              }
            };
          },
          destroy: () => {
            this.liveBarListener = null;
          },
        };

        const chart = this.createVelaFn(
          this.hostEl,
          {
            symbol: this.data.instrumentId,
            timeframe: this.data.timeframe,
            bars: ohlcvBars.length,
            live: true,
            theme: this.data.theme,
            logScale: (this.data.priceScaleMode ?? "linear") === "log",
            volume: false,
            drawings: { toolbar: false, clearOnSymbolChange: true },
            animations: false,
            nativeBackend: "auto",
            height: "100%",
            formatters: {
              price: (value, ctx) =>
                formatChartPriceWithCompactFallback(value, ctx, this.latestBarPriceBounds),
            },
          },
          { dataFeed },
        );
        this.isMarketLoading = true;

        const passthroughEngine: ScriptingEngine = {
          language: "talaria-core",
          capabilities: {
            streaming: true,
            visibleRange: false,
            inputs: false,
          },
          prepare: async (source, instanceId) => {
            const parsed = parseIndicatorSource(source);
            return {
              language: "talaria-core",
              inputs: [],
              meta: {
                title:
                  parsed.kind === "subpane"
                    ? localizePluginSubpaneTitle(
                        this.data.locale ?? "en",
                        parsed.pluginId,
                        parsed.subpaneGroup,
                        parsed.pluginId,
                      )
                    : "Talaria Core",
                overlay: parsed.kind === "price",
              },
              reactsToViewport: false,
              token: { instanceId, logicalKey: parsed.logicalKey },
            };
          },
          execute: (req, handlers) => {
            const preparedMeta = req.prepared.token as {
              instanceId: string;
              logicalKey: string;
            };
            this.sessionBySource.set(preparedMeta.logicalKey, {
              instanceId: preparedMeta.instanceId,
              handlers,
            });
            this.emitForLogicalSource(
              preparedMeta.logicalKey,
              preparedMeta.instanceId,
              handlers,
              true,
            );
            return {
              stop: () => {
                const current = this.sessionBySource.get(preparedMeta.logicalKey);
                if (current?.handlers === handlers) {
                  this.sessionBySource.delete(preparedMeta.logicalKey);
                }
              },
              update: () => {
                this.emitForLogicalSource(
                  preparedMeta.logicalKey,
                  preparedMeta.instanceId,
                  handlers,
                  false,
                );
              },
              setVisibleRange: () => {},
              notifyBars: () => {
                this.emitForLogicalSource(
                  preparedMeta.logicalKey,
                  preparedMeta.instanceId,
                  handlers,
                  false,
                );
              },
            };
          },
        };

        chart.registerEngine("talaria-core", passthroughEngine);
        this.priceHandle = chart.addIndicator("price", { language: "talaria-core" });
        this.loadStartUnsub = chart.on("load:start", () => {
          this.isMarketLoading = true;
        });
        this.loadEndUnsub = chart.on("load:end", () => {
          this.isMarketLoading = false;
          const hadPendingRange = this.pendingVisibleRange !== null;
          if (this.pendingVisibleRange !== null) {
            const pendingRange = this.pendingVisibleRange;
            this.pendingVisibleRange = null;
            this.setVisibleRange(pendingRange);
          }
          if (!hadPendingRange) {
            for (const listener of this.marketLoadedListeners) {
              listener();
            }
          }
        });
        this.crosshairUnsub = chart.renderer.onCrosshairMove((event) => {
          if (this.applyingExternalCrosshair) return;
          const payload: ChartCrosshairMoveEvent = {
            time: event.time,
            price: event.paneKind === "price" ? event.price : null,
          };
          for (const listener of this.crosshairListeners) {
            listener(payload);
          }
        });
        this.viewportUnsub = chart.on("viewport:changed", (range) => {
          this.handleViewportChanged(range);
          if (!this.applyingExternalViewport && !this.isMarketLoading) {
            for (const listener of this.viewportListeners) {
              listener(range);
            }
          }
        });
        this.draftUnsub = chart.on("drawing:draft", ({ doc }) => {
          for (const listener of this.draftListeners) {
            listener(doc);
          }
        });
        this.configChangedUnsub =
          typeof chart.renderer.onConfigChanged === "function"
            ? chart.renderer.onConfigChanged(() => {
                if (this.applyingPriceScaleMode || !this.velaChart) return;
                const currentLog = this.velaChart.renderer.get("logScale");
                if (typeof currentLog !== "boolean") return;
                const nextMode: ChartPriceScaleMode = currentLog ? "log" : "linear";
                const activeMode: ChartPriceScaleMode = this.data.priceScaleMode ?? "linear";
                if (nextMode !== activeMode) {
                  for (const listener of this.priceScaleModeListeners) {
                    listener(nextMode);
                  }
                }
              })
            : null;
        this.indicatorVisibilityUnsub = chart.on("indicator:visibility", ({ id, visible }) => {
          if (this.applyingVolumeVisibility) return;
          if (this.volumeHandle && this.volumeHandle.id === id) {
            const current = Boolean(this.data.showVolume);
            if (visible !== current) {
              for (const listener of this.showVolumeListeners) {
                listener(visible);
              }
            }
          }
        });
        this.indicatorRemovedUnsub = chart.on("indicator:removed", ({ id }) => {
          if (this.volumeHandle && this.volumeHandle.id === id) {
            this.volumeHandle = null;
            if (!this.applyingVolumeVisibility && Boolean(this.data.showVolume)) {
              for (const listener of this.showVolumeListeners) {
                listener(false);
              }
            }
          }
        });
        this.velaChart = chart;
        this.drawingBridge.setReadOnly(Boolean(this.data.readOnly));
        this.drawingBridge.attach(chart, this.getDrawingBridgeContext(this.data));
        this.drawingBridge.syncOverlays(
          this.data.readOnly ? [] : this.data.overlays,
          this.getDrawingBridgeContext(this.data),
        );
        if (!this.data.readOnly && this.data.selectedOverlayIds) {
          this.drawingBridge.syncSelection(this.data.selectedOverlayIds);
        }
        if (this.data.showVolume) {
          this.syncVelaVolumeIndicator(true);
        }
        this.syncSubpaneHandles();
        this.mode = "vela";
        this.hostEl.dataset.renderer = "vela";
        this.updateMetaLabel();
        return;
      } catch {
        this.liveBarListener = null;
        this.syncedVelaBars = [];
        this.currentMarketIdentity = "";
        this.lastRequestedOldestTs = null;
        this.lastRequestedMarketIdentity = "";
        this.isMarketLoading = false;
        this.pendingVisibleRange = null;
        this.cleanupVelaSubscriptions();
        this.priceHandle = null;
        this.volumeHandle = null;
        this.subpaneHandles.clear();
        this.mountedSeriesSignatureBySource.clear();
        this.sessionBySource.clear();
        if (this.velaChart) {
          try {
            this.velaChart.destroy();
          } catch {
            // Ignore cleanup failure after mount error
          }
          this.velaChart = null;
        }
        this.hostEl.innerHTML = "";
      }
    }

    this.mode = "fallback";
    this.hostEl.dataset.renderer = "fallback";
    this.renderFallback();
    this.updateMetaLabel();
  }

  private updateAttributionLocale(): void {
    const t = getWorkbenchMessages(this.data.locale ?? "en");
    this.enginePrefixEl.textContent = t.chartEnginePrefix;
  }

  private updateMetaLabel(): void {
    const meta = this.attributionEl.querySelector(".talaria-chart-meta");
    if (meta) {
      const activeCount = this.data.overlays.filter((o) => o.active).length;
      const t = getWorkbenchMessages(this.data.locale ?? "en");
      meta.textContent = t.chartMetaSummary(
        this.data.instrumentId,
        this.data.timeframe,
        this.data.bars.length,
        activeCount,
      );
    }
  }

  private syncSubpaneHandles(): void {
    if (!this.velaChart) return;
    const activeSubpanes = new Set(getActiveSubpaneSpecs(this.data).map((spec) => spec.key));

    for (const [subpaneKey, handle] of this.subpaneHandles.entries()) {
      if (!activeSubpanes.has(subpaneKey)) {
        try {
          handle.remove();
        } catch {
          // Ignore removal failure
        }
        this.subpaneHandles.delete(subpaneKey);
        this.mountedSeriesSignatureBySource.delete(`subpane:${subpaneKey}`);
        this.sessionBySource.delete(`subpane:${subpaneKey}`);
      }
    }

    for (const subpaneKey of activeSubpanes) {
      if (!this.subpaneHandles.has(subpaneKey)) {
        const handle = this.velaChart.addIndicator(`subpane:${subpaneKey}`, {
          language: "talaria-core",
        });
        this.subpaneHandles.set(subpaneKey, handle);
      }
    }
  }

  private emitForLogicalSource(
    logicalKey: string,
    instanceId: string,
    handlers: ExecutionHandlers,
    isInitialExecute: boolean,
  ): void {
    const parsed = parseIndicatorSource(logicalKey);
    const model =
      parsed.kind === "price"
        ? buildCorePriceIndicatorModel(this.data, instanceId)
        : buildCoreSubpaneIndicatorModel(
            this.data,
            parsed.pluginId,
            parsed.subpaneGroup,
            instanceId,
          );
    const nextSig = buildSeriesStructureSignature(model.series);

    if (!isInitialExecute) {
      const prevSig = this.mountedSeriesSignatureBySource.get(parsed.logicalKey);
      if (prevSig !== undefined && prevSig !== nextSig) {
        const handle =
          parsed.kind === "price"
            ? this.priceHandle
            : this.subpaneHandles.get(parsed.key);
        if (handle) {
          this.mountedSeriesSignatureBySource.set(parsed.logicalKey, nextSig);
          void handle.updateCode(
            `${parsed.logicalKey}#${++this.sourceRevisionCounter}`,
          );
          return;
        }
      }
    }

    this.mountedSeriesSignatureBySource.set(parsed.logicalKey, nextSig);
    handlers.onModel(model);
  }

  private emitAllVelaModels(): void {
    for (const [logicalKey, session] of this.sessionBySource.entries()) {
      this.emitForLogicalSource(logicalKey, session.instanceId, session.handlers, false);
    }
  }

  private applyVelaPriceScaleMode(mode: ChartPriceScaleMode): void {
    if (!this.velaChart) return;
    const isLog = mode === "log";
    this.applyingPriceScaleMode = true;
    try {
      if (this.velaChart.renderer.supports("logScale")) {
        this.velaChart.renderer.set("logScale", { pane: "price", value: isLog });
      } else if (typeof this.velaChart.renderer.applyConfig === "function") {
        this.velaChart.renderer.applyConfig({
          priceScale: { mode: "price", log: isLog },
        });
      }
    } finally {
      this.applyingPriceScaleMode = false;
    }
  }

  onPriceScaleModeChanged(listener: (mode: ChartPriceScaleMode) => void): () => void {
    this.priceScaleModeListeners.add(listener);
    return () => {
      this.priceScaleModeListeners.delete(listener);
    };
  }

  onShowVolumeChanged(listener: (visible: boolean) => void): () => void {
    this.showVolumeListeners.add(listener);
    return () => {
      this.showVolumeListeners.delete(listener);
    };
  }

  private syncVelaVolumeIndicator(showVolume: boolean): void {
    if (!this.velaChart) return;
    this.applyingVolumeVisibility = true;
    try {
      if (showVolume) {
        if (this.volumeHandle) {
          this.volumeHandle.setVisible(true);
        } else if (typeof this.velaChart.addNativeIndicator === "function") {
          this.volumeHandle = this.velaChart.addNativeIndicator("volume");
        }
      } else if (this.volumeHandle) {
        const handle = this.volumeHandle;
        this.volumeHandle = null;
        try {
          handle.remove();
        } catch {
          // Ignore removal failure during teardown or toggle
        }
      }
    } finally {
      this.applyingVolumeVisibility = false;
    }
  }

  update(nextData: ChartSurfaceData): void {
    if (this.destroyed) return;
    const prevInstrumentId = this.data.instrumentId;
    const prevTheme = this.data.theme;
    const prevPriceScaleMode: ChartPriceScaleMode = this.data.priceScaleMode ?? "linear";
    const nextPriceScaleMode: ChartPriceScaleMode = nextData.priceScaleMode ?? "linear";
    const prevShowVolume = Boolean(this.data.showVolume);
    const nextShowVolume = Boolean(nextData.showVolume);
    const prevLocale = this.data.locale ?? "en";
    const nextLocale = nextData.locale ?? "en";
    this.data = nextData;
    if (nextData.drawingCallbacks) {
      this.drawingBridge.setCallbacks(nextData.drawingCallbacks);
    }
    this.wrapperEl.dataset.theme = nextData.theme;
    this.wrapperEl.dataset.priceScaleMode = nextPriceScaleMode;
    this.wrapperEl.dataset.showVolume = String(nextShowVolume);
    if (prevLocale !== nextLocale) {
      this.updateAttributionLocale();
    }

    const ohlcvBars = this.getOrConvertVelaBars(nextData.bars);
    if (ohlcvBars.length === 0) {
      if (this.velaChart) {
        this.teardownVelaInstance();
      } else {
        this.liveBarListener = null;
        this.syncedVelaBars = [];
        this.currentMarketIdentity = "";
      }
      this.mode = "fallback";
      this.hostEl.dataset.renderer = "fallback";
      this.renderFallback();
      this.updateMetaLabel();
      return;
    }

    if (!this.velaChart && this.canMountVelaFn()) {
      this.initializeChart();
      return;
    }

    if (this.mode === "vela" && this.velaChart) {
      if (prevTheme !== nextData.theme) {
        this.velaChart.setTheme(nextData.theme);
      }
      if (prevPriceScaleMode !== nextPriceScaleMode) {
        this.applyVelaPriceScaleMode(nextPriceScaleMode);
      }
      if (prevShowVolume !== nextShowVolume) {
        this.syncVelaVolumeIndicator(nextShowVolume);
      }
      this.syncSubpaneHandles();
      const nextMarketIdentity = this.buildMarketIdentity(
        nextData.instrumentId,
        nextData.timeframe,
      );
      if (nextMarketIdentity !== this.currentMarketIdentity) {
        this.currentMarketIdentity = nextMarketIdentity;
        this.lastRequestedOldestTs = null;
        this.lastRequestedMarketIdentity = nextMarketIdentity;
        this.liveBarListener = null;
        this.syncedVelaBars = [];
        this.pendingVisibleRange = null;
        if (nextData.instrumentId !== prevInstrumentId) {
          this.velaChart.drawings.setExternalGhost(null);
          this.drawingBridge.onInstrumentChanged(nextData.instrumentId);
        }
        this.isMarketLoading = true;
        void this.velaChart
          .setMarket({
            symbol: nextData.instrumentId,
            timeframe: nextData.timeframe,
            bars: ohlcvBars.length,
            force: true,
          })
          .catch(() => {
            this.isMarketLoading = false;
          });
      } else if (this.syncedVelaBars.length === 0 && !this.liveBarListener) {
        // Initial load or setMarket is still in flight; dataFeed.load() will read latestVelaBars.
      } else {
        const diff = diffVelaBars(this.syncedVelaBars, ohlcvBars);
        if (diff.kind === "unchanged") {
          this.emitAllVelaModels();
        } else if (diff.kind === "tail") {
          if (this.liveBarListener) {
            this.flushPendingTailBars();
          }
        } else if (diff.kind === "prepend") {
          this.isMarketLoading = true;
          void this.velaChart
            .setMarket({
              bars: this.syncedVelaBars.length + diff.prependedCount,
            })
            .catch(() => {
              this.isMarketLoading = false;
            });
        } else {
          const prevLastTime = this.syncedVelaBars[this.syncedVelaBars.length - 1]?.time;
          const currentRange = this.velaChart.getVisibleRange();
          const preservedVisibleRange =
            currentRange !== null && prevLastTime !== undefined && currentRange.to < prevLastTime
              ? currentRange
              : undefined;
          this.liveBarListener = null;
          this.syncedVelaBars = [];
          this.isMarketLoading = true;
          void this.velaChart
            .setMarket({
              symbol: nextData.instrumentId,
              timeframe: nextData.timeframe,
              bars: ohlcvBars.length,
              force: true,
              ...(preservedVisibleRange ? { visibleRange: preservedVisibleRange } : {}),
            })
            .catch(() => {
              this.isMarketLoading = false;
            });
        }
      }
      this.drawingBridge.setReadOnly(Boolean(nextData.readOnly));
      this.drawingBridge.syncOverlays(
        nextData.readOnly ? [] : nextData.overlays,
        this.getDrawingBridgeContext(nextData),
      );
      if (nextData.readOnly) {
        this.drawingBridge.syncSelection([]);
      } else if (nextData.selectedOverlayIds !== undefined) {
        this.drawingBridge.syncSelection(nextData.selectedOverlayIds);
      }
    } else {
      this.renderFallback();
    }

    this.updateMetaLabel();
  }

  resize(): void {
    if (this.destroyed) return;
    if (this.mode === "vela" && this.velaChart) {
      this.velaChart.resize();
    }
  }

  getDrawingBridge(): DrawingBridge {
    return this.drawingBridge;
  }

  focusChart(): void {
    if (this.destroyed) return;
    const focusable = this.hostEl.querySelector<HTMLElement>("[tabindex]");
    if (focusable) {
      focusable.focus({ preventScroll: true });
      return;
    }
    this.hostEl.tabIndex = -1;
    this.hostEl.focus({ preventScroll: true });
  }

  onCrosshairMove(listener: (event: ChartCrosshairMoveEvent) => void): () => void {
    this.crosshairListeners.add(listener);
    return () => {
      this.crosshairListeners.delete(listener);
    };
  }

  onViewportChanged(listener: (range: VisibleRange) => void): () => void {
    this.viewportListeners.add(listener);
    return () => {
      this.viewportListeners.delete(listener);
    };
  }

  onMarketLoaded(listener: () => void): () => void {
    this.marketLoadedListeners.add(listener);
    return () => {
      this.marketLoadedListeners.delete(listener);
    };
  }

  onDrawingDraft(listener: (doc: SerializedDrawing | null) => void): () => void {
    this.draftListeners.add(listener);
    return () => {
      this.draftListeners.delete(listener);
    };
  }

  setExternalGhost(doc: SerializedDrawing | null): void {
    if (this.destroyed || this.mode !== "vela" || !this.velaChart) {
      return;
    }
    this.velaChart.drawings.setExternalGhost(doc);
  }

  setExternalCrosshair(time: number | null, price: number | null = null): void {
    if (this.destroyed || this.mode !== "vela" || !this.velaChart) {
      return;
    }
    this.applyingExternalCrosshair = true;
    try {
      this.velaChart.renderer.setExternalCrosshair(time, price);
    } finally {
      this.applyingExternalCrosshair = false;
    }
  }

  getVisibleRange(): VisibleRange | null {
    if (this.destroyed) {
      return null;
    }
    if (this.mode === "vela" && this.velaChart) {
      return this.velaChart.getVisibleRange();
    }
    return this.lastVisibleRange;
  }

  setVisibleRange(range: VisibleRange): void {
    if (this.destroyed) {
      return;
    }
    this.lastVisibleRange = { ...range };
    this.hostEl.dataset.visibleFrom = String(range.from);
    this.hostEl.dataset.visibleTo = String(range.to);
    if (this.mode === "vela" && this.velaChart) {
      if (this.isMarketLoading) {
        this.pendingVisibleRange = { ...range };
        return;
      }
      this.applyingExternalViewport = true;
      try {
        this.velaChart.setVisibleRange(range);
      } finally {
        this.applyingExternalViewport = false;
      }
    }
    // Ensure older history loading triggers when synced past loaded bars even if clamped
    this.handleViewportChanged(range);
  }

  getMode(): "vela" | "fallback" {
    return this.mode;
  }

  getRenderedSnapshot(): ChartRenderedSnapshot {
    return {
      mode: this.mode,
      instrumentId: this.data.instrumentId,
      timeframe: this.data.timeframe,
      barCount: this.data.bars.length,
      seriesKeys: extractSeriesKeys(this.data.seriesByPlugin),
      overlayIds: this.data.overlays.filter((o) => o.active).map((o) => o.overlayId),
      theme: this.data.theme,
      priceScaleMode: this.data.priceScaleMode ?? "linear",
      showVolume: Boolean(this.data.showVolume),
    };
  }

  private renderFallback(): void {
    const bars = [...this.data.bars].sort((a, b) => a.tsEvent - b.tsEvent);
    const activeOverlays = this.data.overlays.filter((o) => o.active);
    const isDark = this.data.theme === "dark";
    const bg = isDark ? "#0f172a" : "#ffffff";
    const fg = isDark ? "#e2e8f0" : "#0f172a";
    const grid = isDark ? "rgba(148,163,184,0.16)" : "rgba(15,23,42,0.10)";

    const w = 800;
    const h = 320;
    const padX = 28;
    const padY = 24;

    const prices: number[] = [];
    for (const b of bars) {
      prices.push(Number(b.high), Number(b.low));
    }
    for (const ov of activeOverlays) {
      const g = ov.geometry;
      if (g.kind === "key_level") prices.push(Number(g.price));
      if (g.kind === "zone" || g.kind === "confluence_band") {
        prices.push(Number(g.upperPrice), Number(g.lowerPrice));
      }
      if (g.kind === "trendline") prices.push(Number(g.start.price), Number(g.end.price));
      if (g.kind === "annotation") prices.push(Number(g.anchor.price));
      if (g.kind === "drawing") {
        for (const a of g.anchors) {
          prices.push(Number(a.price));
        }
      }
    }

    const priceScaleMode: ChartPriceScaleMode = this.data.priceScaleMode ?? "linear";
    const showVolume = Boolean(this.data.showVolume);
    const minP = prices.length > 0 ? Math.min(...prices) : 0;
    const maxP = prices.length > 0 ? Math.max(...prices) : 100;
    const spanP = maxP - minP || 1;
    const useLog = priceScaleMode === "log" && minP > 0 && maxP > 0;
    const logMinP = useLog ? Math.log(minP) : 0;
    const logSpanP = useLog ? Math.log(maxP) - logMinP || 1 : 1;
    const minTs = bars[0]?.tsEvent ?? 0;
    const maxTs = bars[bars.length - 1]?.tsEvent ?? minTs + 60_000;
    const spanTs = maxTs - minTs || 1;

    const xOfTs = (ts: number): number =>
      padX + ((ts - minTs) / spanTs) * (w - padX * 2);
    const yOfPrice = (p: number): number => {
      if (useLog) {
        const clamped = p > 0 ? p : minP;
        return h - padY - ((Math.log(clamped) - logMinP) / logSpanP) * (h - padY * 2);
      }
      return h - padY - ((p - minP) / spanP) * (h - padY * 2);
    };

    const svgNS = "http://www.w3.org/2000/svg";
    this.hostEl.innerHTML = "";

    const container = document.createElement("div");
    container.style.width = "100%";
    container.style.height = "100%";
    container.style.background = bg;
    container.style.color = fg;
    container.style.display = "flex";
    container.style.flexDirection = "column";

    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("data-testid", "chart-price-svg");
    svg.setAttribute("data-price-scale-mode", priceScaleMode);
    svg.setAttribute("data-show-volume", String(showVolume));
    svg.style.width = "100%";
    svg.style.flex = "1 1 auto";

    // Horizontal grid lines
    for (let i = 0; i <= 4; i += 1) {
      const y = padY + (i / 4) * (h - padY * 2);
      const line = document.createElementNS(svgNS, "line");
      line.setAttribute("x1", String(padX));
      line.setAttribute("x2", String(w - padX));
      line.setAttribute("y1", String(y));
      line.setAttribute("y2", String(y));
      line.setAttribute("stroke", grid);
      svg.appendChild(line);
    }

    // Bottom-anchored volume bars (drawn behind candles on independent scale)
    const candleW = Math.max(3, Math.min(12, (w - padX * 2) / Math.max(bars.length, 1) * 0.6));
    if (showVolume && bars.length > 0) {
      let maxVol = 0;
      for (const bar of bars) {
        const vol = Number(bar.volume);
        if (Number.isFinite(vol) && vol > maxVol) {
          maxVol = vol;
        }
      }
      if (maxVol > 0) {
        const volGroup = document.createElementNS(svgNS, "g");
        volGroup.setAttribute("data-testid", "chart-volume-bars");
        const maxVolHeight = (h - padY * 2) * 0.22;
        const baseY = h - padY;
        bars.forEach((bar, idx) => {
          const vol = Number(bar.volume);
          if (!Number.isFinite(vol) || vol <= 0) return;
          const x = bars.length > 1 ? xOfTs(bar.tsEvent) : w / 2;
          const open = Number(bar.open);
          const close = Number(bar.close);
          const color = close >= open ? "#10b981" : "#ef4444";
          const volH = Math.max(1.5, (vol / maxVol) * maxVolHeight);
          const volRect = document.createElementNS(svgNS, "rect");
          volRect.setAttribute("x", String(x - candleW / 2));
          volRect.setAttribute("y", String(baseY - volH));
          volRect.setAttribute("width", String(candleW));
          volRect.setAttribute("height", String(volH));
          volRect.setAttribute("fill", color);
          volRect.setAttribute("fill-opacity", "0.32");
          volRect.setAttribute("data-volume-bar-idx", String(idx));
          volGroup.appendChild(volRect);
        });
        svg.appendChild(volGroup);
      }
    }

    // Candlesticks
    bars.forEach((bar, idx) => {
      const x = bars.length > 1 ? xOfTs(bar.tsEvent) : w / 2;
      const open = Number(bar.open);
      const close = Number(bar.close);
      const high = Number(bar.high);
      const low = Number(bar.low);
      const bullish = close >= open;
      const color = bullish ? "#10b981" : "#ef4444";

      const wick = document.createElementNS(svgNS, "line");
      wick.setAttribute("x1", String(x));
      wick.setAttribute("x2", String(x));
      wick.setAttribute("y1", String(yOfPrice(high)));
      wick.setAttribute("y2", String(yOfPrice(low)));
      wick.setAttribute("stroke", color);
      wick.setAttribute("data-bar-idx", String(idx));
      svg.appendChild(wick);

      const top = yOfPrice(Math.max(open, close));
      const bot = yOfPrice(Math.min(open, close));
      const rect = document.createElementNS(svgNS, "rect");
      rect.setAttribute("x", String(x - candleW / 2));
      rect.setAttribute("y", String(top));
      rect.setAttribute("width", String(candleW));
      rect.setAttribute("height", String(Math.max(1.5, bot - top)));
      rect.setAttribute("fill", color);
      svg.appendChild(rect);
    });

    // Core-computed price-pane series polylines (subpane series render in dedicated subpanes below)
    let sIdx = 0;
    type FallbackSubpaneSeriesItem = {
      readonly field: string;
      readonly meta: PluginSeriesRenderMeta;
      readonly color: string;
      readonly values: ReadonlyArray<{ readonly tsEvent: number; readonly val: number }>;
    };
    const subpaneEntries: Array<{
      readonly key: string;
      readonly pluginId: string;
      readonly subpaneGroup?: string;
      readonly seriesList: FallbackSubpaneSeriesItem[];
    }> = [];
    const subpaneEntryByKey = new Map<string, (typeof subpaneEntries)[number]>();

    for (const [pluginId, points] of Object.entries(this.data.seriesByPlugin)) {
      const fields = new Set<string>();
      for (const pt of points) {
        for (const f of Object.keys(pt.values)) fields.add(f);
      }

      for (const field of fields) {
        const meta = resolveSeriesMeta(this.data, pluginId, field);
        const color = SERIES_PALETTE[sIdx % SERIES_PALETTE.length]!;
        sIdx += 1;

        if (meta.pane === "subpane") {
          const nonNullVals: Array<{ tsEvent: number; val: number }> = [];
          for (const pt of points) {
            const v = pt.values[field];
            if (v !== null && v !== undefined) {
              nonNullVals.push({ tsEvent: pt.tsEvent, val: Number(v) });
            }
          }
          if (nonNullVals.length > 0) {
            const subpaneGroup = meta.subpaneGroup || undefined;
            const key = buildSubpaneKey(pluginId, subpaneGroup);
            let entry = subpaneEntryByKey.get(key);
            if (!entry) {
              entry = {
                key,
                pluginId,
                ...(subpaneGroup !== undefined ? { subpaneGroup } : {}),
                seriesList: [],
              };
              subpaneEntryByKey.set(key, entry);
              subpaneEntries.push(entry);
            }
            entry.seriesList.push({ field, meta, color, values: nonNullVals });
          }
          continue;
        }

        const coords: string[] = [];
        for (const pt of points) {
          const v = pt.values[field];
          if (v !== null && v !== undefined) {
            coords.push(`${xOfTs(pt.tsEvent).toFixed(1)},${yOfPrice(Number(v)).toFixed(1)}`);
          }
        }
        if (coords.length > 0) {
          const poly = document.createElementNS(svgNS, "polyline");
          poly.setAttribute("fill", "none");
          poly.setAttribute("stroke", color);
          poly.setAttribute("stroke-width", "1.8");
          poly.setAttribute("points", coords.join(" "));
          poly.setAttribute("data-series", `${pluginId}:${field}`);
          svg.appendChild(poly);
        }
      }
    }

    // Overlays
    const selectedSet = new Set(this.data.selectedOverlayIds ?? []);
    if (!this.data.readOnly) {
      svg.addEventListener("click", (event) => {
        const targetEl = (event.target as Element | null)?.closest?.("[data-overlay-id]");
        const ovId = targetEl?.getAttribute("data-overlay-id") ?? null;
        this.data.drawingCallbacks?.onSelectionChanged?.(ovId ? [ovId] : []);
      });
    }
    for (const ov of activeOverlays) {
      const color = SOURCE_COLORS[ov.source];
      const isSelected = selectedSet.has(ov.overlayId);
      const g = ov.geometry;
      if (g.kind === "key_level") {
        const y = yOfPrice(Number(g.price));
        const line = document.createElementNS(svgNS, "line");
        line.setAttribute("x1", String(padX));
        line.setAttribute("x2", String(w - padX));
        line.setAttribute("y1", String(y));
        line.setAttribute("y2", String(y));
        line.setAttribute("stroke", color);
        line.setAttribute("stroke-width", isSelected ? "3" : "1.5");
        line.setAttribute("stroke-dasharray", ov.source === "HUMAN" ? "" : "4 3");
        line.setAttribute("data-overlay-id", ov.overlayId);
        if (isSelected) line.setAttribute("data-selected", "true");
        svg.appendChild(line);
      } else if (g.kind === "zone" || g.kind === "confluence_band") {
        const x1 = xOfTs(g.startTs);
        const x2 = g.endTs ? xOfTs(g.endTs) : w - padX;
        const yTop = yOfPrice(Number(g.upperPrice));
        const yBot = yOfPrice(Number(g.lowerPrice));
        const rect = document.createElementNS(svgNS, "rect");
        rect.setAttribute("x", String(Math.min(x1, x2)));
        rect.setAttribute("y", String(Math.min(yTop, yBot)));
        rect.setAttribute("width", String(Math.max(4, Math.abs(x2 - x1))));
        rect.setAttribute("height", String(Math.max(2, Math.abs(yBot - yTop))));
        rect.setAttribute("fill", `${color}33`);
        rect.setAttribute("stroke", color);
        if (isSelected) rect.setAttribute("stroke-width", "2.5");
        rect.setAttribute("data-overlay-id", ov.overlayId);
        if (isSelected) rect.setAttribute("data-selected", "true");
        svg.appendChild(rect);
      } else if (g.kind === "trendline") {
        const line = document.createElementNS(svgNS, "line");
        line.setAttribute("x1", String(xOfTs(g.start.ts)));
        line.setAttribute("y1", String(yOfPrice(Number(g.start.price))));
        line.setAttribute("x2", String(xOfTs(g.end.ts)));
        line.setAttribute("y2", String(yOfPrice(Number(g.end.price))));
        line.setAttribute("stroke", color);
        line.setAttribute("stroke-width", isSelected ? "3.2" : "1.8");
        line.setAttribute("data-overlay-id", ov.overlayId);
        if (isSelected) line.setAttribute("data-selected", "true");
        svg.appendChild(line);
      } else if (g.kind === "channel") {
        for (const seg of [
          [g.upperStart, g.upperEnd],
          [g.lowerStart, g.lowerEnd],
        ] as const) {
          const line = document.createElementNS(svgNS, "line");
          line.setAttribute("x1", String(xOfTs(seg[0].ts)));
          line.setAttribute("y1", String(yOfPrice(Number(seg[0].price))));
          line.setAttribute("x2", String(xOfTs(seg[1].ts)));
          line.setAttribute("y2", String(yOfPrice(Number(seg[1].price))));
          line.setAttribute("stroke", color);
          line.setAttribute("stroke-width", isSelected ? "2.8" : "1.4");
          line.setAttribute("data-overlay-id", ov.overlayId);
          if (isSelected) line.setAttribute("data-selected", "true");
          svg.appendChild(line);
        }
      } else if (g.kind === "annotation") {
        const isTriggerMarker = ov.overlayId.startsWith("replay-trigger:");
        const markerColor = isTriggerMarker ? "#f59e0b" : color;
        const ax = Math.max(padX, Math.min(w - padX, xOfTs(g.anchor.ts)));
        const ay = Math.max(padY, Math.min(h - padY, yOfPrice(Number(g.anchor.price))));
        const group = document.createElementNS(svgNS, "g");
        group.setAttribute("data-overlay-id", ov.overlayId);
        if (isTriggerMarker) group.setAttribute("data-replay-trigger", "true");
        if (isSelected) group.setAttribute("data-selected", "true");
        const r = isTriggerMarker ? 6 : 5;
        const marker = document.createElementNS(svgNS, "polygon");
        marker.setAttribute(
          "points",
          `${ax},${ay - r} ${ax + r},${ay} ${ax},${ay + r} ${ax - r},${ay}`,
        );
        marker.setAttribute("fill", markerColor);
        marker.setAttribute("stroke", "#ffffff");
        marker.setAttribute("stroke-width", isTriggerMarker ? "1.5" : "1");
        group.appendChild(marker);

        const label = document.createElementNS(svgNS, "text");
        label.setAttribute("x", String(Math.min(w - padX - 80, ax + 7)));
        label.setAttribute("y", String(Math.max(padY + 10, ay - 6)));
        label.setAttribute("fill", markerColor);
        label.setAttribute("font-size", isTriggerMarker ? "11" : "10");
        if (isTriggerMarker) label.setAttribute("font-weight", "700");
        label.setAttribute("font-family", "monospace");
        label.textContent = g.text;
        group.appendChild(label);
        svg.appendChild(group);
      } else if (g.kind === "drawing") {
        const strokeColor = g.style?.lineColor ?? color;
        if (g.anchors.length >= 2) {
          const poly = document.createElementNS(svgNS, "polyline");
          const pts = g.anchors
            .map((a) => `${xOfTs(a.ts)},${yOfPrice(Number(a.price))}`)
            .join(" ");
          poly.setAttribute("points", pts);
          poly.setAttribute("fill", "none");
          poly.setAttribute("stroke", strokeColor);
          poly.setAttribute("stroke-width", isSelected ? "3" : "1.6");
          poly.setAttribute("data-overlay-id", ov.overlayId);
          if (isSelected) poly.setAttribute("data-selected", "true");
          svg.appendChild(poly);
        } else if (g.anchors.length === 1) {
          const a = g.anchors[0]!;
          const cx = Math.max(padX, Math.min(w - padX, xOfTs(a.ts)));
          const cy = Math.max(padY, Math.min(h - padY, yOfPrice(Number(a.price))));
          const dot = document.createElementNS(svgNS, "circle");
          dot.setAttribute("cx", String(cx));
          dot.setAttribute("cy", String(cy));
          dot.setAttribute("r", isSelected ? "5" : "3.5");
          dot.setAttribute("fill", strokeColor);
          dot.setAttribute("data-overlay-id", ov.overlayId);
          if (isSelected) dot.setAttribute("data-selected", "true");
          svg.appendChild(dot);
        }
      }
    }

    container.appendChild(svg);

    const locale = this.data.locale ?? "en";
    for (const sub of subpaneEntries) {
      const subWrap = document.createElement("div");
      subWrap.className = "talaria-fallback-subpane";
      subWrap.dataset.testid = `chart-subpane-${sub.key}`;

      const subHeader = document.createElement("div");
      subHeader.className = "talaria-fallback-subpane-title";
      subHeader.textContent = localizePluginSubpaneTitle(
        locale,
        sub.pluginId,
        sub.subpaneGroup,
        sub.pluginId,
      );
      subWrap.appendChild(subHeader);

      const subH = 84;
      const subPadY = 10;
      const allVals: number[] = [];
      for (const item of sub.seriesList) {
        for (const pt of item.values) {
          allVals.push(pt.val);
        }
      }
      let minSub = Math.min(...allVals);
      let maxSub = Math.max(...allVals);
      if (sub.seriesList.some((item) => item.meta.style === "histogram")) {
        minSub = Math.min(minSub, 0);
        maxSub = Math.max(maxSub, 0);
      }
      const spanSub = maxSub - minSub || 1;
      const yOfSub = (v: number): number =>
        subH - subPadY - ((v - minSub) / spanSub) * (subH - subPadY * 2);

      const subSvg = document.createElementNS(svgNS, "svg");
      subSvg.setAttribute("viewBox", `0 0 ${w} ${subH}`);
      subSvg.setAttribute("preserveAspectRatio", "none");
      subSvg.style.width = "100%";
      subSvg.style.height = "68px";

      if (minSub <= 0 && maxSub >= 0) {
        const zeroLine = document.createElementNS(svgNS, "line");
        zeroLine.setAttribute("x1", String(padX));
        zeroLine.setAttribute("x2", String(w - padX));
        zeroLine.setAttribute("y1", String(yOfSub(0)));
        zeroLine.setAttribute("y2", String(yOfSub(0)));
        zeroLine.setAttribute("stroke", grid);
        zeroLine.setAttribute("stroke-dasharray", "3 3");
        subSvg.appendChild(zeroLine);
      }

      const barW = Math.max(2, Math.min(10, ((w - padX * 2) / Math.max(bars.length, 1)) * 0.55));
      const histogramItems = sub.seriesList.filter((item) => item.meta.style === "histogram");
      const histogramCount = histogramItems.length;
      const groupedBarW = histogramCount > 1 ? Math.max(1.5, barW / histogramCount) : barW;

      for (const item of sub.seriesList) {
        if (item.meta.style === "histogram") {
          const histIdx = histogramItems.indexOf(item);
          const xGroupOffset =
            histogramCount > 1 ? (histIdx - (histogramCount - 1) / 2) * groupedBarW : 0;
          const yZero = yOfSub(0);
          for (const pt of item.values) {
            const x = xOfTs(pt.tsEvent) + xGroupOffset;
            const yVal = yOfSub(pt.val);
            const diff = Math.abs(yVal - yZero);
            const rect = document.createElementNS(svgNS, "rect");
            rect.setAttribute("x", String(x - groupedBarW / 2));
            rect.setAttribute("y", String(pt.val === 0 ? yZero - 0.5 : Math.min(yZero, yVal)));
            rect.setAttribute("width", String(groupedBarW));
            rect.setAttribute("height", String(pt.val === 0 ? 1 : Math.max(1.5, diff)));
            rect.setAttribute(
              "fill",
              pt.val === 0
                ? "rgba(148,163,184,0.4)"
                : histogramCount > 1
                  ? item.color
                  : pt.val > 0
                    ? "rgba(16,185,129,0.75)"
                    : "rgba(239,68,68,0.75)",
            );
            rect.setAttribute("data-series", `${sub.pluginId}:${item.field}`);
            subSvg.appendChild(rect);
          }
        } else {
          const coords = item.values.map(
            (pt) => `${xOfTs(pt.tsEvent).toFixed(1)},${yOfSub(pt.val).toFixed(1)}`,
          );
          const poly = document.createElementNS(svgNS, "polyline");
          poly.setAttribute("fill", "none");
          poly.setAttribute("stroke", item.color);
          poly.setAttribute("stroke-width", "1.6");
          poly.setAttribute("points", coords.join(" "));
          poly.setAttribute("data-series", `${sub.pluginId}:${item.field}`);
          subSvg.appendChild(poly);
        }
      }

      subWrap.appendChild(subSvg);
      container.appendChild(subWrap);
    }

    if (activeOverlays.length > 0) {
      const list = document.createElement("div");
      list.className = "talaria-fallback-overlay-tags";
      list.style.display = "flex";
      list.style.flexWrap = "wrap";
      list.style.gap = "6px";
      list.style.padding = "4px 10px";
      list.style.fontSize = "11px";
      const t = getWorkbenchMessages(this.data.locale ?? "en");
      for (const ov of activeOverlays) {
        const chip = document.createElement("span");
        chip.style.border = `1px solid ${SOURCE_COLORS[ov.source]}`;
        chip.style.borderRadius = "4px";
        chip.style.padding = "1px 6px";
        chip.textContent = `[${t.outputSources[ov.source]}] ${ov.title}`;
        list.appendChild(chip);
      }
      container.appendChild(list);
    }

    this.hostEl.appendChild(container);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.drawingBridge.detach();
    this.liveBarListener = null;
    this.syncedVelaBars = [];
    this.currentMarketIdentity = "";
    this.lastRequestedOldestTs = null;
    this.lastRequestedMarketIdentity = "";
    this.isMarketLoading = false;
    this.cleanupVelaSubscriptions();
    this.crosshairListeners.clear();
    this.viewportListeners.clear();
    this.marketLoadedListeners.clear();
    this.draftListeners.clear();
    this.priceHandle = null;
    this.subpaneHandles.clear();
    this.mountedSeriesSignatureBySource.clear();
    this.sessionBySource.clear();
    if (this.velaChart) {
      try {
        this.velaChart.destroy();
      } catch {
        // Ignore Vela destroy error
      }
      this.velaChart = null;
    }
    this.wrapperEl.remove();
  }
}
