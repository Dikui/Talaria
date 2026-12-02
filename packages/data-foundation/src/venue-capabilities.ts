import {
  DERIVATIVE_KINDS,
  TIMEFRAMES,
  VenueDataCapabilitySchema,
  type ContractType,
  type DerivativeKind,
  type VenueDataCapability,
} from "@talaria/types";
import { BINANCE_VENUE, OKX_VENUE } from "./catalog.js";

const BINANCE_PERP_START_TS = Date.UTC(2019, 8, 1); // 2019-09-01T00:00:00Z
const BINANCE_SPOT_START_TS = Date.UTC(2017, 7, 1); // 2017-08-01T00:00:00Z
const BINANCE_VISION_METRICS_START_TS = Date.UTC(2020, 8, 1); // 2020-09-01T00:00:00Z

const OKX_PERP_START_TS = Date.UTC(2019, 8, 1); // 2019-09-01T00:00:00Z
const OKX_SPOT_START_TS = Date.UTC(2018, 0, 1); // 2018-01-01T00:00:00Z
const OKX_RUBIK_MAX_POINTS = 1_440;
const OKX_5M_LOOKBACK_DAYS = 5;
const OKX_1H_LOOKBACK_DAYS = 60;
const OKX_1D_LOOKBACK_DAYS = 1_460;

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
      granularities: [{ granularity: "settlement" }],
      earliestHistoryTs: BINANCE_PERP_START_TS,
      summaryNote: "Full-history funding settlement rates since 2019-09-01.",
    },
    {
      kind: "mark_price",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: BINANCE_PERP_START_TS,
      summaryNote: "Multi-year 5m mark price klines since 2019-09-01.",
    },
    {
      kind: "index_price",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: BINANCE_PERP_START_TS,
      summaryNote: "Multi-year 5m index price klines since 2019-09-01.",
    },
    {
      kind: "premium_index",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: BINANCE_PERP_START_TS,
      summaryNote: "Multi-year 5m premium index klines since 2019-09-01.",
    },
    {
      kind: "open_interest",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: BINANCE_VISION_METRICS_START_TS,
      summaryNote: "5m open interest (coin) via Binance Vision & REST since 2020-09-01.",
    },
    {
      kind: "open_interest_value",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: BINANCE_VISION_METRICS_START_TS,
      summaryNote: "5m open interest (USD) via Binance Vision & REST since 2020-09-01.",
    },
    {
      kind: "taker_buy_volume",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: BINANCE_PERP_START_TS,
      summaryNote: "5m taker buy volume derived from historical klines & REST since 2019-09-01.",
    },
    {
      kind: "taker_sell_volume",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: BINANCE_PERP_START_TS,
      summaryNote: "5m taker sell volume derived from historical klines & REST since 2019-09-01.",
    },
    {
      kind: "top_long_short_position_ratio",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: BINANCE_VISION_METRICS_START_TS,
      summaryNote: "5m top-trader position L/S ratio since 2020-09-01.",
    },
    {
      kind: "top_long_short_account_ratio",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: BINANCE_VISION_METRICS_START_TS,
      summaryNote: "5m top-trader account L/S ratio since 2020-09-01.",
    },
    {
      kind: "global_long_short_ratio",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: BINANCE_VISION_METRICS_START_TS,
      summaryNote: "5m global account L/S ratio since 2020-09-01.",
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
    "Binance: multi-year klines (bar-level taker buy), funding/mark/index/premium since 2019-09, 5m OI & L/S ratios since 2020-09; liquidations & orderbook_summary realtime-only.",
});

export const OKX_DATA_CAPABILITY: VenueDataCapability = VenueDataCapabilitySchema.parse({
  venue: OKX_VENUE,
  displayName: "OKX",
  status: "ACTIVE",
  supportedContractTypes: ["perpetual", "spot"],
  bars: {
    supportedTimeframes: TIMEFRAMES.filter((tf) => tf !== "8h"),
    earliestPerpHistoryTs: OKX_PERP_START_TS,
    earliestSpotHistoryTs: OKX_SPOT_START_TS,
    supportsTakerBuyInBars: false,
    note: "Multi-year native klines (volume converted via ctVal; no bar-level taker buy volume).",
  },
  derivatives: [
    {
      kind: "funding_rate",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "settlement" }],
      earliestHistoryTs: OKX_PERP_START_TS,
      summaryNote: "Multi-year funding settlement history.",
    },
    {
      kind: "mark_price",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: OKX_PERP_START_TS,
      summaryNote: "Multi-year 5m mark price candles.",
    },
    {
      kind: "index_price",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: OKX_PERP_START_TS,
      summaryNote: "Multi-year 5m index price candles.",
    },
    {
      kind: "premium_index",
      downloadable: true,
      tier: "FULL_HISTORY",
      granularities: [{ granularity: "5m" }],
      earliestHistoryTs: OKX_PERP_START_TS,
      summaryNote: "Multi-year 5m premium index (mark vs index).",
    },
    {
      kind: "open_interest",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: [
        { granularity: "5m", maxLookbackDays: OKX_5M_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
        { granularity: "1h", maxLookbackDays: OKX_1H_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
        { granularity: "1d", maxLookbackDays: OKX_1D_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
      ],
      maxLookbackDays: OKX_1D_LOOKBACK_DAYS,
      summaryNote: "Capped at 1,440 points per granularity: 5m(5d) + 1H(60d) + 1D(4y).",
    },
    {
      kind: "open_interest_value",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: [
        { granularity: "5m", maxLookbackDays: OKX_5M_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
        { granularity: "1h", maxLookbackDays: OKX_1H_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
        { granularity: "1d", maxLookbackDays: OKX_1D_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
      ],
      maxLookbackDays: OKX_1D_LOOKBACK_DAYS,
      summaryNote: "Capped at 1,440 points per granularity: 5m(5d) + 1H(60d) + 1D(4y).",
    },
    {
      kind: "taker_buy_volume",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: [
        { granularity: "5m", maxLookbackDays: OKX_5M_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
      ],
      maxLookbackDays: OKX_5M_LOOKBACK_DAYS,
      summaryNote: "5m taker buy volume only, bounded to recent 5 days (1,440-point cap).",
    },
    {
      kind: "taker_sell_volume",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: [
        { granularity: "5m", maxLookbackDays: OKX_5M_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
      ],
      maxLookbackDays: OKX_5M_LOOKBACK_DAYS,
      summaryNote: "5m taker sell volume only, bounded to recent 5 days (1,440-point cap).",
    },
    {
      kind: "top_long_short_position_ratio",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: [
        { granularity: "5m", maxLookbackDays: OKX_5M_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
        { granularity: "1h", maxLookbackDays: OKX_1H_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
        { granularity: "1d", maxLookbackDays: OKX_1D_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
      ],
      maxLookbackDays: OKX_1D_LOOKBACK_DAYS,
      summaryNote: "Capped at 1,440 points per granularity: 5m(5d) + 1H(60d) + 1D(4y).",
    },
    {
      kind: "top_long_short_account_ratio",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: [
        { granularity: "5m", maxLookbackDays: OKX_5M_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
        { granularity: "1h", maxLookbackDays: OKX_1H_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
        { granularity: "1d", maxLookbackDays: OKX_1D_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
      ],
      maxLookbackDays: OKX_1D_LOOKBACK_DAYS,
      summaryNote: "Capped at 1,440 points per granularity: 5m(5d) + 1H(60d) + 1D(4y).",
    },
    {
      kind: "global_long_short_ratio",
      downloadable: true,
      tier: "BOUNDED_LOOKBACK",
      granularities: [
        { granularity: "5m", maxLookbackDays: OKX_5M_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
        { granularity: "1h", maxLookbackDays: OKX_1H_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
        { granularity: "1d", maxLookbackDays: OKX_1D_LOOKBACK_DAYS, maxPoints: OKX_RUBIK_MAX_POINTS },
      ],
      maxLookbackDays: OKX_1D_LOOKBACK_DAYS,
      summaryNote: "Capped at 1,440 points per granularity: 5m(5d) + 1H(60d) + 1D(4y).",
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
    "OKX: multi-year klines, funding/mark/index/premium; OI & L/S capped at 1,440 pts (5m: 5d, 1H: 60d, 1D: 4y); taker buy/sell 5m(5d); liquidations & orderbook_summary realtime-only.",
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
): VenueDerivativeRangeBound {
  const cap = getVenueCapability(venue);
  if (!cap) {
    return { downloadable: true };
  }
  const rule = cap.derivatives.find((d) => d.kind === kind);
  if (!rule || !rule.downloadable || rule.tier === "UNAVAILABLE") {
    return { downloadable: false };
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
