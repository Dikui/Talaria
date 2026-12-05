import {
  DERIVATIVE_KINDS,
  TIMEFRAMES,
  VenueDataCapabilitySchema,
  type ContractType,
  type DerivativeKind,
  type Timeframe,
  type VenueDataCapability,
} from "@talaria/types";
import { BINANCE_VENUE, OKX_VENUE } from "./catalog.js";

const BINANCE_PERP_START_TS = Date.UTC(2019, 8, 1); // 2019-09-01T00:00:00Z
const BINANCE_SPOT_START_TS = Date.UTC(2017, 7, 1); // 2017-08-01T00:00:00Z
const BINANCE_VISION_METRICS_START_TS = Date.UTC(2020, 8, 1); // 2020-09-01T00:00:00Z
const BINANCE_REST_STATS_LOOKBACK_DAYS = 30;
const BINANCE_REST_STATS_ONLY_TIMEFRAMES = [
  "15m",
  "30m",
  "1h",
  "2h",
  "4h",
  "6h",
  "12h",
  "1d",
] as const;

const OKX_PERP_START_TS = Date.UTC(2019, 8, 1); // 2019-09-01T00:00:00Z
const OKX_SPOT_START_TS = Date.UTC(2018, 0, 1); // 2018-01-01T00:00:00Z
const OKX_RUBIK_MAX_POINTS = 1_440;
const OKX_1D_LOOKBACK_DAYS = 1_440;

const BINANCE_KLINE_GRANULARITIES = TIMEFRAMES.map((tf) => ({
  granularity: tf,
  earliestHistoryTs: BINANCE_PERP_START_TS,
}));

const BINANCE_STATS_GRANULARITIES = [
  { granularity: "5m", earliestHistoryTs: BINANCE_VISION_METRICS_START_TS },
  ...BINANCE_REST_STATS_ONLY_TIMEFRAMES.map((tf) => ({
    granularity: tf,
    maxLookbackDays: BINANCE_REST_STATS_LOOKBACK_DAYS,
  })),
];

const OKX_BAR_TIMEFRAMES = TIMEFRAMES.filter((tf) => tf !== "8h");
const OKX_KLINE_GRANULARITIES = OKX_BAR_TIMEFRAMES.map((tf) => ({
  granularity: tf,
  earliestHistoryTs: OKX_PERP_START_TS,
}));

const OKX_RUBIK_CONTRACT_GRANULARITIES = [
  { granularity: "5m", maxLookbackDays: 5, maxPoints: OKX_RUBIK_MAX_POINTS },
  { granularity: "15m", maxLookbackDays: 15, maxPoints: OKX_RUBIK_MAX_POINTS },
  { granularity: "30m", maxLookbackDays: 30, maxPoints: OKX_RUBIK_MAX_POINTS },
  { granularity: "1h", maxLookbackDays: 60, maxPoints: OKX_RUBIK_MAX_POINTS },
  { granularity: "2h", maxLookbackDays: 120, maxPoints: OKX_RUBIK_MAX_POINTS },
  { granularity: "4h", maxLookbackDays: 240, maxPoints: OKX_RUBIK_MAX_POINTS },
  { granularity: "6h", maxLookbackDays: 360, maxPoints: OKX_RUBIK_MAX_POINTS },
  { granularity: "12h", maxLookbackDays: 720, maxPoints: OKX_RUBIK_MAX_POINTS },
  { granularity: "1d", maxLookbackDays: OKX_1D_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
];

const OKX_RUBIK_GLOBAL_LS_GRANULARITIES = [
  { granularity: "5m", maxLookbackDays: 5, maxPoints: OKX_RUBIK_MAX_POINTS },
  { granularity: "1h", maxLookbackDays: 60, maxPoints: OKX_RUBIK_MAX_POINTS },
  { granularity: "1d", maxLookbackDays: OKX_1D_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
];

export const BINANCE_DATA_CAPABILITY: VenueDataCapability = VenueDataCapabilitySchema.parse({
  venue: BINANCE_VENUE,
  displayName: "Binance",
  status: "ACTIVE",
  supportedContractTypes: ["perpetual", "spot"],
  bars: {
    supportedTimeframes: [...TIMEFRAMES],
    earliestPerpHistoryTs: BINANCE_PERP_START_TS,
    earliestSpotHistoryTs: BINANCE_SPOT_START_TS,
    supportsTakerBuyInBars: true,
    note: "All timeframes supported; klines carry bar-level quoteVolume and takerBuyVolume.",
  },
  derivatives: [
    {
      kind: "funding_rate",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "settlement", earliestHistoryTs: BINANCE_PERP_START_TS }],
      earliestHistoryTs: BINANCE_PERP_START_TS,
      summaryNote: "Full-history funding settlement rates since 2019-09-01.",
    },
    {
      kind: "mark_price",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: BINANCE_KLINE_GRANULARITIES,
      earliestHistoryTs: BINANCE_PERP_START_TS,
      summaryNote: "Multi-year mark price klines across all 15 timeframes since 2019-09-01.",
    },
    {
      kind: "index_price",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: BINANCE_KLINE_GRANULARITIES,
      earliestHistoryTs: BINANCE_PERP_START_TS,
      summaryNote: "Multi-year index price klines across all 15 timeframes since 2019-09-01.",
    },
    {
      kind: "premium_index",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: BINANCE_KLINE_GRANULARITIES,
      earliestHistoryTs: BINANCE_PERP_START_TS,
      summaryNote: "Multi-year premium index across all 15 timeframes since 2019-09-01.",
    },
    {
      kind: "open_interest",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: BINANCE_STATS_GRANULARITIES,
      earliestHistoryTs: BINANCE_VISION_METRICS_START_TS,
      summaryNote: "5m open interest (coin) since 2020-09-01 via Binance Vision; 15m..1d recent 30d via REST.",
    },
    {
      kind: "open_interest_value",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: BINANCE_STATS_GRANULARITIES,
      earliestHistoryTs: BINANCE_VISION_METRICS_START_TS,
      summaryNote: "5m open interest (USD) since 2020-09-01 via Binance Vision; 15m..1d recent 30d via REST.",
    },
    {
      kind: "taker_buy_volume",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: BINANCE_KLINE_GRANULARITIES,
      earliestHistoryTs: BINANCE_PERP_START_TS,
      summaryNote: "Taker buy volume across all 15 timeframes derived from historical klines & REST since 2019-09-01.",
    },
    {
      kind: "taker_sell_volume",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: BINANCE_KLINE_GRANULARITIES,
      earliestHistoryTs: BINANCE_PERP_START_TS,
      summaryNote: "Taker sell volume across all 15 timeframes derived from historical klines & REST since 2019-09-01.",
    },
    {
      kind: "top_long_short_position_ratio",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: BINANCE_STATS_GRANULARITIES,
      earliestHistoryTs: BINANCE_VISION_METRICS_START_TS,
      summaryNote: "5m top-trader position L/S ratio since 2020-09-01; 15m..1d recent 30d via REST.",
    },
    {
      kind: "top_long_short_account_ratio",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: BINANCE_STATS_GRANULARITIES,
      earliestHistoryTs: BINANCE_VISION_METRICS_START_TS,
      summaryNote: "5m top-trader account L/S ratio since 2020-09-01; 15m..1d recent 30d via REST.",
    },
    {
      kind: "global_long_short_ratio",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: BINANCE_STATS_GRANULARITIES,
      earliestHistoryTs: BINANCE_VISION_METRICS_START_TS,
      summaryNote: "5m global account L/S ratio since 2020-09-01; 15m..1d recent 30d via REST.",
    },
  ],
  microstructure: [
    {
      kind: "liquidations",
      realtimeOnly: true,
      includedInHistoricalDownload: false,
      persistedForEvidenceSnapshot: true,
      note: "Realtime forceOrder stream only (1 msg/sec/symbol throttled); excluded from historical download management.",
    },
    {
      kind: "orderbook_summary",
      realtimeOnly: true,
      includedInHistoricalDownload: false,
      persistedForEvidenceSnapshot: true,
      note: "Realtime L2 depth summary (1m persisted snapshots); excluded from historical download management.",
    },
  ],
  summaryNote:
    "Binance: multi-year 15-timeframe klines, mark/index/premium & taker buy/sell since 2019-09; 5m OI & L/S ratios since 2020-09 (15m..1d recent 30d); liquidations & orderbook_summary realtime-only.",
});

export const OKX_DATA_CAPABILITY: VenueDataCapability = VenueDataCapabilitySchema.parse({
  venue: OKX_VENUE,
  displayName: "OKX",
  status: "ACTIVE",
  supportedContractTypes: ["perpetual", "spot"],
  bars: {
    supportedTimeframes: OKX_BAR_TIMEFRAMES,
    earliestPerpHistoryTs: OKX_PERP_START_TS,
    earliestSpotHistoryTs: OKX_SPOT_START_TS,
    supportsTakerBuyInBars: false,
    note: "Multi-year native klines across 14 timeframes (volume converted via ctVal; no bar-level taker buy volume).",
  },
  derivatives: [
    {
      kind: "funding_rate",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "settlement", earliestHistoryTs: OKX_PERP_START_TS }],
      earliestHistoryTs: OKX_PERP_START_TS,
      summaryNote: "Multi-year funding settlement history.",
    },
    {
      kind: "mark_price",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: OKX_KLINE_GRANULARITIES,
      earliestHistoryTs: OKX_PERP_START_TS,
      summaryNote: "Multi-year mark price candles across all 14 native OKX timeframes.",
    },
    {
      kind: "index_price",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: OKX_KLINE_GRANULARITIES,
      earliestHistoryTs: OKX_PERP_START_TS,
      summaryNote: "Multi-year index price candles across all 14 native OKX timeframes.",
    },
    {
      kind: "premium_index",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: OKX_KLINE_GRANULARITIES,
      earliestHistoryTs: OKX_PERP_START_TS,
      summaryNote: "Multi-year premium index (mark vs index) across all 14 native OKX timeframes.",
    },
    {
      kind: "open_interest",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: OKX_RUBIK_CONTRACT_GRANULARITIES,
      maxLookbackDays: OKX_1D_LOOKBACK_DAYS,
      summaryNote: "Capped at 1,440 points per period: 5m(5d)..1D(1440d).",
    },
    {
      kind: "open_interest_value",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: OKX_RUBIK_CONTRACT_GRANULARITIES,
      maxLookbackDays: OKX_1D_LOOKBACK_DAYS,
      summaryNote: "Capped at 1,440 points per period: 5m(5d)..1D(1440d).",
    },
    {
      kind: "taker_buy_volume",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: OKX_RUBIK_CONTRACT_GRANULARITIES,
      maxLookbackDays: OKX_1D_LOOKBACK_DAYS,
      summaryNote: "Capped at 1,440 points per period: 5m(5d)..1D(1440d).",
    },
    {
      kind: "taker_sell_volume",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: OKX_RUBIK_CONTRACT_GRANULARITIES,
      maxLookbackDays: OKX_1D_LOOKBACK_DAYS,
      summaryNote: "Capped at 1,440 points per period: 5m(5d)..1D(1440d).",
    },
    {
      kind: "top_long_short_position_ratio",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: OKX_RUBIK_CONTRACT_GRANULARITIES,
      maxLookbackDays: OKX_1D_LOOKBACK_DAYS,
      summaryNote: "Capped at 1,440 points per period: 5m(5d)..1D(1440d).",
    },
    {
      kind: "top_long_short_account_ratio",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: OKX_RUBIK_CONTRACT_GRANULARITIES,
      maxLookbackDays: OKX_1D_LOOKBACK_DAYS,
      summaryNote: "Capped at 1,440 points per period: 5m(5d)..1D(1440d).",
    },
    {
      kind: "global_long_short_ratio",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: OKX_RUBIK_GLOBAL_LS_GRANULARITIES,
      maxLookbackDays: OKX_1D_LOOKBACK_DAYS,
      summaryNote: "Capped at 1,440 points per period: 5m(5d), 1H(60d), 1D(1440d).",
    },
  ],
  microstructure: [
    {
      kind: "liquidations",
      realtimeOnly: true,
      includedInHistoricalDownload: false,
      persistedForEvidenceSnapshot: true,
      note: "Realtime WS liquidation stream only; excluded from historical download management.",
    },
    {
      kind: "orderbook_summary",
      realtimeOnly: true,
      includedInHistoricalDownload: false,
      persistedForEvidenceSnapshot: true,
      note: "Realtime L2 depth summary (1m persisted snapshots); excluded from historical download management.",
    },
  ],
  summaryNote:
    "OKX: multi-year 14-timeframe klines & mark/index/premium, funding; OI/top-L/S/taker 5m..1D (1,440 pts/period); global L/S 5m/1H/1D; liquidations & orderbook_summary realtime-only.",
});

export const ACTIVE_VENUE_CAPABILITIES: readonly VenueDataCapability[] = [
  BINANCE_DATA_CAPABILITY,
  OKX_DATA_CAPABILITY,
];

const VENUE_CAPABILITY_MAP = new Map<string, VenueDataCapability>(
  ACTIVE_VENUE_CAPABILITIES.map((cap) => [cap.venue, cap]),
);

/**
 * Deterministic registry lookup for active venue data capabilities.
 * Returns `null` for RESERVED or unknown venues.
 */
export function getVenueCapability(venue: string): VenueDataCapability | null {
  return VENUE_CAPABILITY_MAP.get(venue) ?? null;
}

/**
 * Returns deterministic capabilities for all active venues.
 */
export function listVenueCapabilities(): readonly VenueDataCapability[] {
  return ACTIVE_VENUE_CAPABILITIES;
}

const CAPABILITY_DAY_MS = 86_400_000;

export function getVenueEarliestBarHistoryTs(
  venue: string,
  contractType: ContractType,
): number | undefined {
  const cap = getVenueCapability(venue);
  if (!cap) {
    return undefined;
  }
  return contractType === "spot" ? cap.bars.earliestSpotHistoryTs : cap.bars.earliestPerpHistoryTs;
}

export interface VenueDerivativeRangeBound {
  readonly downloadable: boolean;
  readonly earliestTs?: number;
}

export function getVenueDownloadableDerivativeRange(
  venue: string,
  kind: DerivativeKind,
  refNowTs: number,
  granularity?: string,
): VenueDerivativeRangeBound {
  const cap = getVenueCapability(venue);
  if (!cap) {
    return { downloadable: true };
  }
  const rule = cap.derivatives.find((d) => d.kind === kind);
  if (!rule || !rule.downloadable || rule.tier === "UNAVAILABLE") {
    return { downloadable: false };
  }
  if (granularity !== undefined) {
    const granRule = rule.granularities.find((g) => g.granularity === granularity);
    if (!granRule) {
      return { downloadable: false };
    }
    const useRuleFallback =
      granRule.earliestHistoryTs === undefined && granRule.maxLookbackDays === undefined;
    const fromDate = granRule.earliestHistoryTs ?? (useRuleFallback ? rule.earliestHistoryTs : undefined);
    const lookbackDays = granRule.maxLookbackDays ?? (useRuleFallback ? rule.maxLookbackDays : undefined);
    const fromLookback =
      lookbackDays !== undefined
        ? Math.max(0, refNowTs - lookbackDays * CAPABILITY_DAY_MS)
        : undefined;
    const earliestTs =
      fromDate !== undefined && fromLookback !== undefined
        ? Math.max(fromDate, fromLookback)
        : (fromDate ?? fromLookback);
    return {
      downloadable: true,
      ...(earliestTs !== undefined ? { earliestTs } : {}),
    };
  }
  const fromDate = rule.earliestHistoryTs;
  const fromLookback =
    rule.maxLookbackDays !== undefined
      ? Math.max(0, refNowTs - rule.maxLookbackDays * CAPABILITY_DAY_MS)
      : undefined;
  const earliestTs =
    fromDate !== undefined && fromLookback !== undefined
      ? Math.max(fromDate, fromLookback)
      : (fromDate ?? fromLookback);
  return {
    downloadable: true,
    ...(earliestTs !== undefined ? { earliestTs } : {}),
  };
}

export interface ClippedDerivativeDownloadWindow {
  readonly earliestTs: number;
  readonly latestTs: number;
  readonly eligibleKinds: readonly DerivativeKind[];
}

export interface PlannedDerivativeGranularityDownload extends ClippedDerivativeDownloadWindow {
  readonly granularity: string;
}

/**
 * Computes the capability-constrained derivative download window and eligible kinds
 * for `[startTs, endTs]` at reference wall-clock `refNowTs`.
 * Returns `null` when no derivative kind has valid coverage in that window.
 */
export function getVenueDownloadableDerivativeWindow(
  venue: string,
  startTs: number,
  endTs: number,
  refNowTs: number = endTs,
): ClippedDerivativeDownloadWindow | null {
  if (endTs < startTs) {
    return null;
  }
  const eligibleKinds: DerivativeKind[] = [];
  let minStart = Number.MAX_SAFE_INTEGER;

  for (const kind of DERIVATIVE_KINDS) {
    const bound = getVenueDownloadableDerivativeRange(venue, kind, refNowTs);
    if (!bound.downloadable) {
      continue;
    }
    const effectiveStart =
      bound.earliestTs !== undefined ? Math.max(startTs, bound.earliestTs) : startTs;
    if (effectiveStart > endTs) {
      continue;
    }
    eligibleKinds.push(kind);
    if (effectiveStart < minStart) {
      minStart = effectiveStart;
    }
  }

  if (eligibleKinds.length === 0) {
    return null;
  }
  return {
    earliestTs: minStart,
    latestTs: endTs,
    eligibleKinds,
  };
}

const TIMEFRAME_ORDER_MAP = new Map<string, number>(
  TIMEFRAMES.map((tf, index) => [tf, index]),
);

function sortCanonicalGranularities(granularities: Iterable<string>): string[] {
  const unique = Array.from(new Set(granularities));
  return unique.sort((a, b) => {
    if (a === b) return 0;
    if (a === "settlement") return -1;
    if (b === "settlement") return 1;
    const ia = TIMEFRAME_ORDER_MAP.get(a);
    const ib = TIMEFRAME_ORDER_MAP.get(b);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return a.localeCompare(b);
  });
}

/**
 * Plans capability-constrained per-granularity derivative downloads for `[startTs, endTs]`.
 * Always includes `"settlement"` (`funding_rate`) when in bounds. When `requestedGranularities`
 * is omitted, derives target granularities from `fallbackTimeframes` and automatically includes
 * `"5m"` when needed to preserve multi-year OI/L-S coverage or when bars are finer than 5m.
 */
export function resolveVenueDerivativeDownloadPlan(
  venue: string,
  startTs: number,
  endTs: number,
  requestedGranularities?: readonly string[],
  refNowTs: number = endTs,
  fallbackTimeframes?: readonly Timeframe[],
): readonly PlannedDerivativeGranularityDownload[] {
  if (endTs < startTs) {
    return [];
  }

  const cap = getVenueCapability(venue);
  const tfOrder = new Set<string>(TIMEFRAMES);
  const targetGranularities: string[] = [];

  if (requestedGranularities && requestedGranularities.length > 0) {
    for (const g of sortCanonicalGranularities(requestedGranularities)) {
      if (!targetGranularities.includes(g)) {
        targetGranularities.push(g);
      }
    }
  } else {
    targetGranularities.push("settlement");
    const derived = new Set<string>(
      fallbackTimeframes && fallbackTimeframes.length > 0
        ? fallbackTimeframes.filter((tf) => tfOrder.has(tf))
        : ["5m"],
    );
    if (cap) {
      // Ensure legacy callers & syncLocalDatasets don't silently lose 5m OI/L-S coverage
      const needs5mCoverage = cap.derivatives.some((d) => {
        if (!d.downloadable || d.tier === "UNAVAILABLE") return false;
        const has5m = d.granularities.some((g) => g.granularity === "5m");
        if (!has5m) return false;
        const hasSelectedMatch = Array.from(derived).some((tf) => {
          const bound = getVenueDownloadableDerivativeRange(venue, d.kind, refNowTs, tf);
          if (!bound.downloadable) return false;
          const effStart = bound.earliestTs !== undefined ? Math.max(startTs, bound.earliestTs) : startTs;
          return effStart <= startTs || (bound.earliestTs === undefined && d.tier === "FULL_HISTORY");
        });
        if (!hasSelectedMatch) {
          const bound5m = getVenueDownloadableDerivativeRange(venue, d.kind, refNowTs, "5m");
          const eff5m =
            bound5m.earliestTs !== undefined ? Math.max(startTs, bound5m.earliestTs) : startTs;
          return bound5m.downloadable && eff5m <= endTs;
        }
        return false;
      });
      if (needs5mCoverage) {
        derived.add("5m");
      }
    } else if (derived.size === 0) {
      derived.add("5m");
    }
    for (const g of sortCanonicalGranularities(derived)) {
      if (g !== "settlement" && !targetGranularities.includes(g)) {
        targetGranularities.push(g);
      }
    }
  }

  if (!cap) {
    const fallbackGran = targetGranularities.find((g) => g !== "settlement") ?? "5m";
    return [
      {
        granularity: fallbackGran,
        earliestTs: startTs,
        latestTs: endTs,
        eligibleKinds: [...DERIVATIVE_KINDS],
      },
    ];
  }

  const plans: PlannedDerivativeGranularityDownload[] = [];
  for (const granularity of targetGranularities) {
    const eligibleKinds: DerivativeKind[] = [];
    let minStart = Number.MAX_SAFE_INTEGER;
    for (const kind of DERIVATIVE_KINDS) {
      const bound = getVenueDownloadableDerivativeRange(venue, kind, refNowTs, granularity);
      if (!bound.downloadable) {
        continue;
      }
      const effectiveStart =
        bound.earliestTs !== undefined ? Math.max(startTs, bound.earliestTs) : startTs;
      if (effectiveStart > endTs) {
        continue;
      }
      eligibleKinds.push(kind);
      if (effectiveStart < minStart) {
        minStart = effectiveStart;
      }
    }
    if (eligibleKinds.length > 0) {
      plans.push({
        granularity,
        earliestTs: minStart,
        latestTs: endTs,
        eligibleKinds,
      });
    }
  }

  return plans;
}
