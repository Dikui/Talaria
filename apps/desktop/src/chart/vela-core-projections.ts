import { overlayCaption, levelWidth, statusColor } from "./overlay-lifecycle.js";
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
} from "@talaria/vela";
import {
  getNativeIndicator,
  msg,
  registerNativeIndicator,
  unregisterNativeIndicator,
  type NativeIndicator,
  type NativeIndicatorContext,
  type NativeIndicatorDescriptor,
  type NativeIndicatorOutput,
} from "@talaria/vela/plugin";
import type {
  BacktestReport,
  BarRecord,
  ChartOverlay,
  ContractType,
  CoreEvent,
  CoreIndicatorPoint,
  DerivativeRecord,
  Instrument,
  OutputSource,
  PluginInstanceDescriptor,
  PluginSeriesRenderMeta,
  PluginSignalDirection,
  PositionRound,
  SnapshotReplayInstance,
  SnapshotReplayPayload,
  Timeframe,
} from "@talaria/types";
import {
  isClassicPluginDescriptor,
  isPluginDescriptorEnabled,
  type ChartStateResponse,
  type PluginDescriptor,
  type PluginParamField,
  type TalariaGatewayClient,
} from "../renderer/lib/gateway-client.js";
import {
  MARKET_DATA_SUBPANE_KEYS,
  buildEffectiveChartSeries,
  isMarketDataSubpaneAvailable,
  type MarketDataSubpaneKey,
} from "../renderer/lib/market-data-subpanes.js";
import {
  getWorkbenchMessages,
  localizePluginOverlayTitle,
  localizePluginParamLabel,
  localizePluginSeriesLabel,
  type WorkbenchLocale,
} from "../renderer/lib/i18n.js";
import { isBosFollowThrough, isEditableDrawingOverlay } from "./overlay-drawing-codec.js";
import {
  buildActiveRoundBarrierPriceLines,
  projectBacktestReportToTradeExecutions,
} from "./execution-chart-helpers.js";
import { velaTimeframeToTalaria } from "./talaria-data-provider.js";

export const TALARIA_CORE_NATIVE_PREFIX = "talaria.core." as const;
export const TALARIA_MARKET_NATIVE_PREFIX = "talaria.market." as const;
export const TALARIA_REPLAY_INSTANCE_PREFIX = "talaria.replay." as const;
export const CLASSIC_PLUGIN_PREFIX = "classic." as const;
export const SNAPSHOT_REPLAY_NATIVE_TYPE = "talaria.core.snapshot-replay" as const;
export const BACKTEST_TRADES_NATIVE_TYPE = "talaria.backtest.trades" as const;
export const AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE =
  "talaria.core.agent-trajectory" as const;

const EXEMPT_CLASSIC_NATIVE_TYPES: ReadonlySet<string> = new Set([
  "volume",
  "vpvr",
  "correlation-coefficient",
  "correlation-log",
]);

export function toClassicPluginId(specType: string): string {
  return `${CLASSIC_PLUGIN_PREFIX}${specType}`;
}

export function fromClassicPluginId(pluginId: string): string | null {
  if (!pluginId.startsWith(CLASSIC_PLUGIN_PREFIX)) return null;
  const specType = pluginId.slice(CLASSIC_PLUGIN_PREFIX.length).trim();
  return specType.length > 0 ? specType : null;
}

export function isClassicPluginId(pluginId: string): boolean {
  return pluginId.startsWith(CLASSIC_PLUGIN_PREFIX);
}

export function isReplayInstanceNativeType(nativeType: string): boolean {
  return nativeType.startsWith(TALARIA_REPLAY_INSTANCE_PREFIX);
}

export function isExemptChartIndicatorNativeType(nativeType: string): boolean {
  return (
    EXEMPT_CLASSIC_NATIVE_TYPES.has(nativeType) ||
    nativeType.startsWith("correlation-") ||
    nativeType.startsWith(TALARIA_MARKET_NATIVE_PREFIX) ||
    nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE ||
    nativeType === BACKTEST_TRADES_NATIVE_TYPE ||
    nativeType === AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE ||
    isReplayInstanceNativeType(nativeType)
  );
}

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
    pluginId: "signal.pa-pullback",
    defaultTitle: "PA EMA20 Pullback (H1/H2 & L1/L2)",
    shortTitle: "PA-H1/H2",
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
  {
    pluginId: "structure.nison-zones",
    defaultTitle: "Nison Long-Body Zones & Windows",
    shortTitle: "NisonZ",
    paneHint: "price",
    overlay: true,
    perpetualOnly: false,
  },
  {
    pluginId: "signal.candlestick-patterns",
    defaultTitle: "Nison Candlestick Patterns",
    shortTitle: "Candles",
    paneHint: "price",
    overlay: true,
    perpetualOnly: false,
  },
  {
    pluginId: "signal.record-sessions",
    defaultTitle: "Record Sessions (Sakata Count)",
    shortTitle: "Record",
    paneHint: "new",
    overlay: false,
    perpetualOnly: false,
    defaultSeriesMeta: {
      recordHighCount: { label: "Record High Count", pane: "subpane", style: "histogram" },
      recordLowCount: { label: "Record Low Count", pane: "subpane", style: "histogram" },
    },
  },
  {
    pluginId: "indicator.three-line-break",
    defaultTitle: "Three-Line Break State",
    shortTitle: "TLB",
    paneHint: "new",
    overlay: false,
    perpetualOnly: false,
    defaultSeriesMeta: {
      tlbTrend: { label: "TLB Trend (+1/-1)", pane: "subpane", style: "histogram" },
      tlbStreak: { label: "TLB Streak", pane: "subpane", style: "line" },
      tlbReversalLevel: { label: "TLB Reversal Level", pane: "price", style: "line" },
    },
  },
  {
    pluginId: "indicator.renko-state",
    defaultTitle: "Renko State",
    shortTitle: "Renko",
    paneHint: "new",
    overlay: false,
    perpetualOnly: false,
    defaultSeriesMeta: {
      renkoTrend: { label: "Renko Trend (+1/-1)", pane: "subpane", style: "histogram" },
      renkoStreak: { label: "Renko Streak", pane: "subpane", style: "line" },
      renkoReversalLevel: { label: "Renko Flip Level", pane: "price", style: "line" },
    },
  },
  {
    pluginId: "indicator.kagi-state",
    defaultTitle: "Kagi State",
    shortTitle: "Kagi",
    paneHint: "new",
    overlay: false,
    perpetualOnly: false,
    defaultSeriesMeta: {
      kagiState: { label: "Kagi Yang/Yin (+1/-1)", pane: "subpane", style: "histogram" },
      kagiPivotTrendCount: { label: "Shoulder/Waist Trend Count", pane: "subpane", style: "line" },
      kagiYangYinRatio: { label: "Yang / Yin Length Ratio", pane: "subpane", style: "line" },
    },
  },
  {
    pluginId: "indicator.market-regime",
    defaultTitle: "Market Regime & BFTR",
    shortTitle: "Regime",
    paneHint: "new",
    overlay: false,
    perpetualOnly: false,
    defaultSeriesMeta: {
      regimeCode: { label: "Regime Code (+2..-2)", pane: "subpane", style: "histogram" },
      bftr: { label: "Breakout Follow-Through Rate (0..1)", pane: "subpane", style: "line" },
      cleanScore: { label: "Market Cleanliness Score (0..1)", pane: "subpane", style: "line" },
      volRatio: { label: "ATR Volatility Ratio (Short/Long)", pane: "subpane", style: "line" },
    },
  },
  {
    pluginId: "structure.trading-range",
    defaultTitle: "Trading Range (Double-Test Box)",
    shortTitle: "Range",
    paneHint: "price",
    overlay: true,
    perpetualOnly: false,
  },
  {
    pluginId: "signal.liquidity-sweep",
    defaultTitle: "Liquidity Sweep Reclaim & CHoCH",
    shortTitle: "Sweep",
    paneHint: "price",
    overlay: true,
    perpetualOnly: false,
  },
  {
    pluginId: "structure.auto-trendlines",
    defaultTitle: "Auto Trendlines & Channels",
    shortTitle: "AutoTL",
    paneHint: "price",
    overlay: true,
    perpetualOnly: false,
  },
  {
    pluginId: "structure.auto-fibonacci",
    defaultTitle: "Auto Fibonacci Retracement & Extensions",
    shortTitle: "AutoFib",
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
};

export function corePluginToNativeType(pluginId: string): string {
  return `${TALARIA_CORE_NATIVE_PREFIX}${pluginId}`;
}

export function nativeTypeToCorePlugin(nativeType: string): string | null {
  if (!nativeType.startsWith(TALARIA_CORE_NATIVE_PREFIX) || nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE) {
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
    nativeType.startsWith(TALARIA_MARKET_NATIVE_PREFIX) ||
    nativeType.startsWith(TALARIA_REPLAY_INSTANCE_PREFIX)
  );
}

export function resolvePrimarySeriesKey(
  pluginId: string,
  plugins?: readonly PluginDescriptor[],
  explicitMeta?: Readonly<Record<string, PluginSeriesRenderMeta>>,
): string | undefined {
  if (explicitMeta) {
    const keys = Object.keys(explicitMeta);
    if (keys.length > 0) return keys[0];
  }
  const desc =
    plugins?.find((p) => p.manifest.id === pluginId) ??
    projectionRegistry.pluginDescriptors.get(pluginId);
  if (desc?.manifest.seriesSchema) {
    const keys = Object.keys(desc.manifest.seriesSchema);
    if (keys.length > 0) return keys[0];
  }
  const builtinMeta = BUILTIN_CORE_PLUGIN_MAP.get(pluginId)?.defaultSeriesMeta;
  if (builtinMeta) {
    const keys = Object.keys(builtinMeta);
    if (keys.length > 0) return keys[0];
  }
  return fromClassicPluginId(pluginId) ?? undefined;
}

export function hasAlertableSeriesCapability(
  pluginId: string,
  plugins?: readonly PluginDescriptor[],
): boolean {
  const classicType = fromClassicPluginId(pluginId);
  if (classicType !== null) {
    if (isExemptChartIndicatorNativeType(classicType)) {
      return false;
    }
    const desc =
      plugins?.find((p) => p.manifest.id === pluginId) ??
      projectionRegistry.pluginDescriptors.get(pluginId);
    if (desc && desc.manifest.seriesSchema !== undefined) {
      return Object.keys(desc.manifest.seriesSchema).length > 0;
    }
    return true;
  }
  const desc =
    plugins?.find((p) => p.manifest.id === pluginId) ??
    projectionRegistry.pluginDescriptors.get(pluginId);
  if (desc?.manifest.seriesSchema && Object.keys(desc.manifest.seriesSchema).length > 0) {
    return true;
  }
  const builtinMeta = BUILTIN_CORE_PLUGIN_MAP.get(pluginId)?.defaultSeriesMeta;
  return Boolean(builtinMeta && Object.keys(builtinMeta).length > 0);
}

/**
 * Collects active classic and Core chart indicator instances from a `Vela` chart
 * for inclusion in manual `EvidenceSnapshot` freezes (`pluginInstances`).
 */
export function collectPluginInstancesFromChart(
  chart: Vela | null | undefined,
  plugins?: readonly PluginDescriptor[],
): PluginInstanceDescriptor[] {
  if (!chart || typeof chart.indicators !== "function") {
    return [];
  }
  let handles: IndicatorHandle[];
  try {
    handles = chart.indicators();
  } catch {
    return [];
  }

  const pluginMap = new Map<string, PluginDescriptor>(projectionRegistry.pluginDescriptors);
  if (plugins) {
    for (const p of plugins) {
      pluginMap.set(p.manifest.id, p);
    }
  }

  const result: PluginInstanceDescriptor[] = [];
  for (const handle of handles) {
    if (handle.source !== undefined || !handle.nativeType) {
      continue;
    }
    if (isExemptChartIndicatorNativeType(handle.nativeType)) {
      continue;
    }
    const corePluginId = nativeTypeToCorePlugin(handle.nativeType);
    const isClassic = corePluginId === null && !handle.nativeType.startsWith("talaria.");
    const pluginId = corePluginId ?? (isClassic ? toClassicPluginId(handle.nativeType) : null);
    if (!pluginId) {
      continue;
    }
    const desc = pluginMap.get(pluginId);
    let rawInputs: Record<string, InputValue> = {};
    try {
      rawInputs = typeof handle.inputValues === "function" ? handle.inputValues() : {};
    } catch {
      rawInputs = {};
    }
    const params = desc?.manifest.paramsSchema
      ? velaInputsToCoreParams(desc.manifest.paramsSchema, rawInputs)
      : { ...rawInputs };
    const displayName = handle.title || desc?.manifest.displayName;
    result.push({
      pluginId,
      instanceId: handle.id,
      ...(desc?.manifest.version ? { version: desc.manifest.version } : {}),
      enabled: handle.visible !== false,
      params,
      ...(isClassic ? { classic: true, source: "SCRIPT" as const } : {}),
      ...(displayName ? { displayName } : {}),
    });
  }
  return result;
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
  pluginId?: string,
  locale?: WorkbenchLocale,
): InputSchema[] {
  const effectiveLocale = locale ?? projectionRegistry.locale;
  const schemas: InputSchema[] = [];
  for (const [key, field] of Object.entries(paramsSchema)) {
    const title = localizePluginParamLabel(effectiveLocale, key, field.label ?? key, pluginId);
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

interface ProjectAlignedSeriesOptions {
  readonly instanceIdSuffix?: string;
  readonly preferredColor?: string;
  readonly colorOffset?: number;
}

function isCssColorString(val: unknown): val is string {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(trimmed) || /^rgba?\(/i.test(trimmed) || /^hsla?\(/i.test(trimmed);
}

function projectAlignedSeries(
  pluginId: string,
  points: readonly CoreIndicatorPoint[],
  barTimes: readonly number[],
  metaMap?: Readonly<Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>>,
  forcePane?: "price" | "subpane",
  seriesIdPrefix = "core",
  options?: ProjectAlignedSeriesOptions,
  locale?: WorkbenchLocale,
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
  const colorOffset = options?.colorOffset ?? 0;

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

    const color =
      colorIndex === 0 && isCssColorString(options?.preferredColor)
        ? options.preferredColor.trim()
        : SERIES_PALETTE[(colorIndex + colorOffset) % SERIES_PALETTE.length]!;
    colorIndex += 1;
    const isHistogram = meta.style === "histogram";
    const seriesId = options?.instanceIdSuffix
      ? `${seriesIdPrefix}:${pluginId}:${options.instanceIdSuffix}:${field}`
      : `${seriesIdPrefix}:${pluginId}:${field}`;

    const effectiveLocale = locale ?? projectionRegistry.locale;
    seriesList.push({
      id: seriesId,
      title: localizePluginSeriesLabel(
        effectiveLocale,
        pluginId,
        field,
        meta.label || `${pluginId} (${field})`,
      ),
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
  const buckets = new Map<string, MarkerPoint[]>();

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
    const position: MarkerPoint["position"] =
      dir === "bullish" ? "belowBar" : "aboveBar";
    const marker: MarkerPoint = {
      time: parsed.signal.tsEvent,
      position,
      shape: dir === "bullish" ? "arrowup" : dir === "bearish" ? "arrowdown" : "circle",
      color: SIGNAL_COLORS[dir],
      text: parsed.signal.signalName,
      size: "small",
    };
    const bucketKey = `${marker.time}:${position}`;
    const existing = buckets.get(bucketKey);
    if (existing) {
      existing.push(marker);
    } else {
      buckets.set(bucketKey, [marker]);
    }
  }

  if (buckets.size === 0) {
    return null;
  }

  const markers: MarkerPoint[] = [];
  for (const list of buckets.values()) {
    const primary = list[0]!;
    if (list.length === 1) {
      markers.push(primary);
    } else {
      markers.push({
        ...primary,
        text: `${primary.text ?? ""} (+${list.length - 1})`.trim(),
      });
    }
  }

  markers.sort((a, b) => a.time - b.time);
  const sigSuffix = projectionRegistry.locale === "zh-CN" ? "信号" : "Signals";
  return {
    id: `core:${pluginId}:signals`,
    title: `${title} ${sigSuffix}`,
    paneId: "price",
    overlay: true,
    kind: "markers",
    markers,
  };
}

function projectLineNumericPrice(
  t1: number,
  p1: number,
  t2: number,
  p2: number,
  targetTs: number,
  scaleMode: "linear" | "log",
): number | null {
  if (!Number.isFinite(p1) || !Number.isFinite(p2)) return null;
  if (t2 === t1) return p2;
  if (scaleMode === "log" && p1 > 0 && p2 > 0) {
    const ln1 = Math.log(p1);
    const ln2 = Math.log(p2);
    const rawLn = ln1 + ((ln2 - ln1) * (targetTs - t1)) / (t2 - t1);
    if (!Number.isFinite(rawLn) || Math.abs(rawLn) > 700) return null;
    const val = Math.exp(rawLn);
    return Number.isFinite(val) ? val : null;
  }
  const linearVal = p1 + ((p2 - p1) * (targetTs - t1)) / (t2 - t1);
  return Number.isFinite(linearVal) ? linearVal : null;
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
    const color = statusColor(overlay, SOURCE_COLORS[overlay.source]);
    const width = levelWidth(overlay);
    const caption = overlayCaption(overlay, overlay.source === "SCRIPT"
      ? localizePluginOverlayTitle(overlay.title, projectionRegistry.locale) : overlay.title);
    const g = overlay.geometry;
    switch (g.kind) {
      case "key_level": {
        const isAutoFib = overlay.pluginId === "structure.auto-fibonacci";
        const isFibExt = isAutoFib && overlay.overlayId.includes(":ext:");
        const isFibKey =
          isAutoFib &&
          (overlay.overlayId.includes(":ret:0.618:") ||
            overlay.overlayId.includes(":ret:0.5:"));
        const priceNum = Number(g.price);
        priceLines.push({
          id: overlay.overlayId,
          paneId: "price",
          price: priceNum,
          color,
          lineStyle: isFibExt
            ? "dotted"
            : overlay.source === "HUMAN"
              ? "solid"
              : "dashed",
          width: width ?? (overlay.source === "HUMAN" ? 2 : isFibKey ? 1.5 : 1),
          title: caption,
          ...(isFibExt ? { includeInAutoscale: false } : {}),
        });
        if (isAutoFib && Number.isFinite(priceNum) && overlay.title.trim().length > 0) {
          labels.push({
            id: `${overlay.overlayId}:label`,
            paneId: "price",
            xloc: "bar_time",
            x: lastTs,
            y: priceNum,
            yloc: "price",
            text: caption,
            style: "none",
            color,
            textColor: color,
            size: "tiny",
            textAlign: "left",
            fontFamily: "monospace",
            ...(forceOverlay ? { overlay: true } : {}),
          });
        }
        break;
      }
      case "zone":
      case "confluence_band": {
        const isAutoFibGp = overlay.pluginId === "structure.auto-fibonacci";
        const top = Number(g.upperPrice);
        const bottom = Number(g.lowerPrice);
        boxes.push({
          id: overlay.overlayId,
          paneId: "price",
          xloc: "bar_time",
          left: g.startTs,
          right: g.endTs ?? lastTs,
          top,
          bottom,
          // Match editable zones: the last bar is the right edge, with room for the title beyond it.
          extend: g.kind === "zone" || g.endTs ? "none" : "right",
          bgColor: isAutoFibGp ? `${color}33` : `${color}26`,
          borderColor: color,
          borderWidth: width ?? 1,
          borderStyle:
            g.kind === "confluence_band" || isAutoFibGp ? "dashed" : "solid",
          text: caption,
          textColor: color,
          textSize: "tiny",
          hAlign: g.kind === "zone" || isAutoFibGp ? "right" : "left",
          vAlign: g.kind === "zone" ? "center" : "top",
          ...(g.kind === "zone" ? { textOutsideRight: true } : {}),
          wrap: false,
          fontFamily: "monospace",
          bold: false,
          italic: false,
          ...(forceOverlay ? { overlay: true } : {}),
        });
        if (g.kind === "zone" && overlay.pluginId === "structure.trading-range") {
          const midPrice = (top + bottom) / 2;
          if (Number.isFinite(midPrice)) {
            lines.push({
              id: `${overlay.overlayId}:midline`,
              paneId: "price",
              xloc: "bar_time",
              x1: g.startTs,
              y1: midPrice,
              x2: g.endTs ?? lastTs,
              y2: midPrice,
              extend: "none",
              color,
              invisible: false,
              width: 1,
              style: "dashed",
              arrowLeft: false,
              arrowRight: false,
              ...(forceOverlay ? { overlay: true } : {}),
            });
          }
        }
        break;
      }
      case "trendline": {
        const isAutoTrendline = overlay.pluginId === "structure.auto-trendlines";
        const isChannelRail =
          isAutoTrendline && overlay.overlayId.includes(":channel_");
        const startPriceNum = Number(g.start.price);
        const endPriceNum = Number(g.end.price);
        const scaleMode = g.priceScaleMode;
        lines.push({
          id: overlay.overlayId,
          paneId: "price",
          xloc: "bar_time",
          x1: g.start.ts,
          y1: startPriceNum,
          x2: g.end.ts,
          y2: endPriceNum,
          extend: g.extendRight ? "right" : "none",
          ...(scaleMode !== undefined ? { priceScaleMode: scaleMode } : {}),
          color,
          invisible: false,
          width: width ?? (isChannelRail ? 1.5 : 2),
          style: isChannelRail
            ? "dotted"
            : overlay.source === "HUMAN"
              ? "solid"
              : "dashed",
          arrowLeft: false,
          arrowRight: false,
          ...(forceOverlay ? { overlay: true } : {}),
        });
        if (isAutoTrendline && overlay.title.trim().length > 0) {
          const labelTs =
            g.extendRight && lastTs > g.end.ts ? lastTs : g.end.ts;
          const labelPrice = projectLineNumericPrice(
            g.start.ts,
            startPriceNum,
            g.end.ts,
            endPriceNum,
            labelTs,
            scaleMode ?? "linear",
          );
          if (labelPrice !== null) {
            labels.push({
              id: `${overlay.overlayId}:label`,
              paneId: "price",
              xloc: "bar_time",
              x: labelTs,
              y: labelPrice,
              yloc: "price",
              text: caption,
              style: "none",
              color,
              textColor: color,
              size: "tiny",
              textAlign: "left",
              fontFamily: "monospace",
              ...(forceOverlay ? { overlay: true } : {}),
            });
          }
        }
        break;
      }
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
            ...(g.priceScaleMode !== undefined ? { priceScaleMode: g.priceScaleMode } : {}),
            color,
            invisible: false,
            width: width ?? 1.5,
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
            ...(g.priceScaleMode !== undefined ? { priceScaleMode: g.priceScaleMode } : {}),
            color,
            invisible: false,
            width: width ?? 1.5,
            style: overlay.source === "HUMAN" ? "solid" : "dashed",
            arrowLeft: false,
            arrowRight: false,
            ...(forceOverlay ? { overlay: true } : {}),
          },
        );
        break;
      case "annotation": {
        const isTrigger = overlay.overlayId.startsWith("replay-trigger:");
        const follow = isBosFollowThrough(overlay);
        const isShort = follow ? overlay.title.startsWith("Bearish BOS") : /\bSHORT\b/i.test(g.text);
        labels.push({
          id: overlay.overlayId,
          paneId: "price",
          xloc: "bar_time",
          x: g.anchor.ts,
          y: Number(g.anchor.price),
          yloc: "price",
          text: follow ? localizePluginOverlayTitle(g.text, projectionRegistry.locale) : g.text,
          ...(follow ? { tooltip: localizePluginOverlayTitle(overlay.title, projectionRegistry.locale) } : {}),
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
 * Projects one of the 3 Category-1 raw market-data subpanes (`oi`, `rates`, `ratio`)
 * into a Vela `NativeIndicatorOutput`.
 */
export function projectMarketSubpaneOutput(
  input: ProjectMarketSubpaneInput,
): NativeIndicatorOutput {
  const spec = RAW_MARKET_SUBPANE_SPECS[input.key];
  const barTimes = input.chartBars.map((b) => b.time);
  const prealigned = input.marketData.prealignedSeriesByPlugin?.[spec.seriesPluginKey];

  if (prealigned) {
    const msgs = getWorkbenchMessages(projectionRegistry.locale);
    const localizedFallbackMeta: Record<string, PluginSeriesRenderMeta> = {};
    for (const [k, v] of Object.entries(spec.seriesMeta)) {
      localizedFallbackMeta[k] = {
        ...v,
        label:
          projectionRegistry.locale === "zh-CN"
            ? k === "openInterestUsd"
              ? `${msgs.derivOi} (USDT)`
              : k === "basisBps"
                ? `${msgs.derivBasis} (bps)`
                : k === "fundingBps"
                  ? `${msgs.derivFunding} (bps)`
                  : k === "topTraderLsRatio"
                    ? msgs.derivTopLs
                    : v.label
            : v.label,
      };
    }
    const series = projectAlignedSeries(
      spec.seriesPluginKey,
      prealigned,
      barTimes,
      {
        [spec.seriesPluginKey]:
          input.marketData.prealignedSeriesMetaByPlugin?.[spec.seriesPluginKey] ??
          localizedFallbackMeta,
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
  replayInstances: readonly SnapshotReplayInstance[] | null;
  readonly replayNativeTypes: Set<string>;
  marketData: MarketDataProjectionInput;
  enabledMarketSubpanes: Set<MarketDataSubpaneKey>;
  readOnly: boolean;
  highlightBarRange: { readonly from: number; readonly to: number } | null;
  backtestReplayReport: BacktestReport | null;
  activeExecutionRounds: readonly PositionRound[];
  trajectoryBackgrounds: readonly Background[];
  trajectoryPriceLines: readonly PriceLine[];
  syncDepth: number;
  readonly instances: Map<string, ActiveNativeInstance>;
  readonly recentlyStoppedInstances: Map<
    string,
    { readonly nativeType: string; readonly inputs: Record<string, InputValue> }
  >;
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
  locale: WorkbenchLocale = "en";

  setLocale(locale: WorkbenchLocale): void {
    this.locale = locale;
  }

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
  const schemaEntries = Object.values(descriptor?.manifest.seriesSchema ?? {});
  const schemaPaneOverlay =
    schemaEntries.length > 0 ? schemaEntries.some((s) => s.pane === "price") : undefined;
  const isOverlay =
    builtin?.overlay ??
    schemaPaneOverlay ??
    (descriptor?.manifest.kind === "structure" || descriptor?.manifest.kind === "signal");
  const paneHint: "price" | "new" = builtin?.paneHint ?? (isOverlay ? "price" : "new");
  const perpetualOnly = builtin?.perpetualOnly ?? false;

  return {
    type: nativeType,
    title: msg(nativeType, displayName),
    shortTitle: msg(`${nativeType}.short`, shortTitle),
    paneHint,
    overlay: isOverlay,
    inputsSchema: () => pluginParamsToVelaInputsSchema(paramsSchema, pluginId),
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
            boundEntry.recentlyStoppedInstances.delete(nextCtx.id);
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
            const prev = boundEntry.instances.get(ctx.id);
            boundEntry.recentlyStoppedInstances.set(ctx.id, {
              nativeType,
              inputs: prev ? { ...prev.inputs } : { ...inputs },
            });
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
        const mountedReplayPluginIds = new Set(
          (entry.replayInstances ?? []).map((inst) => inst.pluginId),
        );
        const unassignedOverlays = entry.overlays.filter((ov) => {
          if (!ov.active) return false;
          if (!ov.pluginId || ov.overlayId.startsWith("replay-trigger:")) return true;
          return !mountedReplayPluginIds.has(ov.pluginId);
        });
        ctx.emit(
          projectCorePluginOutput({
            pluginId: "__snapshot_replay__",
            title: "Snapshot Replay",
            bars: ctx.bars(),
            seriesByPlugin: {},
            overlays: unassignedOverlays,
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

function buildBacktestTradesNativeDescriptor(): NativeIndicatorDescriptor {
  return {
    type: BACKTEST_TRADES_NATIVE_TYPE,
    title: msg(BACKTEST_TRADES_NATIVE_TYPE, "Execution & Backtest Markers"),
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
        if (!entry) {
          ctx.emit({ series: [] });
          return;
        }
        boundEntry = entry;
        const trades = entry.backtestReplayReport
          ? projectBacktestReportToTradeExecutions(
              entry.backtestReplayReport,
              projectionRegistry.locale,
            )
          : [];
        const priceLines = buildActiveRoundBarrierPriceLines(
          entry.activeExecutionRounds,
          entry.instrumentId,
          projectionRegistry.locale,
        );
        ctx.emit({
          series: [],
          priceLines,
          trades,
        });
      };

      return {
        start(nextCtx) {
          ctx = nextCtx;
          suspended = false;
          boundEntry = projectionRegistry.findEntryForNativeContext(nextCtx);
          if (boundEntry) {
            boundEntry.instances.set(nextCtx.id, {
              nativeType: BACKTEST_TRADES_NATIVE_TYPE,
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

function buildAgentTrajectoryOverlayNativeDescriptor(): NativeIndicatorDescriptor {
  return {
    type: AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE,
    title: msg(AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE, "AI Trajectory Bands & Lines"),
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
        if (!entry) {
          ctx.emit({ series: [] });
          return;
        }
        boundEntry = entry;
        const backgrounds = entry.trajectoryBackgrounds;
        const priceLines = entry.trajectoryPriceLines;
        ctx.emit({
          series: [],
          backgrounds: [...backgrounds],
          ...(priceLines.length > 0 ? { priceLines: [...priceLines] } : {}),
        });
      };

      return {
        start(nextCtx) {
          ctx = nextCtx;
          suspended = false;
          boundEntry = projectionRegistry.findEntryForNativeContext(nextCtx);
          if (boundEntry) {
            boundEntry.instances.set(nextCtx.id, {
              nativeType: AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE,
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
            boundEntry.recentlyStoppedInstances.delete(nextCtx.id);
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
            boundEntry.recentlyStoppedInstances.set(ctx.id, {
              nativeType,
              inputs: {},
            });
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

  const allPluginIds = new Set<string>(BUILTIN_CORE_PLUGINS.map((p) => p.pluginId));
  for (const [pluginId, desc] of projectionRegistry.pluginDescriptors.entries()) {
    if (!isClassicPluginDescriptor(desc) && !isClassicPluginId(pluginId)) {
      allPluginIds.add(pluginId);
    }
  }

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

  registerNativeIndicator(buildBacktestTradesNativeDescriptor());
  projectionRegistry.registeredNativeTypes.add(BACKTEST_TRADES_NATIVE_TYPE);
  registeredThisCall.push(BACKTEST_TRADES_NATIVE_TYPE);

  registerNativeIndicator(buildAgentTrajectoryOverlayNativeDescriptor());
  projectionRegistry.registeredNativeTypes.add(AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE);
  registeredThisCall.push(AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE);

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

function replayInstanceNativeType(chartId: string, instanceId: string): string {
  return `${TALARIA_REPLAY_INSTANCE_PREFIX}${chartId}::${instanceId}`;
}

function resolveReplayInstancesFromPayload(
  payload: SnapshotReplayPayload,
): SnapshotReplayInstance[] | null {
  if (payload.instances !== undefined) {
    return [...payload.instances];
  }
  const byInst = payload.seriesByInstance;
  if (!byInst || Object.keys(byInst).length === 0) {
    return null;
  }

  const ctxList = payload.snapshot.pluginContext ?? [];
  const synthesized: SnapshotReplayInstance[] = [];
  const usedCtxIndices = new Set<number>();

  for (const [instanceKey, series] of Object.entries(byInst)) {
    let matchedIdx = ctxList.findIndex(
      (c, i) => !usedCtxIndices.has(i) && (c.instanceId === instanceKey || c.pluginId === instanceKey),
    );
    if (matchedIdx >= 0) {
      usedCtxIndices.add(matchedIdx);
    }
    const ctxEntry = matchedIdx >= 0 ? ctxList[matchedIdx] : undefined;
    const hashIdx = instanceKey.indexOf("#");
    const inferredPluginId =
      ctxEntry?.pluginId ?? (hashIdx > 0 ? instanceKey.slice(0, hashIdx) : instanceKey);
    const seriesMeta =
      payload.seriesMetaByInstance?.[instanceKey] ?? payload.seriesMetaByPlugin[inferredPluginId];
    const overlays = payload.overlays.filter((ov) => ov.pluginId === inferredPluginId);
    const signals = payload.signals.filter(
      (sig) =>
        sig.pluginId === inferredPluginId &&
        (sig.instanceId === undefined || sig.instanceId === (ctxEntry?.instanceId ?? instanceKey)),
    );
    synthesized.push({
      pluginId: inferredPluginId,
      instanceId: instanceKey,
      version: ctxEntry?.version ?? "0.1.0",
      params: ctxEntry?.params ?? {},
      ...(ctxEntry?.classic !== undefined ? { classic: ctxEntry.classic } : {}),
      ...(ctxEntry?.displayName !== undefined ? { displayName: ctxEntry.displayName } : {}),
      ...(ctxEntry?.source !== undefined ? { source: ctxEntry.source } : {}),
      series,
      ...(seriesMeta ? { seriesMeta } : {}),
      overlays,
      signals,
    });
  }

  return synthesized;
}

const NON_SUMMARY_PARAM_KEYS = new Set([
  "color",
  "bullColor",
  "bearColor",
  "zeroColor",
  "upColor",
  "downColor",
  "highColor",
  "lowColor",
  "lineWidth",
  "width",
]);

function formatReplayInstanceTitle(inst: SnapshotReplayInstance): {
  readonly title: string;
  readonly shortTitle: string;
} {
  const desc = projectionRegistry.pluginDescriptors.get(inst.pluginId);
  const builtin = BUILTIN_CORE_PLUGIN_MAP.get(inst.pluginId);
  const classicType = fromClassicPluginId(inst.pluginId);
  const nativeMeta = classicType ? getNativeIndicator(classicType) : undefined;
  const baseTitle =
    inst.displayName ??
    desc?.manifest.displayName ??
    builtin?.defaultTitle ??
    nativeMeta?.title ??
    inst.pluginId;
  const shortBase =
    builtin?.shortTitle ??
    nativeMeta?.shortTitle ??
    (classicType ? classicType.toUpperCase() : baseTitle);

  const summaryVals: string[] = [];
  for (const [k, v] of Object.entries(inst.params ?? {})) {
    if (NON_SUMMARY_PARAM_KEYS.has(k) || isCssColorString(v)) continue;
    if (typeof v === "number" || typeof v === "string") {
      const s = String(v).trim();
      if (s.length > 0 && s.length <= 12) {
        summaryVals.push(s);
      }
    }
    if (summaryVals.length >= 3) break;
  }

  const suffix = summaryVals.length > 0 ? ` (${summaryVals.join(", ")})` : "";
  return {
    title: `${baseTitle}${suffix}`,
    shortTitle: `${shortBase}${suffix}`,
  };
}

function resolveReplayInstanceOverlayFlag(inst: SnapshotReplayInstance): boolean {
  if (inst.seriesMeta) {
    const entries = Object.values(inst.seriesMeta);
    if (entries.length > 0) {
      if (entries.some((m) => m.pane === "price")) return true;
      if (entries.every((m) => m.pane === "subpane")) return false;
    }
  }
  const builtin = BUILTIN_CORE_PLUGIN_MAP.get(inst.pluginId);
  if (builtin) return builtin.overlay;
  const classicType = fromClassicPluginId(inst.pluginId);
  if (classicType) {
    const nativeMeta = getNativeIndicator(classicType);
    if (nativeMeta) return nativeMeta.overlay;
  }
  const desc = projectionRegistry.pluginDescriptors.get(inst.pluginId);
  if (desc?.manifest.seriesSchema) {
    const entries = Object.values(desc.manifest.seriesSchema);
    if (entries.length > 0) {
      return entries.some((m) => m.pane === "price");
    }
  }
  if (desc && (desc.manifest.kind === "structure" || desc.manifest.kind === "signal")) {
    return true;
  }
  return inst.overlays.length > 0;
}

function replayParamsToInputsSchema(params: Readonly<Record<string, unknown>>): InputSchema[] {
  const schema: InputSchema[] = [];
  for (const [key, val] of Object.entries(params)) {
    if (typeof val === "number") {
      schema.push({
        key,
        title: key,
        type: Number.isInteger(val) ? "int" : "float",
        defval: val,
      });
    } else if (typeof val === "boolean") {
      schema.push({ key, title: key, type: "bool", defval: val });
    } else {
      schema.push({ key, title: key, type: "string", defval: val === undefined ? "" : String(val) });
    }
  }
  return schema;
}

function replayParamsToDefaultInputs(
  params: Readonly<Record<string, unknown>>,
): Record<string, InputValue> {
  const out: Record<string, InputValue> = {};
  for (const [key, val] of Object.entries(params)) {
    if (typeof val === "number" || typeof val === "boolean" || typeof val === "string") {
      out[key] = val;
    } else if (val !== undefined && val !== null) {
      out[key] = String(val);
    }
  }
  return out;
}

function buildReplayInstanceNativeDescriptor(
  chartId: string,
  inst: SnapshotReplayInstance,
  instanceIdx: number,
  useInstanceSuffix: boolean,
  allowPluginOverlayFallback: boolean,
): NativeIndicatorDescriptor {
  const nativeType = replayInstanceNativeType(chartId, inst.instanceId);
  const { title, shortTitle } = formatReplayInstanceTitle(inst);
  const isOverlay = resolveReplayInstanceOverlayFlag(inst);
  const preferredColor =
    typeof inst.params?.color === "string"
      ? inst.params.color
      : typeof inst.params?.bullColor === "string"
        ? inst.params.bullColor
        : undefined;

  return {
    type: nativeType,
    title,
    shortTitle,
    paneHint: isOverlay ? "price" : "new",
    overlay: isOverlay,
    legend: true,
    inputsSchema: () => replayParamsToInputsSchema(inst.params),
    defaultInputs: () => replayParamsToDefaultInputs(inst.params),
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
        const bars = ctx.bars();
        const barTimes = bars.map((b) => b.time);
        const lastTs = barTimes[barTimes.length - 1] ?? 0;

        const metaMap: Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>> = {};
        if (inst.seriesMeta) {
          metaMap[inst.pluginId] = inst.seriesMeta;
        } else if (entry.seriesMetaByPlugin[inst.pluginId]) {
          metaMap[inst.pluginId] = entry.seriesMetaByPlugin[inst.pluginId]!;
        }

        const lineSeries = projectAlignedSeries(
          inst.pluginId,
          inst.series,
          barTimes,
          metaMap,
          undefined,
          "core",
          {
            ...(useInstanceSuffix ? { instanceIdSuffix: inst.instanceId } : {}),
            ...(preferredColor ? { preferredColor } : {}),
            colorOffset: instanceIdx,
          },
        );
        const series: SeriesSpec[] = [...lineSeries];

        const signalsSource =
          inst.signals.length > 0
            ? inst.signals
            : allowPluginOverlayFallback
              ? entry.signals
              : [];
        const markerSeries = projectSignalsToMarkerSeries(
          inst.pluginId,
          title,
          signalsSource,
          barTimes,
        );
        if (markerSeries) {
          series.push(markerSeries);
        }

        const activeOverlayIds = new Set(entry.overlays.filter((ov) => ov.active).map((ov) => ov.overlayId));
        const instOverlays =
          inst.overlays.length > 0
            ? inst.overlays.filter((ov) => ov.active && (activeOverlayIds.size === 0 || activeOverlayIds.has(ov.overlayId)))
            : allowPluginOverlayFallback
              ? entry.overlays.filter((ov) => ov.active && ov.pluginId === inst.pluginId)
              : [];

        const primitives = projectOverlaysToNativePrimitives(instOverlays, lastTs, !isOverlay);
        ctx.emit({
          series,
          ...primitives,
        });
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
              inputs: replayParamsToDefaultInputs(inst.params),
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

export interface VelaCoreProjectionControllerOptions {
  readonly gatewayClient?: TalariaGatewayClient;
  readonly instruments?: readonly Instrument[];
  readonly plugins?: readonly PluginDescriptor[];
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

  setLocale(locale: WorkbenchLocale): void {
    projectionRegistry.setLocale(locale);
    for (const entry of projectionRegistry.charts.values()) {
      for (const inst of entry.instances.values()) {
        if (!inst.suspended) {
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
    const nextPluginIds = new Set(
      plugins.filter((d) => !isClassicPluginDescriptor(d)).map((d) => d.manifest.id),
    );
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
      if (isClassicPluginDescriptor(desc)) continue;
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
      replayInstances: null,
      replayNativeTypes: new Set(),
      marketData: {
        timeframe: initial.timeframe,
        contractType: initial.contractType,
      },
      enabledMarketSubpanes: new Set(initial.enabledMarketSubpanes ?? []),
      readOnly: false,
      highlightBarRange: null,
      backtestReplayReport: null,
      activeExecutionRounds: [],
      trajectoryBackgrounds: [],
      trajectoryPriceLines: [],
      syncDepth: 0,
      instances: new Map(),
      recentlyStoppedInstances: new Map(),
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
      this.unregisterEntryReplayNativeTypes(entry);
      entry.instances.clear();
      entry.recentlyStoppedInstances.clear();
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
    if (!readOnly) {
      entry.replayInstances = null;
      this.clearReplayInstanceHandles(entry);
    }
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
    this.emitReplayInstances(entry);
  }

  syncChartState(
    chartId: string,
    state: ChartStateResponse | SnapshotReplayPayload,
    options: SyncChartStateOptions = {},
  ): void {
    const entry = projectionRegistry.charts.get(chartId);
    if (!entry) return;

    const isSnapshotPayload = "snapshot" in state;
    if (isSnapshotPayload) {
      entry.readOnly = true;
    }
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

    if (!isSnapshotPayload) {
      entry.replayInstances = null;
      if (state.activePlugins.length > 0) {
        this.setPlugins(state.activePlugins);
      }
      if (this.autoManageNativeHandles) {
        this.clearReplayInstanceHandles(entry);
        this.reconcileCoreHandles(entry, state.activePlugins);
      }
      this.emitCoreInstances(entry);
      return;
    }

    const replayInstances = resolveReplayInstancesFromPayload(state);
    entry.replayInstances = replayInstances;
    if (replayInstances !== null) {
      if (this.autoManageNativeHandles) {
        this.reconcileReplayInstanceHandles(entry, replayInstances);
      }
      this.emitReplayInstances(entry);
      this.emitCoreInstances(entry);
      return;
    }

    if (this.autoManageNativeHandles) {
      this.clearReplayInstanceHandles(entry);
      this.reconcileCoreHandles(entry, undefined);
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
    const desc = projectionRegistry.pluginDescriptors.get(event.pluginId);
    if (desc && !isPluginDescriptorEnabled(desc)) {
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

  setBacktestTradeReplay(chartId: string, report: BacktestReport | null): void {
    const entry = projectionRegistry.charts.get(chartId);
    if (!entry) return;
    entry.backtestReplayReport = report;
    this.reconcileBacktestTradesHandle(entry);
  }

  setActiveExecutionRounds(chartId: string, rounds: readonly PositionRound[]): void {
    const entry = projectionRegistry.charts.get(chartId);
    if (!entry) return;
    entry.activeExecutionRounds = [...rounds];
    this.reconcileBacktestTradesHandle(entry);
  }

  setTrajectoryOverlay(
    chartId: string,
    backgrounds: readonly Background[],
    priceLines: readonly PriceLine[],
  ): void {
    const entry = projectionRegistry.charts.get(chartId);
    if (!entry) return;
    entry.trajectoryBackgrounds = [...backgrounds];
    entry.trajectoryPriceLines = [...priceLines];
    this.reconcileAgentTrajectoryOverlayHandle(entry);
  }

  private reconcileAgentTrajectoryOverlayHandle(entry: ChartProjectionEntry): void {
    const needsHandle =
      entry.trajectoryBackgrounds.length > 0 || entry.trajectoryPriceLines.length > 0;
    if (this.autoManageNativeHandles && typeof entry.chart.addNativeIndicator === "function") {
      const handle = this.findChartHandleByNativeType(
        entry.chart,
        AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE,
      );
      if (needsHandle && !handle) {
        this.withSyncGuard(entry, () => {
          entry.chart.addNativeIndicator(AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE);
        });
      } else if (!needsHandle && handle) {
        this.withSyncGuard(entry, () => {
          handle.remove();
        });
      }
    }
    for (const inst of entry.instances.values()) {
      if (inst.nativeType === AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE) {
        inst.emitLatest();
      }
    }
  }

  private reconcileBacktestTradesHandle(entry: ChartProjectionEntry): void {
    const needsHandle =
      entry.backtestReplayReport !== null ||
      entry.activeExecutionRounds.some(
        (r) =>
          r.instrumentId === entry.instrumentId &&
          r.status !== "CLOSED" &&
          r.status !== "CANCELLED" &&
          r.status !== "LIQUIDATED",
      );
    if (this.autoManageNativeHandles && typeof entry.chart.addNativeIndicator === "function") {
      const handle = this.findChartHandleByNativeType(entry.chart, BACKTEST_TRADES_NATIVE_TYPE);
      if (needsHandle && !handle) {
        this.withSyncGuard(entry, () => {
          entry.chart.addNativeIndicator(BACKTEST_TRADES_NATIVE_TYPE);
        });
      } else if (!needsHandle && handle) {
        this.withSyncGuard(entry, () => {
          handle.remove();
        });
      }
    }
    for (const inst of entry.instances.values()) {
      if (inst.nativeType === BACKTEST_TRADES_NATIVE_TYPE) {
        inst.emitLatest();
      }
    }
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
    const stopped = entry.recentlyStoppedInstances.get(indicatorId);
    entry.recentlyStoppedInstances.delete(indicatorId);
    if (entry.syncDepth > 0 || entry.readOnly) return;
    const handle = this.findChartHandleById(entry.chart, indicatorId);
    const nativeType =
      handle?.nativeType ?? entry.instances.get(indicatorId)?.nativeType ?? stopped?.nativeType;
    if (!nativeType) return;

    const corePluginId = nativeTypeToCorePlugin(nativeType);
    if (corePluginId) {
      const desc = projectionRegistry.pluginDescriptors.get(corePluginId);
      const params = handle
        ? this.resolveCurrentParams(corePluginId, handle)
        : stopped && desc
          ? velaInputsToCoreParams(desc.manifest.paramsSchema, stopped.inputs)
          : { ...(desc?.config?.params ?? {}) };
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
        if (isClassicPluginDescriptor(desc)) continue;
        if (isPluginDescriptorEnabled(desc)) {
          desiredPluginIds.add(desc.manifest.id);
        }
      }
    }
    for (const pluginId of Object.keys(entry.seriesByPlugin)) {
      if (!pluginId.startsWith("market-data.") && (!isClassicPluginId(pluginId) || entry.readOnly)) {
        desiredPluginIds.add(pluginId);
      }
    }
    for (const ov of entry.overlays) {
      if (ov.active && ov.pluginId && (!isClassicPluginId(ov.pluginId) || entry.readOnly)) {
        desiredPluginIds.add(ov.pluginId);
      }
    }
    for (const sig of entry.signals) {
      if (!isClassicPluginId(sig.pluginId) || entry.readOnly) {
        desiredPluginIds.add(sig.pluginId);
      }
    }

    for (const pluginId of desiredPluginIds) {
      const desc = projectionRegistry.pluginDescriptors.get(pluginId);
      if (desc && !isPluginDescriptorEnabled(desc) && !entry.readOnly) {
        continue;
      }
      this.ensureCoreNativeHandle(entry, pluginId);
    }

    // Suspend/remove disabled or uninstalled non-builtin Core indicators
    if (activePlugins) {
      const activeIds = new Set(activePlugins.map((d) => d.manifest.id));
      const disabledIds = new Set(
        activePlugins.filter((d) => !isPluginDescriptorEnabled(d)).map((d) => d.manifest.id),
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
      if (!desc || !isPluginDescriptorEnabled(desc)) continue;
      const nextInputs = pluginParamsToDefaultInputs(
        desc.manifest.paramsSchema,
        desc.config?.params,
      );
      if (typeof handle.setInputs === "function") {
        this.withSyncGuard(entry, () => {
          handle.setInputs(nextInputs);
        });
      }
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

  private unregisterEntryReplayNativeTypes(entry: ChartProjectionEntry): void {
    for (const nativeType of Array.from(entry.replayNativeTypes)) {
      unregisterNativeIndicator(nativeType);
      entry.replayNativeTypes.delete(nativeType);
    }
  }

  private clearReplayInstanceHandles(entry: ChartProjectionEntry): void {
    try {
      for (const handle of entry.chart.indicators()) {
        if (handle.nativeType && isReplayInstanceNativeType(handle.nativeType)) {
          this.withSyncGuard(entry, () => {
            handle.remove();
          });
        }
      }
    } catch {
      // Ignore mock chart indicator iteration failures
    }
    this.unregisterEntryReplayNativeTypes(entry);
  }

  private reconcileReplayInstanceHandles(
    entry: ChartProjectionEntry,
    replayInstances: readonly SnapshotReplayInstance[],
  ): void {
    this.clearReplayInstanceHandles(entry);
    // Remove live Core handles during replay so only snapshot-recorded instances show.
    try {
      for (const handle of entry.chart.indicators()) {
        if (
          handle.nativeType &&
          handle.nativeType.startsWith(TALARIA_CORE_NATIVE_PREFIX) &&
          handle.nativeType !== SNAPSHOT_REPLAY_NATIVE_TYPE
        ) {
          this.withSyncGuard(entry, () => {
            handle.remove();
          });
        }
      }
    } catch {
      // Ignore mock chart indicator iteration failures
    }
    if (typeof entry.chart.addNativeIndicator !== "function") return;

    const countsByPlugin = new Map<string, number>();
    for (const inst of replayInstances) {
      countsByPlugin.set(inst.pluginId, (countsByPlugin.get(inst.pluginId) ?? 0) + 1);
    }

    replayInstances.forEach((inst, idx) => {
      const count = countsByPlugin.get(inst.pluginId) ?? 1;
      const useSuffix = count > 1 || inst.instanceId !== inst.pluginId;
      const descriptor = buildReplayInstanceNativeDescriptor(
        entry.chartId,
        inst,
        idx,
        useSuffix,
        count === 1,
      );
      registerNativeIndicator(descriptor);
      entry.replayNativeTypes.add(descriptor.type);
      this.withSyncGuard(entry, () => {
        entry.chart.addNativeIndicator(descriptor.type);
      });
    });
  }

  private emitReplayInstances(entry: ChartProjectionEntry): void {
    for (const inst of entry.instances.values()) {
      if (isReplayInstanceNativeType(inst.nativeType)) {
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
