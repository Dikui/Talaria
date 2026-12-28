import {
  assertDecimalStr,
  type BarRecord,
  type ContractType,
  type CoreIndicatorPoint,
  type DecimalStr,
  type DerivativeRecord,
  type PluginSeriesRenderMeta,
  type Timeframe,
} from "@talaria/types";
import {
  alignDerivativesToBar,
  buildDerivativeIndex,
  ensureSortedBars,
  resolveBasisRatioRaw,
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
  readonly spotBars?: readonly BarRecord[];
  readonly timeframe: Timeframe;
  readonly contractType: ContractType;
  readonly pluginSeriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly pluginSeriesMetaByPlugin: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly enabledSubpanes: readonly MarketDataSubpaneKey[];
  readonly derivatives: readonly DerivativeRecord[];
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

/**
 * Computes single-bar USD taker delta from K-line `takerBuyVolume`/`volume` and `close`.
 * Falls back to `takerBuyQuoteVolume`/`quoteVolume` only when base taker buy volume is absent.
 */
export function computeBarDeltaUsd(bar: BarRecord): number | null {
  if (bar.takerBuyVolume !== undefined) {
    const buyVol = Number(bar.takerBuyVolume);
    const totalVol = Number(bar.volume);
    const close = Number(bar.close);
    if (Number.isFinite(buyVol) && Number.isFinite(totalVol) && Number.isFinite(close)) {
      return (2 * buyVol - totalVol) * close;
    }
    return null;
  }
  if (bar.takerBuyQuoteVolume !== undefined && bar.quoteVolume !== undefined) {
    const buyQuote = Number(bar.takerBuyQuoteVolume);
    const totalQuote = Number(bar.quoteVolume);
    if (Number.isFinite(buyQuote) && Number.isFinite(totalQuote)) {
      return 2 * buyQuote - totalQuote;
    }
  }
  return null;
}

/**
 * Builds cumulative USD CVD keyed by `tsEvent` from sorted K-line bars.
 */
export function computeCvdUsdByTs(bars: readonly BarRecord[]): {
  readonly byTs: Map<number, DecimalStr | null>;
  readonly hasAny: boolean;
} {
  const sorted = ensureSortedByTsEvent(bars);
  const byTs = new Map<number, DecimalStr | null>();
  let running = 0;
  let hasAny = false;
  for (const bar of sorted) {
    const deltaUsd = computeBarDeltaUsd(bar);
    if (deltaUsd === null) {
      byTs.set(bar.tsEvent, null);
      continue;
    }
    running += deltaUsd;
    const formatted = formatFixedDecimalStr(running, 4);
    if (formatted !== null) {
      hasAny = true;
    }
    byTs.set(bar.tsEvent, formatted);
  }
  return { byTs, hasAny };
}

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

  if (activeKeys.includes("cvd-usd")) {
    const primaryCvd = computeCvdUsdByTs(sortedBars);
    const hasPairedSpotInput =
      input.contractType === "perpetual" &&
      input.spotBars !== undefined &&
      input.spotBars.length > 0;

    let emittedPaired = false;
    if (hasPairedSpotInput) {
      const sortedSpotBars = ensureSortedByTsEvent(input.spotBars!);
      const primaryDeltaByTs = new Map<number, number>();
      for (const bar of sortedBars) {
        const delta = computeBarDeltaUsd(bar);
        if (delta !== null && Number.isFinite(delta)) {
          primaryDeltaByTs.set(bar.tsEvent, delta);
        }
      }
      const spotDeltaByTs = new Map<number, number>();
      for (const bar of sortedSpotBars) {
        const delta = computeBarDeltaUsd(bar);
        if (delta !== null && Number.isFinite(delta)) {
          spotDeltaByTs.set(bar.tsEvent, delta);
        }
      }

      // Find the first common valid timestamp t0 where both sides have finite taker delta.
      let t0: number | null = null;
      for (const bar of sortedBars) {
        if (primaryDeltaByTs.has(bar.tsEvent) && spotDeltaByTs.has(bar.tsEvent)) {
          t0 = bar.tsEvent;
          break;
        }
      }

      if (t0 !== null) {
        const maxPrimaryTs = sortedBars[sortedBars.length - 1]!.tsEvent;
        const unionSet = new Set<number>();
        for (const ts of primaryDeltaByTs.keys()) {
          if (ts >= t0 && ts <= maxPrimaryTs) unionSet.add(ts);
        }
        for (const ts of spotDeltaByTs.keys()) {
          if (ts >= t0 && ts <= maxPrimaryTs) unionSet.add(ts);
        }
        const unionTimestamps = Array.from(unionSet).sort((a, b) => a - b);

        // Invariant: cumulative CVD resets to 0 at t0 open (so t0 close equals delta(t0)),
        // aligned to the same starting bar as single-line cvdUsd. Accumulate over the union
        // timeline so a missing bar on one side never drops the other side's intermediate deltas.
        let spotRunning = 0;
        let perpRunning = 0;
        let lastSpot: DecimalStr | null = null;
        let lastPerp: DecimalStr | null = null;
        let uIdx = 0;
        const points: CoreIndicatorPoint[] = [];

        for (const bar of sortedBars) {
          if (bar.tsEvent < t0) {
            points.push({
              tsEvent: bar.tsEvent,
              values: { spotCvdUsd: null, perpCvdUsd: null },
            });
            continue;
          }
          while (uIdx < unionTimestamps.length && unionTimestamps[uIdx]! <= bar.tsEvent) {
            const uTs = unionTimestamps[uIdx]!;
            const spotDelta = spotDeltaByTs.get(uTs);
            const perpDelta = primaryDeltaByTs.get(uTs);
            if (spotDelta !== undefined) {
              spotRunning += spotDelta;
              lastSpot = formatFixedDecimalStr(spotRunning, 4) ?? lastSpot;
            }
            if (perpDelta !== undefined) {
              perpRunning += perpDelta;
              lastPerp = formatFixedDecimalStr(perpRunning, 4) ?? lastPerp;
            }
            uIdx += 1;
          }
          points.push({
            tsEvent: bar.tsEvent,
            values: {
              spotCvdUsd: lastSpot,
              perpCvdUsd: lastPerp,
            },
          });
        }

        seriesByPlugin["market-data.cvd-usd"] = points;
        seriesMetaByPlugin["market-data.cvd-usd"] = CVD_USD_PAIRED_META;
        emittedPaired = true;
      }
    }

    if (!emittedPaired && primaryCvd.hasAny) {
      seriesByPlugin["market-data.cvd-usd"] = sortedBars.map((bar) => ({
        tsEvent: bar.tsEvent,
        values: {
          cvdUsd: primaryCvd.byTs.get(bar.tsEvent) ?? null,
        },
      }));
      seriesMetaByPlugin["market-data.cvd-usd"] = CVD_USD_SINGLE_META;
    }
  }

  return { seriesByPlugin, seriesMetaByPlugin };
}
