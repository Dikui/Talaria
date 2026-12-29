import {
  assertDecimalStr,
  type BarRecord,
  type ContractType,
  type CoreIndicatorPoint,
  type DecimalStr,
  type DerivativeRecord,
  type MarketDataSeriesPoint,
  type MarketDataSeriesProjection,
  type PluginSeriesRenderMeta,
  type Timeframe,
} from "@talaria/types";
import {
  alignDerivativesToBar,
  buildDerivativeIndex,
  ensureSortedBars,
} from "./chart-telemetry.js";

export const MARKET_DATA_SUBPANE_KEYS = [
  "oi",
  "rates",
  "ratio",
  "cvd-usd",
] as const;

export type MarketDataSubpaneKey = (typeof MARKET_DATA_SUBPANE_KEYS)[number];

const MARKET_DATA_KEY_SET = new Set<string>(MARKET_DATA_SUBPANE_KEYS);

export const PERPETUAL_ONLY_MARKET_DATA_KEYS: ReadonlySet<MarketDataSubpaneKey> = new Set([
  "oi",
  "rates",
  "ratio",
]);

/**
 * Deterministic plugins whose raw historical subpanes are rendered separately via
 * per-pane Market Data view toggles. Their Core outputs still drive alerts and Research.
 */
export const RAW_MARKET_DATA_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "indicator.perp-derivatives",
]);

export function isValidMarketDataSubpaneKey(value: unknown): value is MarketDataSubpaneKey {
  return typeof value === "string" && MARKET_DATA_KEY_SET.has(value);
}

export function sanitizeMarketDataSubpanes(value: unknown): readonly MarketDataSubpaneKey[] {
  if (!Array.isArray(value)) return [];
  const selected = new Set<MarketDataSubpaneKey>();
  for (const item of value) {
    if (isValidMarketDataSubpaneKey(item)) {
      selected.add(item);
    }
  }
  return MARKET_DATA_SUBPANE_KEYS.filter((key) => selected.has(key));
}

export function isMarketDataSubpaneAvailable(
  key: MarketDataSubpaneKey,
  contractType: ContractType,
): boolean {
  return contractType === "perpetual" || !PERPETUAL_ONLY_MARKET_DATA_KEYS.has(key);
}

export interface BuildEffectiveChartSeriesInput {
  readonly bars: readonly BarRecord[];
  readonly spotBars?: readonly BarRecord[];
  readonly timeframe: Timeframe;
  readonly contractType: ContractType;
  readonly pluginSeriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly pluginSeriesMetaByPlugin: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly enabledSubpanes: readonly MarketDataSubpaneKey[];
  readonly derivatives: readonly DerivativeRecord[];
  /** Core-computed Decimal market-data series (`cvdUsd`, `basisBps`, `fundingBps`, `openInterestUsd`, `topTraderLsRatio`). */
  readonly marketDataSeries?: MarketDataSeriesProjection;
}

export interface EffectiveChartSeriesResult {
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByPlugin: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
}

const OI_META: Readonly<Record<string, PluginSeriesRenderMeta>> = {
  openInterestUsd: { label: "Open Interest (USDT)", pane: "subpane", style: "line" },
};

const RATES_META: Readonly<Record<string, PluginSeriesRenderMeta>> = {
  basisBps: { label: "Basis (bps)", pane: "subpane", style: "histogram" },
  fundingBps: { label: "Funding (bps)", pane: "subpane", style: "line" },
};

const RATIO_META: Readonly<Record<string, PluginSeriesRenderMeta>> = {
  topTraderLsRatio: { label: "Top L/S Ratio", pane: "subpane", style: "line" },
};

const CVD_USD_PAIRED_META: Readonly<Record<string, PluginSeriesRenderMeta>> = {
  spotCvdUsd: { label: "Spot CVD (USD)", pane: "subpane", style: "line" },
  perpCvdUsd: { label: "Perp CVD (USD)", pane: "subpane", style: "line" },
};

const CVD_USD_SINGLE_META: Readonly<Record<string, PluginSeriesRenderMeta>> = {
  cvdUsd: { label: "CVD (USD · Single fallback)", pane: "subpane", style: "line" },
};

export function buildEffectiveChartSeries(
  input: BuildEffectiveChartSeriesInput,
): EffectiveChartSeriesResult {
  const seriesByPlugin: Record<string, readonly CoreIndicatorPoint[]> = {};
  const seriesMetaByPlugin: Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>> = {};

  for (const [pluginId, points] of Object.entries(input.pluginSeriesByPlugin)) {
    if (RAW_MARKET_DATA_PLUGIN_IDS.has(pluginId)) continue;
    seriesByPlugin[pluginId] = points;
  }
  for (const [pluginId, meta] of Object.entries(input.pluginSeriesMetaByPlugin)) {
    if (RAW_MARKET_DATA_PLUGIN_IDS.has(pluginId)) continue;
    seriesMetaByPlugin[pluginId] = meta;
  }

  const activeKeys = sanitizeMarketDataSubpanes(input.enabledSubpanes).filter((key) =>
    isMarketDataSubpaneAvailable(key, input.contractType),
  );
  if (activeKeys.length === 0 || input.bars.length === 0) {
    return { seriesByPlugin, seriesMetaByPlugin };
  }

  const sortedBars = ensureSortedBars(input.bars);
  const coreSeries = input.marketDataSeries;
  const coreByTs = new Map<number, MarketDataSeriesPoint>();
  if (coreSeries) {
    for (const pt of coreSeries.points) {
      coreByTs.set(pt.tsEvent, pt);
    }
  }

  const wantOi = activeKeys.includes("oi");
  const wantRates = activeKeys.includes("rates");
  const wantRatio = activeKeys.includes("ratio");
  const needDerivFallback =
    (wantOi || wantRatio) && !coreSeries && input.derivatives.length > 0;
  const derivIndex = needDerivFallback ? buildDerivativeIndex(input.derivatives) : null;

  if (wantOi && (coreSeries || derivIndex)) {
    const oiPoints: CoreIndicatorPoint[] = [];
    let hasOi = false;
    for (const bar of sortedBars) {
      const corePt = coreByTs.get(bar.tsEvent);
      let oiUsd: DecimalStr | null = corePt?.openInterestUsd ?? null;
      if (oiUsd === null && !coreSeries && derivIndex) {
        const aligned = alignDerivativesToBar(derivIndex, bar, input.timeframe);
        if (aligned.open_interest_value) {
          oiUsd = assertDecimalStr(aligned.open_interest_value.value);
        }
      }
      if (oiUsd !== null) hasOi = true;
      oiPoints.push({ tsEvent: bar.tsEvent, values: { openInterestUsd: oiUsd } });
    }
    if (hasOi) {
      seriesByPlugin["market-data.oi"] = oiPoints;
      seriesMetaByPlugin["market-data.oi"] = OI_META;
    }
  }

  if (wantRates && coreSeries) {
    const ratesPoints: CoreIndicatorPoint[] = [];
    let hasRates = false;
    for (const bar of sortedBars) {
      const corePt = coreByTs.get(bar.tsEvent);
      const basisBps = corePt?.basisBps ?? null;
      const fundingBps = corePt?.fundingBps ?? null;
      if (basisBps !== null || fundingBps !== null) hasRates = true;
      ratesPoints.push({
        tsEvent: bar.tsEvent,
        values: { basisBps, fundingBps },
      });
    }
    if (hasRates) {
      seriesByPlugin["market-data.rates"] = ratesPoints;
      seriesMetaByPlugin["market-data.rates"] = RATES_META;
    }
  }

  if (wantRatio && (coreSeries || derivIndex)) {
    const ratioPoints: CoreIndicatorPoint[] = [];
    let hasRatio = false;
    for (const bar of sortedBars) {
      const corePt = coreByTs.get(bar.tsEvent);
      let lsRatio: DecimalStr | null = corePt?.topTraderLsRatio ?? null;
      if (lsRatio === null && !coreSeries && derivIndex) {
        const aligned = alignDerivativesToBar(derivIndex, bar, input.timeframe);
        if (aligned.top_long_short_position_ratio) {
          lsRatio = assertDecimalStr(aligned.top_long_short_position_ratio.value);
        }
      }
      if (lsRatio !== null) hasRatio = true;
      ratioPoints.push({
        tsEvent: bar.tsEvent,
        values: { topTraderLsRatio: lsRatio },
      });
    }
    if (hasRatio) {
      seriesByPlugin["market-data.ratio"] = ratioPoints;
      seriesMetaByPlugin["market-data.ratio"] = RATIO_META;
    }
  }

  if (activeKeys.includes("cvd-usd") && coreSeries && coreSeries.cvdMode !== "unavailable") {
    if (coreSeries.cvdMode === "paired") {
      const points: CoreIndicatorPoint[] = [];
      let hasAny = false;
      for (const bar of sortedBars) {
        const corePt = coreByTs.get(bar.tsEvent);
        const spotCvdUsd = corePt?.spotCvdUsd ?? null;
        const perpCvdUsd = corePt?.perpCvdUsd ?? null;
        if (spotCvdUsd !== null || perpCvdUsd !== null) hasAny = true;
        points.push({
          tsEvent: bar.tsEvent,
          values: { spotCvdUsd, perpCvdUsd },
        });
      }
      if (hasAny) {
        seriesByPlugin["market-data.cvd-usd"] = points;
        seriesMetaByPlugin["market-data.cvd-usd"] = CVD_USD_PAIRED_META;
      }
    } else {
      const points: CoreIndicatorPoint[] = [];
      let hasAny = false;
      for (const bar of sortedBars) {
        const corePt = coreByTs.get(bar.tsEvent);
        const cvdUsd = corePt?.cvdUsd ?? null;
        if (cvdUsd !== null) hasAny = true;
        points.push({
          tsEvent: bar.tsEvent,
          values: { cvdUsd },
        });
      }
      if (hasAny) {
        seriesByPlugin["market-data.cvd-usd"] = points;
        seriesMetaByPlugin["market-data.cvd-usd"] = CVD_USD_SINGLE_META;
      }
    }
  }

  return { seriesByPlugin, seriesMetaByPlugin };
}
