import type {
  Background,
  DataControl,
  DrawingBox,
  DrawingLabel,
  DrawingLine,
  IndicatorHandle,
  InputSchema,
  InputValue,
  LineLikeSeries,
  MarkerPoint,
  MarkerSeries,
  OHLCV,
  PriceLine,
  SeriesSpec,
  Vela,
} from "@luxalgo/vela";
import {
  msg,
  registerNativeIndicator,
  unregisterNativeIndicator,
  type NativeIndicator,
  type NativeIndicatorContext,
  type NativeIndicatorDescriptor,
  type NativeIndicatorOutput,
} from "@luxalgo/vela/plugin";
import type {
  BarRecord,
  ChartOverlay,
  ContractType,
  CoreEvent,
  CoreIndicatorPoint,
  DerivativeRecord,
  Instrument,
  LiquidationRecord,
  OrderBookSummaryRecord,
  OutputSource,
  PluginSeriesRenderMeta,
  PluginSignalDirection,
  SnapshotReplayPayload,
  Timeframe,
} from "@talaria/types";
import type {
  ChartStateResponse,
  PluginDescriptor,
  PluginParamField,
  TalariaGatewayClient,
} from "../renderer/lib/gateway-client.js";
import {
  detectOhlcvBarGaps,
  formatCompactDuration,
} from "../renderer/lib/chart-telemetry.js";
import { formatUtcMinuteLabel } from "../renderer/lib/format.js";
import {
  MARKET_DATA_SUBPANE_KEYS,
  buildEffectiveChartSeries,
  isMarketDataSubpaneAvailable,
  type MarketDataSubpaneKey,
} from "../renderer/lib/market-data-subpanes.js";
import { isEditableDrawingOverlay } from "./overlay-drawing-codec.js";
import { velaTimeframeToTalaria } from "./talaria-data-provider.js";

export const TALARIA_CORE_NATIVE_PREFIX = "talaria.core." as const;
export const TALARIA_MARKET_NATIVE_PREFIX = "talaria.market." as const;
export const SNAPSHOT_REPLAY_NATIVE_TYPE = "talaria.core.snapshot-replay" as const;
export const DATA_INTEGRITY_NATIVE_TYPE = "talaria.core.data-integrity" as const;

const SOURCE_COLORS: Readonly<Record<OutputSource, string>> = {
  HUMAN: "#f59e0b",
  SCRIPT: "#06b6d4",
  AI: "#a855f7",
};

const SERIES_PALETTE = [
  "#38bdf8",
  "#fbbf24",
  "#34d399",
  "#f472b6",
  "#c084fc",
  "#fb7185",
  "#60a5fa",
] as const;

const SIGNAL_COLORS: Readonly<Record<PluginSignalDirection, string>> = {
  bullish: "#10b981",
  bearish: "#ef4444",
  neutral: "#94a3b8",
};

export interface BuiltinCorePluginSpec {
  readonly pluginId: string;
  readonly defaultTitle: string;
  readonly shortTitle: string;
  readonly paneHint: "price" | "new";
  readonly overlay: boolean;
  readonly perpetualOnly: boolean;
  readonly defaultSeriesMeta?: Readonly<Record<string, PluginSeriesRenderMeta>>;
}

export const BUILTIN_CORE_PLUGINS: readonly BuiltinCorePluginSpec[] = [
  {
    pluginId: "indicator.orderflow-cvd",
    defaultTitle: "Orderflow Delta & CVD",
    shortTitle: "CVD",
    paneHint: "new",
    overlay: false,
    perpetualOnly: false,
    defaultSeriesMeta: {
      delta: { label: "Volume Delta", pane: "subpane", style: "histogram" },
      cvd: { label: "CVD", pane: "subpane", style: "line" },
    },
  },
  {
    pluginId: "indicator.perp-derivatives",
    defaultTitle: "Perp Derivatives Signals",
    shortTitle: "Perp",
    paneHint: "new",
    overlay: false,
    perpetualOnly: true,
    defaultSeriesMeta: {
      openInterestUsd: { label: "Open Interest (USDT)", pane: "subpane", style: "line", subpaneGroup: "oi" },
      basisBps: { label: "Basis (bps)", pane: "subpane", style: "histogram", subpaneGroup: "rates" },
      fundingBps: { label: "Funding (bps)", pane: "subpane", style: "line", subpaneGroup: "rates" },
      topTraderLsRatio: { label: "Top L/S Ratio", pane: "subpane", style: "line", subpaneGroup: "ratio" },
    },
  },
  {
    pluginId: "indicator.orderbook-liquidity",
    defaultTitle: "Order Book Depth & Walls",
    shortTitle: "OB",
    paneHint: "new",
    overlay: false,
    perpetualOnly: true,
    defaultSeriesMeta: {
      obi05: { label: "OBI (±0.5%)", pane: "subpane", style: "histogram" },
      bidDepth05: { label: "Bid Depth ±0.5% ($)", pane: "subpane", style: "line" },
      askDepth05: { label: "Ask Depth ±0.5% ($)", pane: "subpane", style: "line" },
      obi20: { label: "OBI (±2%)", pane: "subpane", style: "histogram" },
      bidDepth20: { label: "Bid Depth ±2% ($)", pane: "subpane", style: "line" },
      askDepth20: { label: "Ask Depth ±2% ($)", pane: "subpane", style: "line" },
      spreadBps: { label: "Spread (bps)", pane: "subpane", style: "line" },
    },
  },
  {
    pluginId: "indicator.liquidation-flow",
    defaultTitle: "Liquidation Flow & Markers",
    shortTitle: "LiqFlow",
    paneHint: "new",
    overlay: false,
    perpetualOnly: true,
    defaultSeriesMeta: {
      longLiqNotional: { label: "Long Liquidations ($)", pane: "subpane", style: "histogram" },
      shortLiqNotional: { label: "Short Liquidations ($)", pane: "subpane", style: "histogram" },
      netLiqDelta: { label: "Net Liquidation Delta ($)", pane: "subpane", style: "histogram" },
    },
  },
  {
    pluginId: "structure.bos-choch",
    defaultTitle: "BOS / CHoCH",
    shortTitle: "BOS",
    paneHint: "price",
    overlay: true,
    perpetualOnly: false,
  },
  {
    pluginId: "structure.fvg",
    defaultTitle: "Fair Value Gap (FVG)",
    shortTitle: "FVG",
    paneHint: "price",
    overlay: true,
    perpetualOnly: false,
  },
  {
    pluginId: "structure.swing-key-level",
    defaultTitle: "Swing Key Levels",
    shortTitle: "Swing",
    paneHint: "price",
    overlay: true,
    perpetualOnly: false,
  },
  {
    pluginId: "structure.confluence-band",
    defaultTitle: "MTF Confluence Bands",
    shortTitle: "MTF",
    paneHint: "price",
    overlay: true,
    perpetualOnly: false,
  },
  {
    pluginId: "structure.liquidation-clusters",
    defaultTitle: "Estimated Liquidation Clusters",
    shortTitle: "LiqClust",
    paneHint: "price",
    overlay: true,
    perpetualOnly: true,
  },
  {
    pluginId: "signal.bos-pullback",
    defaultTitle: "BOS Pullback",
    shortTitle: "BOS-PB",
    paneHint: "price",
    overlay: true,
    perpetualOnly: false,
  },
  {
    pluginId: "signal.structure-touch",
    defaultTitle: "Structure Touch & Break",
    shortTitle: "Touch",
    paneHint: "price",
    overlay: true,
    perpetualOnly: false,
  },
];

const BUILTIN_CORE_PLUGIN_MAP = new Map<string, BuiltinCorePluginSpec>(
  BUILTIN_CORE_PLUGINS.map((spec) => [spec.pluginId, spec]),
);

export interface RawMarketSubpaneSpec {
  readonly key: MarketDataSubpaneKey;
  readonly seriesPluginKey: string;
  readonly title: string;
  readonly shortTitle: string;
  readonly perpetualOnly: boolean;
  readonly seriesMeta: Readonly<Record<string, PluginSeriesRenderMeta>>;
}

export const RAW_MARKET_SUBPANE_SPECS: Readonly<Record<MarketDataSubpaneKey, RawMarketSubpaneSpec>> = {
  oi: {
    key: "oi",
    seriesPluginKey: "market-data.oi",
    title: "Open Interest (USDT)",
    shortTitle: "OI",
    perpetualOnly: true,
    seriesMeta: {
      openInterestUsd: { label: "Open Interest (USDT)", pane: "subpane", style: "line" },
    },
  },
  rates: {
    key: "rates",
    seriesPluginKey: "market-data.rates",
    title: "Basis & Funding (bps)",
    shortTitle: "Rates",
    perpetualOnly: true,
    seriesMeta: {
      basisBps: { label: "Basis (bps)", pane: "subpane", style: "histogram" },
      fundingBps: { label: "Funding (bps)", pane: "subpane", style: "line" },
    },
  },
  ratio: {
    key: "ratio",
    seriesPluginKey: "market-data.ratio",
    title: "Top Trader L/S Ratio",
    shortTitle: "L/S",
    perpetualOnly: true,
    seriesMeta: {
      topTraderLsRatio: { label: "Top L/S Ratio", pane: "subpane", style: "line" },
    },
  },
  liquidations: {
    key: "liquidations",
    seriesPluginKey: "market-data.liquidations",
    title: "Liquidation Flow ($)",
    shortTitle: "Liq",
    perpetualOnly: true,
    seriesMeta: {
      longLiqNotional: { label: "Long Liquidations ($)", pane: "subpane", style: "histogram" },
      shortLiqNotional: { label: "Short Liquidations ($)", pane: "subpane", style: "histogram" },
      netLiqDelta: { label: "Net Liquidation Delta ($)", pane: "subpane", style: "histogram" },
    },
  },
  orderbook: {
    key: "orderbook",
    seriesPluginKey: "market-data.orderbook",
    title: "Order Book Imbalance (OBI)",
    shortTitle: "OBI",
    perpetualOnly: false,
    seriesMeta: {
      obi05: { label: "OBI (±0.5%)", pane: "subpane", style: "histogram" },
      obi20: { label: "OBI (±2%)", pane: "subpane", style: "histogram" },
    },
  },
};

export function corePluginToNativeType(pluginId: string): string {
  return `${TALARIA_CORE_NATIVE_PREFIX}${pluginId}`;
}

export function nativeTypeToCorePlugin(nativeType: string): string | null {
  if (
    !nativeType.startsWith(TALARIA_CORE_NATIVE_PREFIX) ||
    nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE ||
    nativeType === DATA_INTEGRITY_NATIVE_TYPE
  ) {
    return null;
  }
  const pluginId = nativeType.slice(TALARIA_CORE_NATIVE_PREFIX.length).trim();
  return pluginId.length > 0 ? pluginId : null;
}

export function marketSubpaneToNativeType(key: MarketDataSubpaneKey): string {
  return `${TALARIA_MARKET_NATIVE_PREFIX}${key}`;
}

export function nativeTypeToMarketSubpane(nativeType: string): MarketDataSubpaneKey | null {
  if (!nativeType.startsWith(TALARIA_MARKET_NATIVE_PREFIX)) {
    return null;
  }
  const candidate = nativeType.slice(TALARIA_MARKET_NATIVE_PREFIX.length) as MarketDataSubpaneKey;
  return MARKET_DATA_SUBPANE_KEYS.includes(candidate) ? candidate : null;
}

export function isTalariaNativeType(nativeType: string): boolean {
  return (
    nativeType.startsWith(TALARIA_CORE_NATIVE_PREFIX) ||
    nativeType.startsWith(TALARIA_MARKET_NATIVE_PREFIX)
  );
}

export function resolveContractTypeForSymbol(
  symbol: string,
  instruments?: readonly Instrument[],
): ContractType {
  const normalized = symbol.trim();
  if (instruments && instruments.length > 0) {
    const upper = normalized.toUpperCase();
    const match = instruments.find(
      (inst) =>
        inst.instrumentId === normalized ||
        inst.instrumentId.toUpperCase() === upper ||
        inst.symbol.toUpperCase() === upper,
    );
    if (match) {
      return match.contractType;
    }
  }
  if (normalized.toUpperCase().endsWith("-SPOT")) {
    return "spot";
  }
  return "perpetual";
}

export function pluginParamsToVelaInputsSchema(
  paramsSchema: Readonly<Record<string, PluginParamField>>,
): InputSchema[] {
  const schemas: InputSchema[] = [];
  for (const [key, field] of Object.entries(paramsSchema)) {
    const title = field.label ?? key;
    const tooltip = field.description;
    switch (field.type) {
      case "integer":
        schemas.push({
          key,
          title,
          type: "int",
          defval: field.defaultValue ?? 0,
          ...(field.min !== undefined ? { min: field.min } : {}),
          ...(field.max !== undefined ? { max: field.max } : {}),
          step: 1,
          ...(tooltip ? { tooltip } : {}),
        });
        break;
      case "decimal": {
        const defNum = field.defaultValue !== undefined ? Number(field.defaultValue) : 0;
        const minNum = field.min !== undefined ? Number(field.min) : undefined;
        const maxNum = field.max !== undefined ? Number(field.max) : undefined;
        schemas.push({
          key,
          title,
          type: "float",
          defval: Number.isFinite(defNum) ? defNum : 0,
          ...(minNum !== undefined && Number.isFinite(minNum) ? { min: minNum } : {}),
          ...(maxNum !== undefined && Number.isFinite(maxNum) ? { max: maxNum } : {}),
          ...(tooltip ? { tooltip } : {}),
        });
        break;
      }
      case "boolean":
        schemas.push({
          key,
          title,
          type: "bool",
          defval: field.defaultValue ?? false,
          ...(tooltip ? { tooltip } : {}),
        });
        break;
      case "enum":
        schemas.push({
          key,
          title,
          type: "string",
          defval: field.defaultValue ?? field.options[0] ?? "",
          options: [...field.options],
          ...(tooltip ? { tooltip } : {}),
        });
        break;
      case "string":
      default:
        schemas.push({
          key,
          title,
          type: "string",
          defval: field.defaultValue ?? "",
          ...(tooltip ? { tooltip } : {}),
        });
        break;
    }
  }
  return schemas;
}

export function pluginParamsToDefaultInputs(
  paramsSchema: Readonly<Record<string, PluginParamField>>,
  configParams?: Readonly<Record<string, unknown>>,
): Record<string, InputValue> {
  const result: Record<string, InputValue> = {};
  for (const [key, field] of Object.entries(paramsSchema)) {
    const rawOverride = configParams?.[key];
    switch (field.type) {
      case "integer": {
        const val = typeof rawOverride === "number" ? rawOverride : Number(rawOverride ?? field.defaultValue ?? 0);
        result[key] = Number.isFinite(val) ? Math.trunc(val) : 0;
        break;
      }
      case "decimal": {
        const val = rawOverride !== undefined ? Number(rawOverride) : Number(field.defaultValue ?? 0);
        result[key] = Number.isFinite(val) ? val : 0;
        break;
      }
      case "boolean": {
        result[key] =
          typeof rawOverride === "boolean" ? rawOverride : Boolean(field.defaultValue ?? false);
        break;
      }
      case "enum":
      case "string": {
        if (typeof rawOverride === "string") {
          result[key] = rawOverride;
        } else {
          result[key] =
            field.defaultValue ?? (field.type === "enum" ? (field.options[0] ?? "") : "");
        }
        break;
      }
    }
  }
  return result;
}

export function velaInputsToCoreParams(
  paramsSchema: Readonly<Record<string, PluginParamField>>,
  inputs: Readonly<Record<string, InputValue>>,
): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(paramsSchema)) {
    const raw = inputs[key];
    if (raw === undefined) {
      if (field.defaultValue !== undefined) {
        params[key] = field.defaultValue;
      }
      continue;
    }
    switch (field.type) {
      case "integer": {
        const num = typeof raw === "number" ? raw : Number(raw);
        params[key] = Number.isFinite(num) ? Math.trunc(num) : (field.defaultValue ?? 0);
        break;
      }
      case "decimal": {
        const str = typeof raw === "string" ? raw.trim() : String(raw);
        params[key] = str.length > 0 ? str : (field.defaultValue ?? "0");
        break;
      }
      case "boolean":
        params[key] = Boolean(raw);
        break;
      case "enum":
      case "string":
        params[key] = String(raw);
        break;
    }
  }
  return params;
}

export interface CoreSignalEmissionLike {
  readonly pluginId: string;
  readonly signal: {
    readonly signalName: string;
    readonly tsEvent: number;
    readonly price?: string;
    readonly direction: PluginSignalDirection;
  };
}

function parseCoreSignalEmission(raw: {
  readonly pluginId: string;
  readonly signal: unknown;
}): CoreSignalEmissionLike | null {
  if (!raw.signal || typeof raw.signal !== "object") {
    return null;
  }
  const obj = raw.signal as Record<string, unknown>;
  const tsEvent = obj.tsEvent;
  const signalName = obj.signalName;
  const direction = obj.direction;
  if (
    typeof tsEvent !== "number" ||
    !Number.isFinite(tsEvent) ||
    typeof signalName !== "string" ||
    signalName.length === 0
  ) {
    return null;
  }
  const normalizedDir: PluginSignalDirection =
    direction === "bullish" || direction === "bearish" || direction === "neutral"
      ? direction
      : "neutral";
  return {
    pluginId: raw.pluginId,
    signal: {
      signalName,
      tsEvent,
      ...(typeof obj.price === "string" ? { price: obj.price } : {}),
      direction: normalizedDir,
    },
  };
}

function resolveSeriesMeta(
  pluginId: string,
  field: string,
  seriesMetaByPlugin?: Readonly<Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>>,
): PluginSeriesRenderMeta {
  const explicit = seriesMetaByPlugin?.[pluginId]?.[field];
  if (explicit) {
    return explicit;
  }
  const builtin = BUILTIN_CORE_PLUGIN_MAP.get(pluginId)?.defaultSeriesMeta?.[field];
  if (builtin) {
    return builtin;
  }
  return {
    label: field,
    pane: "subpane",
    style: "line",
  };
}

function projectAlignedSeries(
  pluginId: string,
  points: readonly CoreIndicatorPoint[],
  barTimes: readonly number[],
  metaMap?: Readonly<Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>>,
  forcePane?: "price" | "subpane",
  seriesIdPrefix = "core",
): LineLikeSeries[] {
  if (points.length === 0 || barTimes.length === 0) {
    return [];
  }

  const byTs = new Map<number, CoreIndicatorPoint>();
  const fieldNames = new Set<string>();
  for (const pt of points) {
    byTs.set(pt.tsEvent, pt);
    for (const field of Object.keys(pt.values)) {
      fieldNames.add(field);
    }
  }

  const seriesList: LineLikeSeries[] = [];
  let colorIndex = 0;

  for (const field of fieldNames) {
    const meta = resolveSeriesMeta(pluginId, field, metaMap);
    const targetPane = forcePane ?? meta.pane;
    const mappedPoints = barTimes.map((time) => {
      const raw = byTs.get(time)?.values[field] ?? null;
      return {
        time,
        value: raw !== null ? Number(raw) : null,
      };
    });
    if (!mappedPoints.some((pt) => pt.value !== null && Number.isFinite(pt.value))) {
      colorIndex += 1;
      continue;
    }

    const color = SERIES_PALETTE[colorIndex % SERIES_PALETTE.length]!;
    colorIndex += 1;
    const isHistogram = meta.style === "histogram";

    seriesList.push({
      id: `${seriesIdPrefix}:${pluginId}:${field}`,
      title: meta.label || `${pluginId} (${field})`,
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

  return seriesList;
}

function projectSignalsToMarkerSeries(
  pluginId: string,
  title: string,
  signals: ReadonlyArray<{ readonly pluginId: string; readonly signal: unknown }>,
  barTimes: readonly number[],
): MarkerSeries | null {
  if (signals.length === 0) {
    return null;
  }
  const minTime = barTimes[0];
  const maxTime = barTimes[barTimes.length - 1];
  const markers: MarkerPoint[] = [];

  for (const raw of signals) {
    if (raw.pluginId !== pluginId) continue;
    const parsed = parseCoreSignalEmission(raw);
    if (!parsed) continue;
    if (
      minTime !== undefined &&
      maxTime !== undefined &&
      (parsed.signal.tsEvent < minTime || parsed.signal.tsEvent > maxTime)
    ) {
      continue;
    }
    const dir = parsed.signal.direction;
    markers.push({
      time: parsed.signal.tsEvent,
      position: dir === "bullish" ? "belowBar" : "aboveBar",
      shape: dir === "bullish" ? "arrowup" : dir === "bearish" ? "arrowdown" : "circle",
      color: SIGNAL_COLORS[dir],
      text: parsed.signal.signalName,
      size: "small",
    });
  }

  if (markers.length === 0) {
    return null;
  }

  markers.sort((a, b) => a.time - b.time);
  return {
    id: `core:${pluginId}:signals`,
    title: `${title} Signals`,
    paneId: "price",
    overlay: true,
    kind: "markers",
    markers,
  };
}

function projectOverlaysToNativePrimitives(
  overlays: readonly ChartOverlay[],
  lastTs: number,
  forceOverlay: boolean,
): Pick<NativeIndicatorOutput, "priceLines" | "lines" | "boxes" | "labels"> {
  const priceLines: PriceLine[] = [];
  const lines: DrawingLine[] = [];
  const boxes: DrawingBox[] = [];
  const labels: DrawingLabel[] = [];

  for (const overlay of overlays) {
    if (!overlay.active) continue;
    const color = SOURCE_COLORS[overlay.source];
    const g = overlay.geometry;
    switch (g.kind) {
      case "key_level":
        priceLines.push({
          id: overlay.overlayId,
          paneId: "price",
          price: Number(g.price),
          color,
          lineStyle: overlay.source === "HUMAN" ? "solid" : "dashed",
          width: overlay.source === "HUMAN" ? 2 : 1,
          title: overlay.title,
        });
        break;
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
          ...(forceOverlay ? { overlay: true } : {}),
        });
        break;
      }
      case "trendline":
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
          style: overlay.source === "HUMAN" ? "solid" : "dashed",
          arrowLeft: false,
          arrowRight: false,
          ...(forceOverlay ? { overlay: true } : {}),
        });
        break;
      case "channel":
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
            style: overlay.source === "HUMAN" ? "solid" : "dashed",
            arrowLeft: false,
            arrowRight: false,
            ...(forceOverlay ? { overlay: true } : {}),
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
            style: overlay.source === "HUMAN" ? "solid" : "dashed",
            arrowLeft: false,
            arrowRight: false,
            ...(forceOverlay ? { overlay: true } : {}),
          },
        );
        break;
      case "annotation": {
        const isTrigger = overlay.overlayId.startsWith("replay-trigger:");
        const isShort = /\bSHORT\b/i.test(g.text);
        labels.push({
          id: overlay.overlayId,
          paneId: "price",
          xloc: "bar_time",
          x: g.anchor.ts,
          y: Number(g.anchor.price),
          yloc: "price",
          text: g.text,
          style: isShort ? "label_down" : "label_up",
          color: isTrigger ? "#f59e0b" : color,
          textColor: isTrigger ? "#0f172a" : "#ffffff",
          size: isTrigger ? "small" : "tiny",
          textAlign: "left",
          fontFamily: "default",
          ...(forceOverlay ? { overlay: true } : {}),
        });
        break;
      }
      case "drawing":
        break;
    }
  }

  return {
    ...(priceLines.length > 0 ? { priceLines } : {}),
    ...(lines.length > 0 ? { lines } : {}),
    ...(boxes.length > 0 ? { boxes } : {}),
    ...(labels.length > 0 ? { labels } : {}),
  };
}

export interface ProjectCorePluginInput {
  readonly pluginId: string;
  readonly title?: string;
  readonly bars: readonly OHLCV[];
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByPlugin?: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly overlays?: readonly ChartOverlay[];
  readonly signals?: ReadonlyArray<{ readonly pluginId: string; readonly signal: unknown }>;
  readonly includeEditableOverlays?: boolean;
  readonly includeUnassignedOverlays?: boolean;
  readonly highlightBarRange?: { readonly from: number; readonly to: number } | null;
}

/**
 * Pure read-only projection of Core-computed series, non-editable structure primitives,
 * and signal markers into a Vela `NativeIndicatorOutput`.
 * Never performs any frontend formula recomputation over OHLCV bars.
 */
export function projectCorePluginOutput(input: ProjectCorePluginInput): NativeIndicatorOutput {
  const barTimes = input.bars.map((b) => b.time);
  const lastTs = barTimes[barTimes.length - 1] ?? 0;
  const builtinSpec = BUILTIN_CORE_PLUGIN_MAP.get(input.pluginId);
  const title = input.title ?? builtinSpec?.defaultTitle ?? input.pluginId;
  const isOverlayPane = builtinSpec?.overlay ?? true;

  const points = input.seriesByPlugin[input.pluginId] ?? [];
  const lineSeries = projectAlignedSeries(
    input.pluginId,
    points,
    barTimes,
    input.seriesMetaByPlugin,
    undefined,
    "core",
  );
  const series: SeriesSpec[] = [...lineSeries];

  const markerSeries = projectSignalsToMarkerSeries(
    input.pluginId,
    title,
    input.signals ?? [],
    barTimes,
  );
  if (markerSeries) {
    series.push(markerSeries);
  }

  const pluginOverlays = (input.overlays ?? []).filter((ov) => {
    if (!ov.active) return false;
    const isTriggerOverlay = ov.overlayId.startsWith("replay-trigger:");
    const matchesPlugin =
      ov.pluginId === input.pluginId ||
      (input.includeUnassignedOverlays && (!ov.pluginId || isTriggerOverlay));
    if (!matchesPlugin) return false;
    return input.includeEditableOverlays ? true : !isEditableDrawingOverlay(ov);
  });

  const primitives = projectOverlaysToNativePrimitives(
    pluginOverlays,
    lastTs,
    !isOverlayPane,
  );

  const backgrounds: Background[] = input.highlightBarRange
    ? [
        {
          id: `snapshot-trigger-highlight:${input.pluginId}`,
          paneId: "price",
          from: input.highlightBarRange.from,
          to: input.highlightBarRange.to,
          color: "rgba(245, 158, 11, 0.16)",
          ...(isOverlayPane ? {} : { overlay: true }),
        },
      ]
    : [];

  return {
    series,
    ...primitives,
    ...(backgrounds.length > 0 ? { backgrounds } : {}),
  };
}

export interface MarketDataProjectionInput {
  readonly bars?: readonly BarRecord[];
  readonly timeframe?: Timeframe;
  readonly contractType?: ContractType;
  readonly enabledSubpanes?: readonly MarketDataSubpaneKey[];
  readonly derivatives?: readonly DerivativeRecord[];
  readonly liquidations?: readonly LiquidationRecord[];
  readonly orderBookSummaries?: readonly OrderBookSummaryRecord[];
  readonly prealignedSeriesByPlugin?: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly prealignedSeriesMetaByPlugin?: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
}

export interface ProjectMarketSubpaneInput {
  readonly key: MarketDataSubpaneKey;
  readonly chartBars: readonly OHLCV[];
  readonly marketData: MarketDataProjectionInput;
}

/**
 * Projects one of the 5 Category-1 raw market-data subpanes (`oi`, `rates`, `ratio`,
 * `liquidations`, `orderbook`) into a Vela `NativeIndicatorOutput`.
 */
export function projectMarketSubpaneOutput(
  input: ProjectMarketSubpaneInput,
): NativeIndicatorOutput {
  const spec = RAW_MARKET_SUBPANE_SPECS[input.key];
  const barTimes = input.chartBars.map((b) => b.time);
  const prealigned = input.marketData.prealignedSeriesByPlugin?.[spec.seriesPluginKey];

  if (prealigned) {
    const series = projectAlignedSeries(
      spec.seriesPluginKey,
      prealigned,
      barTimes,
      {
        [spec.seriesPluginKey]:
          input.marketData.prealignedSeriesMetaByPlugin?.[spec.seriesPluginKey] ?? spec.seriesMeta,
      },
      "subpane",
      "market",
    );
    return { series };
  }

  const bars = input.marketData.bars ?? [];
  const timeframe = input.marketData.timeframe ?? "1h";
  const contractType = input.marketData.contractType ?? "perpetual";
  if (bars.length === 0 || !isMarketDataSubpaneAvailable(input.key, contractType)) {
    return { series: [] };
  }

  const effective = buildEffectiveChartSeries({
    bars,
    timeframe,
    contractType,
    pluginSeriesByPlugin: {},
    pluginSeriesMetaByPlugin: {},
    enabledSubpanes: [input.key],
    derivatives: input.marketData.derivatives ?? [],
    liquidations: input.marketData.liquidations ?? [],
    orderBookSummaries: input.marketData.orderBookSummaries ?? [],
  });

  const points = effective.seriesByPlugin[spec.seriesPluginKey] ?? [];
  const series = projectAlignedSeries(
    spec.seriesPluginKey,
    points,
    barTimes,
    {
      [spec.seriesPluginKey]: effective.seriesMetaByPlugin[spec.seriesPluginKey] ?? spec.seriesMeta,
    },
    "subpane",
    "market",
  );
  return { series };
}

interface ActiveNativeInstance {
  readonly nativeType: string;
  readonly ctx: NativeIndicatorContext;
  inputs: Record<string, InputValue>;
  suspended: boolean;
  emitLatest: () => void;
}

interface ChartProjectionEntry {
  readonly chartId: string;
  readonly chart: Vela;
  instrumentId: string;
  timeframe: Timeframe;
  contractType: ContractType;
  seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  seriesMetaByPlugin: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  overlays: readonly ChartOverlay[];
  signals: ReadonlyArray<{ readonly pluginId: string; readonly signal: unknown }>;
  marketData: MarketDataProjectionInput;
  enabledMarketSubpanes: Set<MarketDataSubpaneKey>;
  readOnly: boolean;
  highlightBarRange: { readonly from: number; readonly to: number } | null;
  syncDepth: number;
  readonly instances: Map<string, ActiveNativeInstance>;
  onPluginConfigEdit?: (
    pluginId: string,
    input: { readonly enabled: boolean; readonly params: Record<string, unknown> },
  ) => Promise<void> | void;
  onMarketSubpaneToggle?: (key: MarketDataSubpaneKey, visible: boolean) => void;
}

class VelaCoreProjectionRegistry {
  readonly charts = new Map<string, ChartProjectionEntry>();
  readonly pluginDescriptors = new Map<string, PluginDescriptor>();
  readonly registeredNativeTypes = new Set<string>();
  readonly instruments: Instrument[] = [];
  locale: "zh" | "en" = "zh";

  setInstruments(list: readonly Instrument[]): void {
    this.instruments.length = 0;
    this.instruments.push(...list);
  }

  setPluginDescriptors(plugins: readonly PluginDescriptor[]): void {
    for (const desc of plugins) {
      this.pluginDescriptors.set(desc.manifest.id, desc);
    }
  }

  findEntryForNativeContext(ctx: NativeIndicatorContext): ChartProjectionEntry | null {
    for (const entry of this.charts.values()) {
      if (entry.chart.data === ctx.data) {
        return entry;
      }
    }

    for (const entry of this.charts.values()) {
      try {
        const handles = entry.chart.indicators();
        if (handles.some((h) => h.id === ctx.id)) {
          return entry;
        }
      } catch {
        // Ignore mock chart differences and fall back to market matching
      }
    }

    const normalizedTf = velaTimeframeToTalaria(ctx.timeframe);
    for (const entry of this.charts.values()) {
      const symbolMatches =
        entry.instrumentId === ctx.symbol ||
        entry.chart.market?.symbol === ctx.symbol;
      const tfMatches = !normalizedTf || entry.timeframe === normalizedTf;
      if (symbolMatches && tfMatches) {
        return entry;
      }
    }

    return null;
  }
}

const projectionRegistry = new VelaCoreProjectionRegistry();

function buildCoreNativeDescriptor(
  pluginId: string,
  descriptor?: PluginDescriptor,
): NativeIndicatorDescriptor {
  const nativeType = corePluginToNativeType(pluginId);
  const builtin = BUILTIN_CORE_PLUGIN_MAP.get(pluginId);
  const displayName = descriptor?.manifest.displayName ?? builtin?.defaultTitle ?? pluginId;
  const shortTitle = builtin?.shortTitle ?? displayName;
  const paramsSchema = descriptor?.manifest.paramsSchema ?? {};
  const configParams = descriptor?.config?.params;
  const isOverlay =
    builtin?.overlay ??
    (descriptor?.manifest.kind === "structure" || descriptor?.manifest.kind === "signal");
  const paneHint: "price" | "new" = builtin?.paneHint ?? (isOverlay ? "price" : "new");
  const perpetualOnly = builtin?.perpetualOnly ?? false;

  return {
    type: nativeType,
    title: msg(nativeType, displayName),
    shortTitle: msg(`${nativeType}.short`, shortTitle),
    paneHint,
    overlay: isOverlay,
    inputsSchema: () => pluginParamsToVelaInputsSchema(paramsSchema),
    defaultInputs: () => pluginParamsToDefaultInputs(paramsSchema, configParams),
    isSupported: (symbol: string, _data: DataControl) => {
      if (!perpetualOnly) return true;
      return resolveContractTypeForSymbol(symbol, projectionRegistry.instruments) === "perpetual";
    },
    create: (): NativeIndicator => {
      let ctx: NativeIndicatorContext | null = null;
      let inputs: Record<string, InputValue> = {};
      let suspended = false;
      let boundEntry: ChartProjectionEntry | null = null;

      const emitNow = () => {
        if (!ctx || suspended) return;
        const entry = boundEntry ?? projectionRegistry.findEntryForNativeContext(ctx);
        if (!entry) {
          ctx.emit({ series: [] });
          return;
        }
        boundEntry = entry;
        const bars = ctx.bars();
        const output = projectCorePluginOutput({
          pluginId,
          title: displayName,
          bars,
          seriesByPlugin: entry.seriesByPlugin,
          seriesMetaByPlugin: entry.seriesMetaByPlugin,
          overlays: entry.overlays,
          signals: entry.signals,
          includeEditableOverlays: entry.readOnly,
        });
        ctx.emit(output);
      };

      return {
        start(nextCtx, initialInputs) {
          ctx = nextCtx;
          inputs = { ...initialInputs };
          suspended = false;
          boundEntry = projectionRegistry.findEntryForNativeContext(nextCtx);
          if (boundEntry) {
            boundEntry.instances.set(nextCtx.id, {
              nativeType,
              ctx: nextCtx,
              inputs,
              suspended: false,
              emitLatest: emitNow,
            });
          }
          nextCtx.setStatus(nextCtx.live ? "live" : "idle");
          emitNow();
        },
        onBars() {
          emitNow();
        },
        onViewport() {
          // Pure Core projection does not recompute on viewport changes.
        },
        setInputs(nextInputs) {
          inputs = { ...nextInputs };
          const entry = boundEntry ?? (ctx ? projectionRegistry.findEntryForNativeContext(ctx) : null);
          if (entry && ctx) {
            const rec = entry.instances.get(ctx.id);
            if (rec) {
              rec.inputs = inputs;
            }
            if (entry.syncDepth === 0 && !entry.readOnly) {
              const latestSchema =
                projectionRegistry.pluginDescriptors.get(pluginId)?.manifest.paramsSchema ??
                paramsSchema;
              const converted = velaInputsToCoreParams(latestSchema, inputs);
              void entry.onPluginConfigEdit?.(pluginId, { enabled: true, params: converted });
            }
          }
          emitNow();
        },
        suspend() {
          suspended = true;
          if (boundEntry && ctx) {
            const rec = boundEntry.instances.get(ctx.id);
            if (rec) rec.suspended = true;
          }
        },
        resume() {
          suspended = false;
          if (boundEntry && ctx) {
            const rec = boundEntry.instances.get(ctx.id);
            if (rec) rec.suspended = false;
          }
          emitNow();
        },
        stop() {
          if (boundEntry && ctx) {
            boundEntry.instances.delete(ctx.id);
          }
          ctx = null;
          boundEntry = null;
        },
      };
    },
  };
}

export function projectDataIntegrityGapsOutput(
  bars: readonly OHLCV[],
  timeframe: Timeframe,
  locale: "zh" | "en",
): NativeIndicatorOutput {
  const gaps = detectOhlcvBarGaps(bars, timeframe).slice(-24);
  if (gaps.length === 0) {
    return { series: [] };
  }
  const lines: DrawingLine[] = [];
  const labels: DrawingLabel[] = [];
  for (const gap of gaps) {
    const nextBar = bars[gap.nextBarIndex];
    if (!nextBar) continue;
    const xPos = gap.nextBarIndex - 0.5;
    const durationLabel = formatCompactDuration(gap.durationMs, locale);
    const rangeLabel = `${formatUtcMinuteLabel(gap.gapStartTs)} ~ ${formatUtcMinuteLabel(gap.gapEndTs)}`;
    lines.push({
      id: `talaria-gap-line:${gap.gapStartTs}`,
      paneId: "price",
      xloc: "bar_index",
      x1: xPos,
      y1: nextBar.low,
      x2: xPos,
      y2: nextBar.high,
      extend: "both",
      color: "#f59e0b",
      invisible: false,
      width: 2,
      style: "dashed",
      arrowLeft: false,
      arrowRight: false,
      overlay: true,
    });
    labels.push({
      id: `talaria-gap-label:${gap.gapStartTs}`,
      paneId: "price",
      xloc: "bar_index",
      x: xPos,
      y: nextBar.high,
      yloc: "top",
      text: locale === "zh" ? `⚠ 缺 ${gap.missingBars} 根` : `⚠ -${gap.missingBars} bars`,
      style: "label_down",
      color: "#f59e0b",
      textColor: "#0f172a",
      size: "tiny",
      textAlign: "center",
      tooltip:
        locale === "zh"
          ? `数据断层：缺少 ${gap.missingBars} 根 K 线 (${durationLabel})\n${rangeLabel}`
          : `Data gap: ${gap.missingBars} bars missing (${durationLabel})\n${rangeLabel}`,
      fontFamily: "monospace",
      bold: true,
      overlay: true,
    });
  }
  return {
    series: [],
    ...(lines.length > 0 ? { lines } : {}),
    ...(labels.length > 0 ? { labels } : {}),
  };
}

function buildDataIntegrityNativeDescriptor(): NativeIndicatorDescriptor {
  return {
    type: DATA_INTEGRITY_NATIVE_TYPE,
    title: msg(DATA_INTEGRITY_NATIVE_TYPE, "Data Integrity Gaps"),
    paneHint: "price",
    overlay: true,
    legend: false,
    inputsSchema: () => [],
    defaultInputs: () => ({}),
    create: (): NativeIndicator => {
      let ctx: NativeIndicatorContext | null = null;
      let suspended = false;
      let boundEntry: ChartProjectionEntry | null = null;

      const emitNow = () => {
        if (!ctx || suspended) return;
        const entry = boundEntry ?? projectionRegistry.findEntryForNativeContext(ctx);
        if (entry) {
          boundEntry = entry;
        }
        const timeframe = entry?.timeframe ?? velaTimeframeToTalaria(ctx.timeframe) ?? "1h";
        ctx.emit(projectDataIntegrityGapsOutput(ctx.bars(), timeframe, projectionRegistry.locale));
      };

      return {
        start(nextCtx) {
          ctx = nextCtx;
          suspended = false;
          boundEntry = projectionRegistry.findEntryForNativeContext(nextCtx);
          if (boundEntry) {
            boundEntry.instances.set(nextCtx.id, {
              nativeType: DATA_INTEGRITY_NATIVE_TYPE,
              ctx: nextCtx,
              inputs: {},
              suspended: false,
              emitLatest: emitNow,
            });
          }
          nextCtx.setStatus("idle");
          emitNow();
        },
        onBars() {
          emitNow();
        },
        onViewport() {},
        setInputs() {
          emitNow();
        },
        suspend() {
          suspended = true;
        },
        resume() {
          suspended = false;
          emitNow();
        },
        stop() {
          if (boundEntry && ctx) {
            boundEntry.instances.delete(ctx.id);
          }
          ctx = null;
          boundEntry = null;
        },
      };
    },
  };
}

function buildSnapshotReplayNativeDescriptor(): NativeIndicatorDescriptor {
  return {
    type: SNAPSHOT_REPLAY_NATIVE_TYPE,
    title: msg(SNAPSHOT_REPLAY_NATIVE_TYPE, "Snapshot Replay Context"),
    paneHint: "price",
    overlay: true,
    legend: false,
    inputsSchema: () => [],
    defaultInputs: () => ({}),
    create: (): NativeIndicator => {
      let ctx: NativeIndicatorContext | null = null;
      let suspended = false;
      let boundEntry: ChartProjectionEntry | null = null;

      const emitNow = () => {
        if (!ctx || suspended) return;
        const entry = boundEntry ?? projectionRegistry.findEntryForNativeContext(ctx);
        if (!entry || !entry.readOnly) {
          ctx.emit({ series: [] });
          return;
        }
        boundEntry = entry;
        ctx.emit(
          projectCorePluginOutput({
            pluginId: "__snapshot_replay__",
            title: "Snapshot Replay",
            bars: ctx.bars(),
            seriesByPlugin: {},
            overlays: entry.overlays,
            signals: [],
            includeEditableOverlays: true,
            includeUnassignedOverlays: true,
            highlightBarRange: entry.highlightBarRange,
          }),
        );
      };

      return {
        start(nextCtx) {
          ctx = nextCtx;
          suspended = false;
          boundEntry = projectionRegistry.findEntryForNativeContext(nextCtx);
          if (boundEntry) {
            boundEntry.instances.set(nextCtx.id, {
              nativeType: SNAPSHOT_REPLAY_NATIVE_TYPE,
              ctx: nextCtx,
              inputs: {},
              suspended: false,
              emitLatest: emitNow,
            });
          }
          nextCtx.setStatus("idle");
          emitNow();
        },
        onBars() {
          emitNow();
        },
        onViewport() {},
        setInputs() {
          emitNow();
        },
        suspend() {
          suspended = true;
        },
        resume() {
          suspended = false;
          emitNow();
        },
        stop() {
          if (boundEntry && ctx) {
            boundEntry.instances.delete(ctx.id);
          }
          ctx = null;
          boundEntry = null;
        },
      };
    },
  };
}

function buildMarketNativeDescriptor(spec: RawMarketSubpaneSpec): NativeIndicatorDescriptor {
  const nativeType = marketSubpaneToNativeType(spec.key);
  return {
    type: nativeType,
    title: msg(nativeType, spec.title),
    shortTitle: msg(`${nativeType}.short`, spec.shortTitle),
    paneHint: "new",
    overlay: false,
    inputsSchema: () => [],
    defaultInputs: () => ({}),
    isSupported: (symbol: string) => {
      const contractType = resolveContractTypeForSymbol(symbol, projectionRegistry.instruments);
      return isMarketDataSubpaneAvailable(spec.key, contractType);
    },
    create: (): NativeIndicator => {
      let ctx: NativeIndicatorContext | null = null;
      let suspended = false;
      let boundEntry: ChartProjectionEntry | null = null;

      const emitNow = () => {
        if (!ctx || suspended) return;
        const entry = boundEntry ?? projectionRegistry.findEntryForNativeContext(ctx);
        if (!entry) {
          ctx.emit({ series: [] });
          return;
        }
        boundEntry = entry;
        ctx.emit(
          projectMarketSubpaneOutput({
            key: spec.key,
            chartBars: ctx.bars(),
            marketData: {
              ...entry.marketData,
              contractType: entry.marketData.contractType ?? entry.contractType,
              timeframe: entry.marketData.timeframe ?? entry.timeframe,
            },
          }),
        );
      };

      return {
        start(nextCtx) {
          ctx = nextCtx;
          suspended = false;
          boundEntry = projectionRegistry.findEntryForNativeContext(nextCtx);
          if (boundEntry) {
            boundEntry.instances.set(nextCtx.id, {
              nativeType,
              ctx: nextCtx,
              inputs: {},
              suspended: false,
              emitLatest: emitNow,
            });
          }
          nextCtx.setStatus(nextCtx.live ? "live" : "idle");
          emitNow();
        },
        onBars() {
          emitNow();
        },
        onViewport() {
          // Pure market-data projection does not recompute on viewport changes.
        },
        setInputs() {
          emitNow();
        },
        suspend() {
          suspended = true;
          if (boundEntry && ctx) {
            const rec = boundEntry.instances.get(ctx.id);
            if (rec) rec.suspended = true;
          }
        },
        resume() {
          suspended = false;
          if (boundEntry && ctx) {
            const rec = boundEntry.instances.get(ctx.id);
            if (rec) rec.suspended = false;
          }
          emitNow();
        },
        stop() {
          if (boundEntry && ctx) {
            boundEntry.instances.delete(ctx.id);
          }
          ctx = null;
          boundEntry = null;
        },
      };
    },
  };
}

export interface RegisterTalariaNativeIndicatorsOptions {
  readonly plugins?: readonly PluginDescriptor[];
  readonly instruments?: readonly Instrument[];
}

/**
 * Registers all read-only `talaria.core.*` and `talaria.market.*` native indicator
 * projections into Vela's native indicator registry. Returns an unregister disposer.
 */
export function registerTalariaNativeIndicators(
  options: RegisterTalariaNativeIndicatorsOptions = {},
): () => void {
  if (options.instruments) {
    projectionRegistry.setInstruments(options.instruments);
  }
  if (options.plugins) {
    projectionRegistry.setPluginDescriptors(options.plugins);
  }

  const registeredThisCall: string[] = [];

  for (const key of MARKET_DATA_SUBPANE_KEYS) {
    const spec = RAW_MARKET_SUBPANE_SPECS[key];
    const nativeType = marketSubpaneToNativeType(key);
    registerNativeIndicator(buildMarketNativeDescriptor(spec));
    projectionRegistry.registeredNativeTypes.add(nativeType);
    registeredThisCall.push(nativeType);
  }

  const allPluginIds = new Set<string>([
    ...BUILTIN_CORE_PLUGINS.map((p) => p.pluginId),
    ...projectionRegistry.pluginDescriptors.keys(),
  ]);

  for (const pluginId of allPluginIds) {
    const nativeType = corePluginToNativeType(pluginId);
    registerNativeIndicator(
      buildCoreNativeDescriptor(pluginId, projectionRegistry.pluginDescriptors.get(pluginId)),
    );
    projectionRegistry.registeredNativeTypes.add(nativeType);
    registeredThisCall.push(nativeType);
  }

  registerNativeIndicator(buildSnapshotReplayNativeDescriptor());
  projectionRegistry.registeredNativeTypes.add(SNAPSHOT_REPLAY_NATIVE_TYPE);
  registeredThisCall.push(SNAPSHOT_REPLAY_NATIVE_TYPE);

  registerNativeIndicator(buildDataIntegrityNativeDescriptor());
  projectionRegistry.registeredNativeTypes.add(DATA_INTEGRITY_NATIVE_TYPE);
  registeredThisCall.push(DATA_INTEGRITY_NATIVE_TYPE);

  return () => {
    for (const nativeType of registeredThisCall) {
      unregisterNativeIndicator(nativeType);
      projectionRegistry.registeredNativeTypes.delete(nativeType);
    }
  };
}

export function unregisterTalariaNativeIndicators(): void {
  for (const nativeType of Array.from(projectionRegistry.registeredNativeTypes)) {
    unregisterNativeIndicator(nativeType);
    projectionRegistry.registeredNativeTypes.delete(nativeType);
  }
}

export interface VelaCoreProjectionControllerOptions {
  readonly gatewayClient?: TalariaGatewayClient;
  readonly instruments?: readonly Instrument[];
  readonly plugins?: readonly PluginDescriptor[];
  readonly locale?: "zh" | "en";
  readonly autoRegister?: boolean;
  readonly autoManageNativeHandles?: boolean;
  readonly onPluginConfigSynced?: (pluginId: string, enabled: boolean, params: Record<string, unknown>) => void;
  readonly onMarketSubpaneToggle?: (chartId: string, key: MarketDataSubpaneKey, visible: boolean) => void;
  readonly onError?: (error: Error) => void;
}

export interface BindChartProjectionOptions {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly contractType?: ContractType;
  readonly enabledMarketSubpanes?: readonly MarketDataSubpaneKey[];
}

export interface SyncChartStateOptions {
  readonly includeEditableOverlays?: boolean;
  readonly highlightBarRange?: { readonly from: number; readonly to: number } | null;
}

/**
 * Coordinates per-chart `talaria.core.*` & `talaria.market.*` native projections and
 * routes Vela native UI parameter/visibility edits back to Permission Gateway.
 */
export class VelaCoreProjectionController {
  private gatewayClient?: TalariaGatewayClient;
  private readonly autoManageNativeHandles: boolean;
  private readonly onPluginConfigSynced?: (
    pluginId: string,
    enabled: boolean,
    params: Record<string, unknown>,
  ) => void;
  private readonly onMarketSubpaneToggle?: (
    chartId: string,
    key: MarketDataSubpaneKey,
    visible: boolean,
  ) => void;
  private readonly onError?: (error: Error) => void;
  private readonly chartUnsubs = new Map<string, Array<() => void>>();

  constructor(options: VelaCoreProjectionControllerOptions = {}) {
    this.gatewayClient = options.gatewayClient;
    this.autoManageNativeHandles = options.autoManageNativeHandles ?? true;
    this.onPluginConfigSynced = options.onPluginConfigSynced;
    this.onMarketSubpaneToggle = options.onMarketSubpaneToggle;
    this.onError = options.onError;

    if (options.locale) {
      projectionRegistry.locale = options.locale;
    }
    if (options.instruments) {
      projectionRegistry.setInstruments(options.instruments);
    }
    if (options.plugins) {
      projectionRegistry.setPluginDescriptors(options.plugins);
    }
    if (options.autoRegister !== false) {
      registerTalariaNativeIndicators({
        plugins: options.plugins,
        instruments: options.instruments,
      });
    }
  }

  setGatewayClient(client: TalariaGatewayClient): void {
    this.gatewayClient = client;
  }

  setLocale(locale: "zh" | "en"): void {
    if (projectionRegistry.locale === locale) return;
    projectionRegistry.locale = locale;
    for (const entry of projectionRegistry.charts.values()) {
      for (const inst of entry.instances.values()) {
        if (inst.nativeType === DATA_INTEGRITY_NATIVE_TYPE) {
          inst.emitLatest();
        }
      }
    }
  }

  setInstruments(instruments: readonly Instrument[]): void {
    projectionRegistry.setInstruments(instruments);
    for (const entry of projectionRegistry.charts.values()) {
      entry.contractType = resolveContractTypeForSymbol(entry.instrumentId, instruments);
    }
  }

  setPlugins(plugins: readonly PluginDescriptor[]): void {
    const nextPluginIds = new Set(plugins.map((d) => d.manifest.id));
    const builtinIds = new Set(BUILTIN_CORE_PLUGINS.map((p) => p.pluginId));
    for (const nativeType of Array.from(projectionRegistry.registeredNativeTypes)) {
      const pluginId = nativeTypeToCorePlugin(nativeType);
      if (pluginId && !nextPluginIds.has(pluginId) && !builtinIds.has(pluginId)) {
        unregisterNativeIndicator(nativeType);
        projectionRegistry.registeredNativeTypes.delete(nativeType);
      }
    }
    projectionRegistry.setPluginDescriptors(plugins);
    for (const desc of plugins) {
      const nativeType = corePluginToNativeType(desc.manifest.id);
      registerNativeIndicator(buildCoreNativeDescriptor(desc.manifest.id, desc));
      projectionRegistry.registeredNativeTypes.add(nativeType);
    }
    for (const entry of projectionRegistry.charts.values()) {
      this.syncNativeInputsFromDescriptors(entry);
      if (this.autoManageNativeHandles) {
        this.reconcileCoreHandles(entry, plugins);
      }
    }
  }

  bindChart(
    chartId: string,
    chart: Vela,
    initial: BindChartProjectionOptions,
  ): () => void {
    this.unbindChart(chartId);

    const entry: ChartProjectionEntry = {
      chartId,
      chart,
      instrumentId: initial.instrumentId,
      timeframe: initial.timeframe,
      contractType:
        initial.contractType ??
        resolveContractTypeForSymbol(initial.instrumentId, projectionRegistry.instruments),
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      marketData: {
        timeframe: initial.timeframe,
        contractType: initial.contractType,
      },
      enabledMarketSubpanes: new Set(initial.enabledMarketSubpanes ?? []),
      readOnly: false,
      highlightBarRange: null,
      syncDepth: 0,
      instances: new Map(),
      onPluginConfigEdit: async (pluginId, input) => {
        await this.pushPluginConfigToGateway(pluginId, input);
      },
      onMarketSubpaneToggle: (key, visible) => {
        this.onMarketSubpaneToggle?.(chartId, key, visible);
      },
    };

    projectionRegistry.charts.set(chartId, entry);

    const unsubs: Array<() => void> = [];
    if (typeof chart.on === "function") {
      unsubs.push(
        chart.on("indicator:visibility", ({ id, visible }) => {
          this.handleIndicatorVisibility(entry, id, visible);
        }),
        chart.on("indicator:removed", ({ id }) => {
          this.handleIndicatorRemoved(entry, id);
        }),
      );
    }
    this.chartUnsubs.set(chartId, unsubs);

    if (this.autoManageNativeHandles) {
      this.reconcileMarketSubpaneHandles(entry);
      if (typeof entry.chart.addNativeIndicator === "function") {
        if (!projectionRegistry.registeredNativeTypes.has(DATA_INTEGRITY_NATIVE_TYPE)) {
          registerNativeIndicator(buildDataIntegrityNativeDescriptor());
          projectionRegistry.registeredNativeTypes.add(DATA_INTEGRITY_NATIVE_TYPE);
        }
        if (!this.findChartHandleByNativeType(entry.chart, DATA_INTEGRITY_NATIVE_TYPE)) {
          this.withSyncGuard(entry, () => {
            entry.chart.addNativeIndicator(DATA_INTEGRITY_NATIVE_TYPE);
          });
        }
      }
    }

    return () => {
      this.unbindChart(chartId);
    };
  }

  unbindChart(chartId: string): void {
    const unsubs = this.chartUnsubs.get(chartId);
    if (unsubs) {
      for (const off of unsubs) {
        try {
          off();
        } catch {
          // Ignore teardown errors
        }
      }
      this.chartUnsubs.delete(chartId);
    }
    const entry = projectionRegistry.charts.get(chartId);
    if (entry) {
      entry.instances.clear();
      projectionRegistry.charts.delete(chartId);
    }
  }

  setChartMarket(chartId: string, instrumentId: string, timeframe: Timeframe): void {
    const entry = projectionRegistry.charts.get(chartId);
    if (!entry) return;
    entry.instrumentId = instrumentId;
    entry.timeframe = timeframe;
    entry.contractType = resolveContractTypeForSymbol(instrumentId, projectionRegistry.instruments);
    entry.marketData = {
      ...entry.marketData,
      timeframe,
      contractType: entry.contractType,
    };
    this.emitAll(chartId);
  }

  setChartReadOnly(
    chartId: string,
    readOnly: boolean,
    highlightBarRange: { readonly from: number; readonly to: number } | null = null,
  ): void {
    const entry = projectionRegistry.charts.get(chartId);
    if (!entry) return;
    entry.readOnly = readOnly;
    entry.highlightBarRange = readOnly ? highlightBarRange : null;
    if (this.autoManageNativeHandles && typeof entry.chart.addNativeIndicator === "function") {
      const existing = this.findChartHandleByNativeType(entry.chart, SNAPSHOT_REPLAY_NATIVE_TYPE);
      if (readOnly && !existing) {
        this.withSyncGuard(entry, () => {
          entry.chart.addNativeIndicator(SNAPSHOT_REPLAY_NATIVE_TYPE);
        });
      } else if (!readOnly && existing) {
        this.withSyncGuard(entry, () => {
          existing.remove();
        });
      }
    }
    this.emitAll(chartId);
  }

  syncOverlays(chartId: string, overlays: readonly ChartOverlay[]): void {
    const entry = projectionRegistry.charts.get(chartId);
    if (!entry) return;
    entry.overlays = overlays;
    this.emitCoreInstances(entry);
  }

  syncChartState(
    chartId: string,
    state: ChartStateResponse | SnapshotReplayPayload,
    options: SyncChartStateOptions = {},
  ): void {
    const entry = projectionRegistry.charts.get(chartId);
    if (!entry) return;

    const isSnapshotPayload = "snapshot" in state;
    entry.instrumentId = isSnapshotPayload ? state.snapshot.instrumentId : state.instrumentId;
    entry.timeframe = isSnapshotPayload ? state.snapshot.timeframe : state.timeframe;
    entry.contractType = resolveContractTypeForSymbol(
      entry.instrumentId,
      projectionRegistry.instruments,
    );
    entry.seriesByPlugin = state.seriesByPlugin;
    entry.seriesMetaByPlugin = state.seriesMetaByPlugin ?? {};
    entry.overlays = state.overlays;
    entry.signals = state.signals;
    if (options.highlightBarRange !== undefined) {
      entry.highlightBarRange = options.highlightBarRange;
    }

    if (!isSnapshotPayload && state.activePlugins.length > 0) {
      this.setPlugins(state.activePlugins);
    }

    if (this.autoManageNativeHandles) {
      this.reconcileCoreHandles(entry, isSnapshotPayload ? undefined : state.activePlugins);
    }

    this.emitCoreInstances(entry);
  }

  applyPluginEvaluated(
    chartId: string,
    event: Extract<CoreEvent, { readonly type: "plugin.evaluated" }>,
  ): void {
    const entry = projectionRegistry.charts.get(chartId);
    if (!entry || entry.readOnly) return;
    if (event.instrumentId !== entry.instrumentId || event.timeframe !== entry.timeframe) {
      return;
    }

    entry.seriesByPlugin = {
      ...entry.seriesByPlugin,
      [event.pluginId]: event.series,
    };
    if (event.seriesMeta) {
      entry.seriesMetaByPlugin = {
        ...entry.seriesMetaByPlugin,
        [event.pluginId]: event.seriesMeta,
      };
    }

    const retainedOther = entry.overlays.filter((ov) => ov.pluginId !== event.pluginId);
    entry.overlays = [...retainedOther, ...event.overlays];

    if (this.autoManageNativeHandles) {
      this.ensureCoreNativeHandle(entry, event.pluginId);
    }
    this.emitPluginInstances(entry, event.pluginId);
  }

  syncMarketData(chartId: string, data: MarketDataProjectionInput): void {
    const entry = projectionRegistry.charts.get(chartId);
    if (!entry) return;

    entry.marketData = {
      ...entry.marketData,
      ...data,
      timeframe: data.timeframe ?? entry.timeframe,
      contractType: data.contractType ?? entry.contractType,
    };
    if (data.enabledSubpanes) {
      entry.enabledMarketSubpanes = new Set(data.enabledSubpanes);
    }

    if (this.autoManageNativeHandles) {
      this.reconcileMarketSubpaneHandles(entry);
    }
    this.emitMarketInstances(entry);
  }

  setEnabledMarketSubpanes(
    chartId: string,
    keys: readonly MarketDataSubpaneKey[],
  ): void {
    const entry = projectionRegistry.charts.get(chartId);
    if (!entry) return;
    entry.enabledMarketSubpanes = new Set(keys);
    if (this.autoManageNativeHandles) {
      this.reconcileMarketSubpaneHandles(entry);
    }
    this.emitMarketInstances(entry);
  }

  emitAll(chartId: string): void {
    const entry = projectionRegistry.charts.get(chartId);
    if (!entry) return;
    for (const inst of entry.instances.values()) {
      inst.emitLatest();
    }
  }

  getBoundChartIds(): readonly string[] {
    return Array.from(projectionRegistry.charts.keys());
  }

  destroy(): void {
    for (const chartId of Array.from(projectionRegistry.charts.keys())) {
      this.unbindChart(chartId);
    }
  }

  private withSyncGuard(entry: ChartProjectionEntry, fn: () => void): void {
    entry.syncDepth += 1;
    try {
      fn();
    } finally {
      entry.syncDepth = Math.max(0, entry.syncDepth - 1);
    }
  }

  private async pushPluginConfigToGateway(
    pluginId: string,
    input: { readonly enabled: boolean; readonly params: Record<string, unknown> },
  ): Promise<void> {
    if (!this.gatewayClient) return;
    try {
      const updated = await this.gatewayClient.setPluginConfig(pluginId, input);
      const prev = projectionRegistry.pluginDescriptors.get(pluginId);
      if (prev) {
        projectionRegistry.pluginDescriptors.set(pluginId, {
          ...prev,
          config: updated,
        });
      }
      this.onPluginConfigSynced?.(pluginId, updated.enabled, updated.params);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.onError?.(err);
    }
  }

  private handleIndicatorVisibility(
    entry: ChartProjectionEntry,
    indicatorId: string,
    visible: boolean,
  ): void {
    if (entry.syncDepth > 0 || entry.readOnly) return;
    const handle = this.findChartHandleById(entry.chart, indicatorId);
    const nativeType = handle?.nativeType ?? entry.instances.get(indicatorId)?.nativeType;
    if (!nativeType) return;

    const corePluginId = nativeTypeToCorePlugin(nativeType);
    if (corePluginId) {
      const params = this.resolveCurrentParams(corePluginId, handle);
      void this.pushPluginConfigToGateway(corePluginId, { enabled: visible, params });
      return;
    }

    const marketKey = nativeTypeToMarketSubpane(nativeType);
    if (marketKey) {
      if (visible) entry.enabledMarketSubpanes.add(marketKey);
      else entry.enabledMarketSubpanes.delete(marketKey);
      entry.onMarketSubpaneToggle?.(marketKey, visible);
    }
  }

  private handleIndicatorRemoved(entry: ChartProjectionEntry, indicatorId: string): void {
    if (entry.syncDepth > 0 || entry.readOnly) return;
    const handle = this.findChartHandleById(entry.chart, indicatorId);
    const nativeType = handle?.nativeType ?? entry.instances.get(indicatorId)?.nativeType;
    if (!nativeType) return;

    const corePluginId = nativeTypeToCorePlugin(nativeType);
    if (corePluginId) {
      const params = this.resolveCurrentParams(corePluginId, handle);
      void this.pushPluginConfigToGateway(corePluginId, { enabled: false, params });
      return;
    }

    const marketKey = nativeTypeToMarketSubpane(nativeType);
    if (marketKey) {
      entry.enabledMarketSubpanes.delete(marketKey);
      entry.onMarketSubpaneToggle?.(marketKey, false);
    }
  }

  private resolveCurrentParams(
    pluginId: string,
    handle?: IndicatorHandle,
  ): Record<string, unknown> {
    const desc = projectionRegistry.pluginDescriptors.get(pluginId);
    if (desc && handle) {
      return velaInputsToCoreParams(desc.manifest.paramsSchema, handle.inputValues());
    }
    if (desc?.config?.params) {
      return { ...desc.config.params };
    }
    return {};
  }

  private findChartHandleById(
    chart: Vela,
    indicatorId: string,
  ): IndicatorHandle | undefined {
    try {
      return chart.indicators().find((h) => h.id === indicatorId);
    } catch {
      return undefined;
    }
  }

  private findChartHandleByNativeType(
    chart: Vela,
    nativeType: string,
  ): IndicatorHandle | undefined {
    try {
      return chart.indicators().find((h) => h.nativeType === nativeType);
    } catch {
      return undefined;
    }
  }

  private ensureCoreNativeHandle(entry: ChartProjectionEntry, pluginId: string): void {
    if (typeof entry.chart.addNativeIndicator !== "function") return;
    const nativeType = corePluginToNativeType(pluginId);
    const desc = projectionRegistry.pluginDescriptors.get(pluginId);
    if (!projectionRegistry.registeredNativeTypes.has(nativeType)) {
      if (!desc) {
        // Wait for setPlugins() to register the newly hot-reloaded plugin descriptor before
        // calling Vela addNativeIndicator, which otherwise leaves a dead stub handle.
        return;
      }
      registerNativeIndicator(buildCoreNativeDescriptor(pluginId, desc));
      projectionRegistry.registeredNativeTypes.add(nativeType);
    }
    const existing = this.findChartHandleByNativeType(entry.chart, nativeType);
    if (existing) {
      if (!existing.visible) {
        this.withSyncGuard(entry, () => existing.setVisible(true));
      }
      return;
    }
    const inputs = desc
      ? pluginParamsToDefaultInputs(desc.manifest.paramsSchema, desc.config?.params)
      : undefined;
    this.withSyncGuard(entry, () => {
      entry.chart.addNativeIndicator(nativeType, inputs ? { inputs } : undefined);
    });
  }

  private reconcileCoreHandles(
    entry: ChartProjectionEntry,
    activePlugins?: readonly PluginDescriptor[],
  ): void {
    if (typeof entry.chart.addNativeIndicator !== "function") return;

    const desiredPluginIds = new Set<string>();
    if (activePlugins) {
      for (const desc of activePlugins) {
        if (desc.config?.enabled !== false) {
          desiredPluginIds.add(desc.manifest.id);
        }
      }
    }
    for (const pluginId of Object.keys(entry.seriesByPlugin)) {
      if (!pluginId.startsWith("market-data.")) {
        desiredPluginIds.add(pluginId);
      }
    }
    for (const ov of entry.overlays) {
      if (ov.active && ov.pluginId) {
        desiredPluginIds.add(ov.pluginId);
      }
    }
    for (const sig of entry.signals) {
      desiredPluginIds.add(sig.pluginId);
    }

    for (const pluginId of desiredPluginIds) {
      const desc = projectionRegistry.pluginDescriptors.get(pluginId);
      if (desc?.config?.enabled === false && !entry.readOnly) {
        continue;
      }
      this.ensureCoreNativeHandle(entry, pluginId);
    }

    // Suspend/remove disabled or uninstalled non-builtin Core indicators
    if (activePlugins) {
      const activeIds = new Set(activePlugins.map((d) => d.manifest.id));
      const disabledIds = new Set(
        activePlugins.filter((d) => d.config?.enabled === false).map((d) => d.manifest.id),
      );
      for (const handle of entry.chart.indicators()) {
        const pluginId = handle.nativeType ? nativeTypeToCorePlugin(handle.nativeType) : null;
        if (
          pluginId &&
          (disabledIds.has(pluginId) ||
            (!activeIds.has(pluginId) &&
              !BUILTIN_CORE_PLUGIN_MAP.has(pluginId) &&
              !desiredPluginIds.has(pluginId)))
        ) {
          this.withSyncGuard(entry, () => {
            handle.remove();
          });
        }
      }
    }
  }

  private reconcileMarketSubpaneHandles(entry: ChartProjectionEntry): void {
    if (typeof entry.chart.addNativeIndicator !== "function") return;

    for (const key of MARKET_DATA_SUBPANE_KEYS) {
      const nativeType = marketSubpaneToNativeType(key);
      const handle = this.findChartHandleByNativeType(entry.chart, nativeType);
      const shouldEnable =
        entry.enabledMarketSubpanes.has(key) &&
        isMarketDataSubpaneAvailable(key, entry.contractType);

      if (shouldEnable) {
        if (!handle) {
          this.withSyncGuard(entry, () => {
            entry.chart.addNativeIndicator(nativeType);
          });
        } else if (!handle.visible) {
          this.withSyncGuard(entry, () => {
            handle.setVisible(true);
          });
        }
      } else if (handle) {
        this.withSyncGuard(entry, () => {
          handle.remove();
        });
      }
    }
  }

  private syncNativeInputsFromDescriptors(entry: ChartProjectionEntry): void {
    let handles: IndicatorHandle[] = [];
    try {
      handles = entry.chart.indicators();
    } catch {
      return;
    }
    for (const handle of handles) {
      const pluginId = handle.nativeType ? nativeTypeToCorePlugin(handle.nativeType) : null;
      if (!pluginId) continue;
      const desc = projectionRegistry.pluginDescriptors.get(pluginId);
      if (!desc) continue;
      const nextInputs = pluginParamsToDefaultInputs(
        desc.manifest.paramsSchema,
        desc.config?.params,
      );
      this.withSyncGuard(entry, () => {
        handle.setInputs(nextInputs);
      });
    }
  }

  private emitCoreInstances(entry: ChartProjectionEntry): void {
    for (const inst of entry.instances.values()) {
      if (inst.nativeType.startsWith(TALARIA_CORE_NATIVE_PREFIX)) {
        inst.emitLatest();
      }
    }
  }

  private emitPluginInstances(entry: ChartProjectionEntry, pluginId: string): void {
    const targetType = corePluginToNativeType(pluginId);
    for (const inst of entry.instances.values()) {
      if (inst.nativeType === targetType) {
        inst.emitLatest();
      }
    }
  }

  private emitMarketInstances(entry: ChartProjectionEntry): void {
    for (const inst of entry.instances.values()) {
      if (inst.nativeType.startsWith(TALARIA_MARKET_NATIVE_PREFIX)) {
        inst.emitLatest();
      }
    }
  }
}
