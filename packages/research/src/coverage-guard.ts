import {
  DERIVATIVE_KINDS,
  TIMEFRAMES,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type Instrument,
  type LiquidationRecord,
  type LocalDatasetSummary,
  type MicrostructureCoverageNotice,
  type OrderBookSummaryRecord,
  type ResearchCoverageWarning,
  type Timeframe,
  type VenueDataCapability,
  type VenueDerivativeKindCapability,
} from "@talaria/types";
import { timeframeToMs } from "@talaria/data-foundation";
import {
  computeBarCloseTs,
  resolveEffectivePluginDataRequirements,
  type PluginDataRequirements,
} from "@talaria/plugin-sdk";
import type { SelectedAuditPlugin } from "./audit.js";

const DAY_MS = 86_400_000;

const BUILTIN_PLUGIN_DATA_REQUIREMENTS: Readonly<Record<string, PluginDataRequirements>> = {
  "indicator.perp-derivatives": {
    requiresPerpetual: true,
    derivativeKinds: [
      "mark_price",
      "index_price",
      "premium_index",
      "open_interest",
      "open_interest_value",
      "funding_rate",
      "top_long_short_position_ratio",
    ],
  },
  "structure.liquidation-clusters": {
    requiresPerpetual: true,
    derivativeKinds: ["open_interest"],
  },
  "indicator.orderflow-cvd": {
    prefersBarTakerBuyVolume: true,
    derivativeKinds: ["taker_buy_volume", "taker_sell_volume"],
  },
  "indicator.liquidation-flow": {
    requiresPerpetual: true,
    microstructureKinds: ["liquidations"],
  },
  "indicator.orderbook-liquidity": {
    requiresPerpetual: true,
    microstructureKinds: ["orderbook_summary"],
  },
};

export interface AggregatedPluginRequirements {
  readonly allPluginIds: readonly string[];
  readonly derivativePluginIds: ReadonlyMap<DerivativeKind, readonly string[]>;
  readonly microstructurePluginIds: ReadonlyMap<"liquidations" | "orderbook_summary", readonly string[]>;
  readonly takerBarPluginIds: readonly string[];
  readonly extraTimeframes: readonly Timeframe[];
  readonly needsDerivatives: boolean;
  readonly needsLiquidations: boolean;
  readonly needsOrderBookSummaries: boolean;
}

function addToMapSet<K>(map: Map<K, Set<string>>, key: K, pluginId: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(pluginId);
}

/**
 * Resolves required derivative, bar taker-volume, and microstructure inputs
 * across selected plugins from manifest metadata (with built-in plugin fallback).
 */
export function resolvePluginDataRequirements(
  selectedPlugins: readonly SelectedAuditPlugin[],
  primaryTimeframe?: Timeframe,
): AggregatedPluginRequirements {
  const allPluginIds: string[] = [];
  const derivMap = new Map<DerivativeKind, Set<string>>();
  const microMap = new Map<"liquidations" | "orderbook_summary", Set<string>>();
  const takerBarPluginIds: string[] = [];
  const extraTimeframesSet = new Set<Timeframe>();

  for (const { plugin, params } of selectedPlugins) {
    const pluginId = plugin.manifest.id;
    allPluginIds.push(pluginId);
    const reqs =
      primaryTimeframe !== undefined
        ? (resolveEffectivePluginDataRequirements(plugin, params, primaryTimeframe) ??
          BUILTIN_PLUGIN_DATA_REQUIREMENTS[pluginId])
        : (plugin.manifest.dataRequirements ?? BUILTIN_PLUGIN_DATA_REQUIREMENTS[pluginId]);
    if (!reqs) {
      continue;
    }

    if (reqs.extraTimeframes) {
      for (const tf of reqs.extraTimeframes) {
        if (primaryTimeframe === undefined || tf !== primaryTimeframe) {
          extraTimeframesSet.add(tf);
        }
      }
    }

    if (reqs.prefersBarTakerBuyVolume) {
      takerBarPluginIds.push(pluginId);
    }
    if (reqs.derivativeKinds) {
      for (const kind of reqs.derivativeKinds) {
        if (
          reqs.prefersBarTakerBuyVolume &&
          (kind === "taker_buy_volume" || kind === "taker_sell_volume")
        ) {
          continue;
        }
        addToMapSet(derivMap, kind, pluginId);
      }
    }

    if (reqs.microstructureKinds) {
      for (const microKind of reqs.microstructureKinds) {
        addToMapSet(microMap, microKind, pluginId);
      }
    }
  }

  const derivativePluginIds = new Map<DerivativeKind, readonly string[]>();
  for (const [k, v] of derivMap.entries()) {
    derivativePluginIds.set(k, Array.from(v));
  }
  const microstructurePluginIds = new Map<"liquidations" | "orderbook_summary", readonly string[]>();
  for (const [k, v] of microMap.entries()) {
    microstructurePluginIds.set(k, Array.from(v));
  }

  const extraTimeframes = TIMEFRAMES.filter((tf) => extraTimeframesSet.has(tf));

  return {
    allPluginIds,
    derivativePluginIds,
    microstructurePluginIds,
    takerBarPluginIds,
    extraTimeframes,
    needsDerivatives: derivativePluginIds.size > 0 || takerBarPluginIds.length > 0,
    needsLiquidations: microstructurePluginIds.has("liquidations"),
    needsOrderBookSummaries: microstructurePluginIds.has("orderbook_summary"),
  };
}

function formatUtcDate(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

const GRANULARITY_MS_LOOKUP = new Map<string, number>([
  ["1m", timeframeToMs("1m")],
  ["3m", timeframeToMs("3m")],
  ["5m", timeframeToMs("5m")],
  ["15m", timeframeToMs("15m")],
  ["30m", timeframeToMs("30m")],
  ["1h", timeframeToMs("1h")],
  ["2h", timeframeToMs("2h")],
  ["4h", timeframeToMs("4h")],
  ["6h", timeframeToMs("6h")],
  ["8h", timeframeToMs("8h")],
  ["12h", timeframeToMs("12h")],
  ["1d", timeframeToMs("1d")],
  ["3d", timeframeToMs("3d")],
  ["1w", timeframeToMs("1w")],
  ["1M", timeframeToMs("1M")],
]);

function resolveEffectiveLookbackDays(
  capRule: VenueDerivativeKindCapability | undefined,
  timeframe: Timeframe,
): number | undefined {
  if (!capRule) {
    return undefined;
  }
  if (capRule.tier === "FULL_HISTORY" && capRule.maxLookbackDays === undefined) {
    return undefined;
  }
  const granularities = capRule.granularities;
  if (granularities.length === 0) {
    return capRule.maxLookbackDays;
  }

  const exactMatch = granularities.find((g) => g.granularity === timeframe);
  if (exactMatch?.maxLookbackDays !== undefined) {
    return exactMatch.maxLookbackDays;
  }

  const tfMs = timeframeToMs(timeframe);
  let bestFiner: { readonly ms: number; readonly days: number } | null = null;
  let bestCoarser: { readonly ms: number; readonly days: number } | null = null;
  for (const g of granularities) {
    if (g.maxLookbackDays === undefined) {
      continue;
    }
    const gMs = GRANULARITY_MS_LOOKUP.get(g.granularity);
    if (gMs === undefined) {
      continue;
    }
    if (gMs <= tfMs) {
      if (!bestFiner || gMs > bestFiner.ms) {
        bestFiner = { ms: gMs, days: g.maxLookbackDays };
      }
    } else if (!bestCoarser || gMs < bestCoarser.ms) {
      bestCoarser = { ms: gMs, days: g.maxLookbackDays };
    }
  }
  return bestFiner?.days ?? bestCoarser?.days ?? capRule.maxLookbackDays;
}

function resolveDerivativeLocalBounds(
  instrumentId: string,
  kind: DerivativeKind,
  localDataset: LocalDatasetSummary | undefined,
  discoveryDerivatives: readonly DerivativeRecord[],
): {
  readonly hasLocal: boolean;
  readonly earliestTs?: number;
  readonly latestTs?: number;
} {
  const covSummary = localDataset?.derivativeCoverages?.find((c) => c.kind === kind);
  if (covSummary) {
    if (covSummary.recordCount > 0) {
      return {
        hasLocal: true,
        ...(covSummary.earliestTs !== undefined ? { earliestTs: covSummary.earliestTs } : {}),
        ...(covSummary.latestTs !== undefined ? { latestTs: covSummary.latestTs } : {}),
      };
    }
    return { hasLocal: false };
  }

  let earliestTs: number | undefined;
  let latestTs: number | undefined;
  let count = 0;
  for (const record of discoveryDerivatives) {
    if (record.instrumentId !== instrumentId || record.kind !== kind) {
      continue;
    }
    count += 1;
    earliestTs = earliestTs === undefined ? record.tsEvent : Math.min(earliestTs, record.tsEvent);
    latestTs = latestTs === undefined ? record.tsEvent : Math.max(latestTs, record.tsEvent);
  }
  if (count === 0) {
    return { hasLocal: false };
  }
  return { hasLocal: true, earliestTs, latestTs };
}

function resolveMicrostructureLocalBounds(
  instrumentId: string,
  kind: "liquidations" | "orderbook_summary",
  records: readonly (LiquidationRecord | OrderBookSummaryRecord)[],
  notice: MicrostructureCoverageNotice | undefined,
): {
  readonly hasLocal: boolean;
  readonly earliestTs?: number;
  readonly latestTs?: number;
} {
  let earliestTs: number | undefined;
  let latestTs: number | undefined;
  let count = 0;
  for (const rec of records) {
    if (rec.instrumentId !== instrumentId) {
      continue;
    }
    count += 1;
    earliestTs = earliestTs === undefined ? rec.tsEvent : Math.min(earliestTs, rec.tsEvent);
    latestTs = latestTs === undefined ? rec.tsEvent : Math.max(latestTs, rec.tsEvent);
  }

  if (count === 0 && notice && notice.instrumentId === instrumentId) {
    const nEarliest =
      kind === "liquidations" ? notice.earliestLiquidationTs : notice.earliestOrderBookTs;
    const nLatest =
      kind === "liquidations" ? notice.latestLiquidationTs : notice.latestOrderBookTs;
    if (nEarliest !== undefined && nLatest !== undefined) {
      return { hasLocal: true, earliestTs: nEarliest, latestTs: nLatest };
    }
  }

  if (count === 0) {
    return { hasLocal: false };
  }
  return { hasLocal: true, earliestTs, latestTs };
}

export interface EvaluateScanCoverageParams {
  readonly instrument: Instrument;
  readonly timeframe: Timeframe;
  readonly startTs: number;
  readonly endTs: number;
  readonly allBars: readonly BarRecord[];
  readonly scanBars: readonly BarRecord[];
  readonly discoveryDerivatives: readonly DerivativeRecord[];
  readonly discoveryLiquidations: readonly LiquidationRecord[];
  readonly discoveryOrderBookSummaries: readonly OrderBookSummaryRecord[];
  readonly requirements: AggregatedPluginRequirements;
  readonly venueCapability: VenueDataCapability | null;
  readonly localDataset: LocalDatasetSummary | undefined;
  readonly isArchived: boolean | undefined;
  readonly microstructureCoverage: MicrostructureCoverageNotice | undefined;
  readonly referenceNowTs: number;
}

/**
 * Evaluates local dataset coverage and VenueDataCapability boundaries for an offline scan.
 * Strictly isolated to `params.instrument` and `params.instrument.venue` — never borrows
 * data or capabilities across venues.
 */
export function evaluateScanCoverage(params: EvaluateScanCoverageParams): ResearchCoverageWarning[] {
  const {
    instrument,
    timeframe,
    startTs,
    endTs,
    allBars,
    scanBars,
    discoveryDerivatives,
    discoveryLiquidations,
    discoveryOrderBookSummaries,
    requirements,
    venueCapability,
    localDataset,
    isArchived,
    microstructureCoverage,
    referenceNowTs,
  } = params;

  const warnings: ResearchCoverageWarning[] = [];
  const allPluginIds = requirements.allPluginIds.length > 0 ? requirements.allPluginIds : ["*"];

  if (isArchived === false) {
    warnings.push({
      code: "UNARCHIVED_INSTRUMENT",
      severity: "warning",
      instrumentId: instrument.instrumentId,
      venue: instrument.venue,
      dataKind: "bars",
      pluginIds: [...allPluginIds],
      requestedStartTs: startTs,
      requestedEndTs: endTs,
      message: `${instrument.instrumentId} (${instrument.venue}) is not an Archived Dataset; unarchived viewing cache is rolling-bounded and offline scans never borrow data across venues.`,
    });
  }

  // 1. Bar coverage & venue bar earliest history bound
  const localTf = localDataset?.timeframes.find((tf) => tf.timeframe === timeframe);
  const localBarEarliest = localTf?.earliestBarTs ?? (allBars.length > 0 ? allBars[0]!.tsEvent : undefined);
  const localBarLatest =
    localTf?.latestBarTs ?? (allBars.length > 0 ? allBars[allBars.length - 1]!.tsEvent : undefined);
  const venueEarliestBarTs = venueCapability
    ? instrument.contractType === "spot"
      ? venueCapability.bars.earliestSpotHistoryTs
      : venueCapability.bars.earliestPerpHistoryTs
    : undefined;

  if (scanBars.length === 0 || localBarEarliest === undefined || localBarLatest === undefined) {
    warnings.push({
      code: "NO_LOCAL_BARS",
      severity: "warning",
      instrumentId: instrument.instrumentId,
      venue: instrument.venue,
      dataKind: "bars",
      pluginIds: [...allPluginIds],
      requestedStartTs: startTs,
      requestedEndTs: endTs,
      ...(localBarEarliest !== undefined ? { localEarliestTs: localBarEarliest } : {}),
      ...(localBarLatest !== undefined ? { localLatestTs: localBarLatest } : {}),
      ...(venueEarliestBarTs !== undefined ? { venueEarliestTs: venueEarliestBarTs } : {}),
      message: `No local ${timeframe} bars found for ${instrument.instrumentId} (${instrument.venue}) in [${formatUtcDate(startTs)}..${formatUtcDate(endTs)}].`,
    });
  } else {
    const overlappingGaps = (localTf?.gapWindows ?? []).filter(
      (g) => g.endTs >= startTs && g.startTs <= endTs,
    );
    if (startTs < localBarEarliest || endTs > localBarLatest || overlappingGaps.length > 0) {
      warnings.push({
        code: "PARTIAL_BAR_COVERAGE",
        severity: "warning",
        instrumentId: instrument.instrumentId,
        venue: instrument.venue,
        dataKind: "bars",
        pluginIds: [...allPluginIds],
        requestedStartTs: startTs,
        requestedEndTs: endTs,
        localEarliestTs: localBarEarliest,
        localLatestTs: localBarLatest,
        ...(venueEarliestBarTs !== undefined ? { venueEarliestTs: venueEarliestBarTs } : {}),
        message: `Local ${timeframe} bar coverage for ${instrument.instrumentId} [${formatUtcDate(localBarEarliest)}..${formatUtcDate(localBarLatest)}] does not fully cover requested [${formatUtcDate(startTs)}..${formatUtcDate(endTs)}]${overlappingGaps.length > 0 ? ` (${overlappingGaps.length} gap window(s))` : ""}.`,
      });
    }
  }

  if (venueEarliestBarTs !== undefined && startTs < venueEarliestBarTs) {
    warnings.push({
      code: "VENUE_BAR_HISTORY_BOUND",
      severity: "warning",
      instrumentId: instrument.instrumentId,
      venue: instrument.venue,
      dataKind: "bars",
      pluginIds: [...allPluginIds],
      requestedStartTs: startTs,
      requestedEndTs: endTs,
      ...(localBarEarliest !== undefined ? { localEarliestTs: localBarEarliest } : {}),
      ...(localBarLatest !== undefined ? { localLatestTs: localBarLatest } : {}),
      venueEarliestTs: venueEarliestBarTs,
      message: `${instrument.venue} ${instrument.contractType} bar history starts at ${formatUtcDate(venueEarliestBarTs)}, later than scan start ${formatUtcDate(startTs)}.`,
    });
  }

  // 2. Resolve effective derivative requirements (including orderflow-cvd taker fallback)
  const effectiveDerivMap = new Map<DerivativeKind, Set<string>>();
  for (const [kind, ids] of requirements.derivativePluginIds.entries()) {
    effectiveDerivMap.set(kind, new Set(ids));
  }

  if (requirements.takerBarPluginIds.length > 0) {
    const barsSatisfyTakerBuy =
      scanBars.length > 0 && scanBars.every((b) => b.takerBuyVolume !== undefined);
    if (!barsSatisfyTakerBuy) {
      for (const pluginId of requirements.takerBarPluginIds) {
        addToMapSet(effectiveDerivMap, "taker_buy_volume", pluginId);
        addToMapSet(effectiveDerivMap, "taker_sell_volume", pluginId);
      }
    }
  }

  const firstScanBar = scanBars[0];
  const firstBarCloseExclusive = firstScanBar
    ? computeBarCloseTs(firstScanBar.tsEvent, timeframe) - 1
    : startTs;
  const tfMs = timeframeToMs(timeframe);

  // 3. Per-kind derivative coverage & VenueDataCapability boundary checks
  for (const kind of DERIVATIVE_KINDS) {
    const pluginSet = effectiveDerivMap.get(kind);
    if (!pluginSet || pluginSet.size === 0) {
      continue;
    }
    const pluginIds = Array.from(pluginSet);
    const capRule = venueCapability?.derivatives.find((d) => d.kind === kind);
    const effectiveLookbackDays = resolveEffectiveLookbackDays(capRule, timeframe);
    const localBounds = resolveDerivativeLocalBounds(
      instrument.instrumentId,
      kind,
      localDataset,
      discoveryDerivatives,
    );

    if (
      instrument.contractType === "spot" ||
      (capRule !== undefined && (!capRule.downloadable || capRule.tier === "UNAVAILABLE"))
    ) {
      warnings.push({
        code: "VENUE_DERIVATIVE_UNAVAILABLE",
        severity: "warning",
        instrumentId: instrument.instrumentId,
        venue: instrument.venue,
        dataKind: kind,
        pluginIds,
        requestedStartTs: startTs,
        requestedEndTs: endTs,
        ...(capRule?.earliestHistoryTs !== undefined
          ? { venueEarliestTs: capRule.earliestHistoryTs }
          : {}),
        ...(effectiveLookbackDays !== undefined
          ? { venueMaxLookbackDays: effectiveLookbackDays }
          : {}),
        message: `${kind} is unavailable for ${instrument.instrumentId} (${instrument.venue}, ${instrument.contractType}); missing data will not be filled from other venues.`,
      });
      continue;
    }

    if (capRule?.earliestHistoryTs !== undefined && startTs < capRule.earliestHistoryTs) {
      warnings.push({
        code: "VENUE_DERIVATIVE_HISTORY_BOUND",
        severity: "warning",
        instrumentId: instrument.instrumentId,
        venue: instrument.venue,
        dataKind: kind,
        pluginIds,
        requestedStartTs: startTs,
        requestedEndTs: endTs,
        ...(localBounds.earliestTs !== undefined ? { localEarliestTs: localBounds.earliestTs } : {}),
        ...(localBounds.latestTs !== undefined ? { localLatestTs: localBounds.latestTs } : {}),
        venueEarliestTs: capRule.earliestHistoryTs,
        message: `${instrument.venue} ${kind} history starts at ${formatUtcDate(capRule.earliestHistoryTs)}, after scan start ${formatUtcDate(startTs)}; missing history is not treated as zero activity.`,
      });
    }

    const trailingToleranceMs =
      kind === "funding_rate"
        ? (instrument.fundingIntervalHours ?? 8) * 3_600_000
        : Math.max(tfMs, 300_000);
    const localCoversStart =
      localBounds.hasLocal &&
      localBounds.earliestTs !== undefined &&
      (kind === "funding_rate"
        ? localBounds.earliestTs <= firstBarCloseExclusive
        : localBounds.earliestTs <= startTs);
    const localCoversEnd =
      localBounds.hasLocal &&
      localBounds.latestTs !== undefined &&
      localBounds.latestTs + trailingToleranceMs >= endTs;
    const localCoversWindow = localCoversStart && localCoversEnd;

    if (effectiveLookbackDays !== undefined && !localCoversWindow) {
      const lookbackCutoffTs = Math.max(0, referenceNowTs - effectiveLookbackDays * DAY_MS);
      if (startTs < lookbackCutoffTs || endTs - startTs > effectiveLookbackDays * DAY_MS) {
        warnings.push({
          code: "VENUE_DERIVATIVE_LOOKBACK_BOUND",
          severity: "warning",
          instrumentId: instrument.instrumentId,
          venue: instrument.venue,
          dataKind: kind,
          pluginIds,
          requestedStartTs: startTs,
          requestedEndTs: endTs,
          ...(localBounds.earliestTs !== undefined
            ? { localEarliestTs: localBounds.earliestTs }
            : {}),
          ...(localBounds.latestTs !== undefined ? { localLatestTs: localBounds.latestTs } : {}),
          venueMaxLookbackDays: effectiveLookbackDays,
          message: `${instrument.venue} ${kind} (${timeframe}) is bounded to ${effectiveLookbackDays}d lookback (cutoff ${formatUtcDate(lookbackCutoffTs)}), which cannot cover scan start ${formatUtcDate(startTs)}.`,
        });
      }
    }

    if (!localBounds.hasLocal) {
      warnings.push({
        code: "MISSING_LOCAL_DERIVATIVE",
        severity: "warning",
        instrumentId: instrument.instrumentId,
        venue: instrument.venue,
        dataKind: kind,
        pluginIds,
        requestedStartTs: startTs,
        requestedEndTs: endTs,
        ...(capRule?.earliestHistoryTs !== undefined
          ? { venueEarliestTs: capRule.earliestHistoryTs }
          : {}),
        ...(effectiveLookbackDays !== undefined
          ? { venueMaxLookbackDays: effectiveLookbackDays }
          : {}),
        message: `Local archived dataset has no ${kind} records for ${instrument.instrumentId} (${instrument.venue}); missing history will not be treated as zero or borrowed cross-venue.`,
      });
    } else if (!localCoversWindow) {
      warnings.push({
        code: "PARTIAL_DERIVATIVE_COVERAGE",
        severity: "warning",
        instrumentId: instrument.instrumentId,
        venue: instrument.venue,
        dataKind: kind,
        pluginIds,
        requestedStartTs: startTs,
        requestedEndTs: endTs,
        ...(localBounds.earliestTs !== undefined ? { localEarliestTs: localBounds.earliestTs } : {}),
        ...(localBounds.latestTs !== undefined ? { localLatestTs: localBounds.latestTs } : {}),
        ...(capRule?.earliestHistoryTs !== undefined
          ? { venueEarliestTs: capRule.earliestHistoryTs }
          : {}),
        ...(effectiveLookbackDays !== undefined
          ? { venueMaxLookbackDays: effectiveLookbackDays }
          : {}),
        message: `Local ${kind} coverage for ${instrument.instrumentId} [${localBounds.earliestTs !== undefined ? formatUtcDate(localBounds.earliestTs) : "?"}..${localBounds.latestTs !== undefined ? formatUtcDate(localBounds.latestTs) : "?"}] does not cover requested scan [${formatUtcDate(startTs)}..${formatUtcDate(endTs)}].`,
      });
    }
  }

  // 4. Realtime-only microstructure coverage checks (liquidations & orderbook_summary)
  for (const microKind of ["liquidations", "orderbook_summary"] as const) {
    const pluginIds = requirements.microstructurePluginIds.get(microKind);
    if (!pluginIds || pluginIds.length === 0) {
      continue;
    }
    const localMicro = resolveMicrostructureLocalBounds(
      instrument.instrumentId,
      microKind,
      microKind === "liquidations" ? discoveryLiquidations : discoveryOrderBookSummaries,
      microstructureCoverage,
    );
    const trailingTol = Math.max(tfMs, 60_000);
    const coversMicroWindow =
      localMicro.hasLocal &&
      localMicro.earliestTs !== undefined &&
      localMicro.latestTs !== undefined &&
      localMicro.earliestTs <= firstBarCloseExclusive &&
      localMicro.latestTs + trailingTol >= endTs;

    if (!coversMicroWindow) {
      warnings.push({
        code: "REALTIME_ONLY_MICROSTRUCTURE",
        severity: "warning",
        instrumentId: instrument.instrumentId,
        venue: instrument.venue,
        dataKind: microKind,
        pluginIds: [...pluginIds],
        requestedStartTs: startTs,
        requestedEndTs: endTs,
        ...(localMicro.earliestTs !== undefined ? { localEarliestTs: localMicro.earliestTs } : {}),
        ...(localMicro.latestTs !== undefined ? { localLatestTs: localMicro.latestTs } : {}),
        message: `${microKind} is realtime-only (excluded from historical download management); local snapshots for ${instrument.instrumentId} do not fully cover [${formatUtcDate(startTs)}..${formatUtcDate(endTs)}].`,
      });
    }
  }

  return warnings;
}
