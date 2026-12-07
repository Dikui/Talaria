import {
  assertDecimalStr,
  type BarRecord,
  type ContractType,
  type CoreIndicatorPoint,
  type DecimalStr,
  type DerivativeRecord,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
  type PluginSeriesRenderMeta,
  type Timeframe,
} from "@talaria/types";
import {
  alignDerivativesToBar,
  buildDerivativeIndex,
  ensureSortedBars,
  expectedBarCloseTs,
  resolveBasisRatioRaw,
} from "./chart-telemetry.js";

export const MARKET_DATA_SUBPANE_KEYS = [
  "oi",
  "rates",
  "ratio",
  "liquidations",
  "orderbook",
] as const;

export type MarketDataSubpaneKey = (typeof MARKET_DATA_SUBPANE_KEYS)[number];

const MARKET_DATA_KEY_SET = new Set<string>(MARKET_DATA_SUBPANE_KEYS);

export const PERPETUAL_ONLY_MARKET_DATA_KEYS: ReadonlySet<MarketDataSubpaneKey> = new Set([
  "oi",
  "rates",
  "ratio",
  "liquidations",
]);

/**
 * Deterministic plugins whose raw historical subpanes are rendered separately via
 * per-pane Market Data view toggles. Their Core outputs still drive alerts, Research,
 * and main-chart overlays (order walls, liquidation markers).
 */
export const RAW_MARKET_DATA_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "indicator.perp-derivatives",
  "indicator.liquidation-flow",
  "indicator.orderbook-liquidity",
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

function formatFixedDecimalStr(value: number, maxDecimals = 8): DecimalStr | null {
  if (!Number.isFinite(value)) return null;
  const fixed = value.toFixed(maxDecimals);
  const trimmed = fixed
    .replace(/(\.\d*?[1-9])0+$/, "$1")
    .replace(/\.0+$/, "");
  const normalized = trimmed === "-0" ? "0" : trimmed;
  return assertDecimalStr(normalized);
}

function ensureSortedByTsEvent<T extends { readonly tsEvent: number }>(
  records: readonly T[],
): readonly T[] {
  for (let i = 1; i < records.length; i += 1) {
    if (records[i]!.tsEvent < records[i - 1]!.tsEvent) {
      return [...records].sort((a, b) => a.tsEvent - b.tsEvent);
    }
  }
  return records;
}

export interface BuildEffectiveChartSeriesInput {
  readonly bars: readonly BarRecord[];
  readonly timeframe: Timeframe;
  readonly contractType: ContractType;
  readonly pluginSeriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly pluginSeriesMetaByPlugin: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly enabledSubpanes: readonly MarketDataSubpaneKey[];
  readonly derivatives: readonly DerivativeRecord[];
  readonly liquidations: readonly LiquidationRecord[];
  readonly orderBookSummaries: readonly OrderBookSummaryRecord[];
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

const LIQUIDATIONS_META: Readonly<Record<string, PluginSeriesRenderMeta>> = {
  longLiqNotional: { label: "Long Liquidations ($)", pane: "subpane", style: "histogram" },
  shortLiqNotional: { label: "Short Liquidations ($)", pane: "subpane", style: "histogram" },
  netLiqDelta: { label: "Net Liquidation Delta ($)", pane: "subpane", style: "histogram" },
};

const ORDERBOOK_META: Readonly<Record<string, PluginSeriesRenderMeta>> = {
  obi05: { label: "OBI (±0.5%)", pane: "subpane", style: "histogram" },
  obi20: { label: "OBI (±2%)", pane: "subpane", style: "histogram" },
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
  const needDeriv =
    activeKeys.includes("oi") || activeKeys.includes("rates") || activeKeys.includes("ratio");

  if (needDeriv && input.derivatives.length > 0) {
    const derivIndex = buildDerivativeIndex(input.derivatives);
    const wantOi = activeKeys.includes("oi");
    const wantRates = activeKeys.includes("rates");
    const wantRatio = activeKeys.includes("ratio");

    const oiPoints: CoreIndicatorPoint[] = [];
    const ratesPoints: CoreIndicatorPoint[] = [];
    const ratioPoints: CoreIndicatorPoint[] = [];
    let hasOi = false;
    let hasRates = false;
    let hasRatio = false;

    for (const bar of sortedBars) {
      const aligned = alignDerivativesToBar(derivIndex, bar, input.timeframe);

      if (wantOi) {
        let oiUsd: DecimalStr | null = null;
        if (aligned.open_interest_value) {
          oiUsd = assertDecimalStr(aligned.open_interest_value.value);
        } else if (aligned.open_interest) {
          const oiNum = Number(aligned.open_interest.value);
          const closeNum = Number(bar.close);
          oiUsd = formatFixedDecimalStr(oiNum * closeNum, 4);
        }
        if (oiUsd !== null) hasOi = true;
        oiPoints.push({ tsEvent: bar.tsEvent, values: { openInterestUsd: oiUsd } });
      }

      if (wantRates) {
        const basisRaw = resolveBasisRatioRaw(aligned);
        const basisBps =
          basisRaw !== undefined ? formatFixedDecimalStr(Number(basisRaw) * 10_000, 4) : null;
        const fundingBps = aligned.funding_rate
          ? formatFixedDecimalStr(Number(aligned.funding_rate.value) * 10_000, 4)
          : null;
        if (basisBps !== null || fundingBps !== null) hasRates = true;
        ratesPoints.push({
          tsEvent: bar.tsEvent,
          values: { basisBps, fundingBps },
        });
      }

      if (wantRatio) {
        const lsRatio = aligned.top_long_short_position_ratio
          ? assertDecimalStr(aligned.top_long_short_position_ratio.value)
          : null;
        if (lsRatio !== null) hasRatio = true;
        ratioPoints.push({
          tsEvent: bar.tsEvent,
          values: { topTraderLsRatio: lsRatio },
        });
      }
    }

    if (wantOi && hasOi) {
      seriesByPlugin["market-data.oi"] = oiPoints;
      seriesMetaByPlugin["market-data.oi"] = OI_META;
    }
    if (wantRates && hasRates) {
      seriesByPlugin["market-data.rates"] = ratesPoints;
      seriesMetaByPlugin["market-data.rates"] = RATES_META;
    }
    if (wantRatio && hasRatio) {
      seriesByPlugin["market-data.ratio"] = ratioPoints;
      seriesMetaByPlugin["market-data.ratio"] = RATIO_META;
    }
  }

  if (activeKeys.includes("liquidations") && input.liquidations.length > 0) {
    const sortedLiqs = ensureSortedByTsEvent(input.liquidations);
    const liqPoints: CoreIndicatorPoint[] = [];
    let liqIdx = 0;
    let hasLiq = false;

    for (const bar of sortedBars) {
      const barClose = expectedBarCloseTs(bar.tsEvent, input.timeframe);
      while (liqIdx < sortedLiqs.length && sortedLiqs[liqIdx]!.tsEvent < bar.tsEvent) {
        liqIdx += 1;
      }
      let longSum = 0;
      let shortSum = 0;
      while (liqIdx < sortedLiqs.length && sortedLiqs[liqIdx]!.tsEvent < barClose) {
        const ev = sortedLiqs[liqIdx]!;
        const notional = Number(ev.notional);
        if (Number.isFinite(notional) && notional > 0) {
          if (ev.side === "long") longSum += notional;
          else shortSum += notional;
          hasLiq = true;
        }
        liqIdx += 1;
      }
      liqPoints.push({
        tsEvent: bar.tsEvent,
        values: {
          longLiqNotional: formatFixedDecimalStr(longSum, 4) ?? assertDecimalStr("0"),
          shortLiqNotional: formatFixedDecimalStr(shortSum, 4) ?? assertDecimalStr("0"),
          netLiqDelta: formatFixedDecimalStr(shortSum - longSum, 4) ?? assertDecimalStr("0"),
        },
      });
    }

    if (hasLiq) {
      seriesByPlugin["market-data.liquidations"] = liqPoints;
      seriesMetaByPlugin["market-data.liquidations"] = LIQUIDATIONS_META;
    }
  }

  if (activeKeys.includes("orderbook") && input.orderBookSummaries.length > 0) {
    const sortedOb = ensureSortedByTsEvent(input.orderBookSummaries);
    const obPoints: CoreIndicatorPoint[] = [];
    let obIdx = 0;
    let hasOb = false;

    for (const bar of sortedBars) {
      const barClose = expectedBarCloseTs(bar.tsEvent, input.timeframe);
      while (obIdx < sortedOb.length && sortedOb[obIdx]!.tsEvent < bar.tsEvent) {
        obIdx += 1;
      }
      let best: OrderBookSummaryRecord | null = null;
      while (obIdx < sortedOb.length && sortedOb[obIdx]!.tsEvent < barClose) {
        const rec = sortedOb[obIdx]!;
        if (
          !best ||
          rec.tsEvent > best.tsEvent ||
          (rec.tsEvent === best.tsEvent && rec.tsAvailable >= best.tsAvailable)
        ) {
          best = rec;
        }
        obIdx += 1;
      }
      const obi05 = best ? assertDecimalStr(best.obi05Pct) : null;
      const obi20 = best ? assertDecimalStr(best.obi20Pct) : null;
      if (obi05 !== null || obi20 !== null) hasOb = true;
      obPoints.push({
        tsEvent: bar.tsEvent,
        values: { obi05, obi20 },
      });
    }

    if (hasOb) {
      seriesByPlugin["market-data.orderbook"] = obPoints;
      seriesMetaByPlugin["market-data.orderbook"] = ORDERBOOK_META;
    }
  }

  return { seriesByPlugin, seriesMetaByPlugin };
}
