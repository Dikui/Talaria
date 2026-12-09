import type {
  BarRecord,
  DerivativeKind,
  DerivativeRecord,
  FeedConnectionMode,
  FeedStreamStatus,
  LiquidationRecord,
  OrderBookSummaryRecord,
  Timeframe,
} from "@talaria/types";
import { formatCompactValue } from "./format.js";

const FIXED_TIMEFRAME_MS: Readonly<Record<Exclude<Timeframe, "1M">, number>> = {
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
};

/**
 * Computes the exclusive close timestamp (ms) of a bar starting at `tsOpen`.
 */
export function expectedBarCloseTs(tsOpen: number, timeframe: Timeframe): number {
  if (timeframe === "1M") {
    const d = new Date(tsOpen);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  return tsOpen + FIXED_TIMEFRAME_MS[timeframe];
}

/**
 * Returns `bars` as-is when already sorted ascending by `tsEvent`, or a sorted copy otherwise.
 */
export function ensureSortedBars(bars: readonly BarRecord[]): readonly BarRecord[] {
  for (let i = 1; i < bars.length; i += 1) {
    if (bars[i]!.tsEvent < bars[i - 1]!.tsEvent) {
      return [...bars].sort((a, b) => a.tsEvent - b.tsEvent);
    }
  }
  return bars;
}

/**
 * Resolves the bar corresponding to `crosshairTime` in `sortedBars` (ascending by `tsEvent`).
 * Matches either exact `tsEvent` or any timestamp inside `[bar.tsEvent, expectedBarCloseTs)`.
 */
export function resolveHoveredBar(
  sortedBars: readonly BarRecord[],
  crosshairTime: number | null,
  timeframe: Timeframe,
): BarRecord | null {
  if (crosshairTime === null || !Number.isFinite(crosshairTime) || sortedBars.length === 0) {
    return null;
  }
  let lo = 0;
  let hi = sortedBars.length - 1;
  let match: BarRecord | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const bar = sortedBars[mid]!;
    if (bar.tsEvent <= crosshairTime) {
      match = bar;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (!match) {
    return null;
  }
  if (match.tsEvent === crosshairTime || crosshairTime < expectedBarCloseTs(match.tsEvent, timeframe)) {
    return match;
  }
  return null;
}

function isNewerDerivativeRecord(candidate: DerivativeRecord, current: DerivativeRecord): boolean {
  if (candidate.tsAvailable !== current.tsAvailable) {
    return candidate.tsAvailable > current.tsAvailable;
  }
  return (candidate.revision ?? 0) >= (current.revision ?? 0);
}

/**
 * Groups derivative records by `kind`, deduplicating `(kind, tsEvent)` by latest
 * `(tsAvailable, revision)` and sorting each kind ascending by `tsEvent`.
 */
export function buildDerivativeIndex(
  derivatives: readonly DerivativeRecord[],
): ReadonlyMap<DerivativeKind, readonly DerivativeRecord[]> {
  const dedupedByKind = new Map<DerivativeKind, Map<number, DerivativeRecord>>();
  for (const rec of derivatives) {
    let byTs = dedupedByKind.get(rec.kind);
    if (!byTs) {
      byTs = new Map<number, DerivativeRecord>();
      dedupedByKind.set(rec.kind, byTs);
    }
    const existing = byTs.get(rec.tsEvent);
    if (!existing || isNewerDerivativeRecord(rec, existing)) {
      byTs.set(rec.tsEvent, rec);
    }
  }

  const index = new Map<DerivativeKind, readonly DerivativeRecord[]>();
  for (const [kind, byTs] of dedupedByKind.entries()) {
    const sorted = Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
    index.set(kind, sorted);
  }
  return index;
}

function binarySearchLatestAtOrBefore<T extends { readonly tsEvent: number }>(
  records: readonly T[],
  targetTs: number,
): T | null {
  let lo = 0;
  let hi = records.length - 1;
  let match: T | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const item = records[mid]!;
    if (item.tsEvent <= targetTs) {
      match = item;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return match;
}

/**
 * Aligns derivative records to `bar` using ASOF semantics (`tsEvent <= expectedBarCloseTs - 1`).
 */
export function alignDerivativesToBar(
  index: ReadonlyMap<DerivativeKind, readonly DerivativeRecord[]>,
  bar: BarRecord,
  timeframe: Timeframe,
): Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>> {
  const barCloseExclusive = expectedBarCloseTs(bar.tsEvent, timeframe) - 1;
  const aligned: Partial<Record<DerivativeKind, DerivativeRecord>> = {};
  for (const [kind, series] of index.entries()) {
    const match = binarySearchLatestAtOrBefore(series, barCloseExclusive);
    if (match) {
      aligned[kind] = match;
    }
  }
  return aligned;
}

/**
 * Finds the latest orderbook summary strictly inside `[bar.tsEvent, expectedBarCloseTs)`.
 */
export function resolveBarOrderBookSummary(
  orderBookSummaries: readonly OrderBookSummaryRecord[],
  bar: BarRecord,
  timeframe: Timeframe,
): OrderBookSummaryRecord | null {
  if (orderBookSummaries.length === 0) {
    return null;
  }
  const barOpen = bar.tsEvent;
  const barClose = expectedBarCloseTs(barOpen, timeframe);
  let best: OrderBookSummaryRecord | null = null;
  for (const rec of orderBookSummaries) {
    if (rec.tsEvent < barOpen || rec.tsEvent >= barClose) {
      continue;
    }
    if (
      !best ||
      rec.tsEvent > best.tsEvent ||
      (rec.tsEvent === best.tsEvent && rec.tsAvailable >= best.tsAvailable)
    ) {
      best = rec;
    }
  }
  return best;
}

/**
 * Returns liquidation records falling inside `[bar.tsEvent, expectedBarCloseTs)`.
 */
export function resolveBarLiquidations(
  liquidations: readonly LiquidationRecord[],
  bar: BarRecord,
  timeframe: Timeframe,
): readonly LiquidationRecord[] {
  if (liquidations.length === 0) {
    return [];
  }
  const barOpen = bar.tsEvent;
  const barClose = expectedBarCloseTs(barOpen, timeframe);
  return liquidations.filter((ev) => ev.tsEvent >= barOpen && ev.tsEvent < barClose);
}

/**
 * Resolves basis ratio string from `premium_index`, falling back to `(mark - index) / index`.
 */
export function resolveBasisRatioRaw(
  derivatives: Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>,
): string | undefined {
  if (derivatives.premium_index) {
    return derivatives.premium_index.value;
  }
  const mark = derivatives.mark_price;
  const idx = derivatives.index_price;
  if (!mark || !idx) {
    return undefined;
  }
  const markNum = Number(mark.value);
  const idxNum = Number(idx.value);
  if (!Number.isFinite(markNum) || !Number.isFinite(idxNum) || idxNum <= 0) {
    return undefined;
  }
  return String((markNum - idxNum) / idxNum);
}

/**
 * Formats open interest contract/coin amount and USD value for display.
 */
export function formatOpenInterestReadout(
  oiRec: DerivativeRecord | undefined,
  oiUsdRec: DerivativeRecord | undefined,
): string {
  if (oiRec && oiUsdRec) {
    return `${formatCompactValue(oiRec.value)} ($${formatCompactValue(oiUsdRec.value)})`;
  }
  if (oiRec) {
    return formatCompactValue(oiRec.value);
  }
  if (oiUsdRec) {
    return `$${formatCompactValue(oiUsdRec.value)}`;
  }
  return "—";
}

function derivativeIdentityKey(rec: DerivativeRecord): string {
  return `${rec.kind}:${rec.granularity ?? ""}:${rec.tsEvent}`;
}

/**
 * Merges historical derivative records, deduplicating `(kind, granularity, tsEvent)` and sorting ascending.
 */
export function mergeDerivativeRecords(
  existing: readonly DerivativeRecord[],
  incoming: readonly DerivativeRecord[],
): readonly DerivativeRecord[] {
  if (incoming.length === 0) {
    return existing;
  }
  const byKey = new Map<string, DerivativeRecord>();
  for (const rec of existing) {
    const key = derivativeIdentityKey(rec);
    const cur = byKey.get(key);
    if (!cur || isNewerDerivativeRecord(rec, cur)) {
      byKey.set(key, rec);
    }
  }
  for (const rec of incoming) {
    const key = derivativeIdentityKey(rec);
    const cur = byKey.get(key);
    if (!cur || isNewerDerivativeRecord(rec, cur)) {
      byKey.set(key, rec);
    }
  }
  return Array.from(byKey.values()).sort(
    (a, b) => a.tsEvent - b.tsEvent || a.kind.localeCompare(b.kind),
  );
}

function isLaterDerivativeTick(candidate: DerivativeRecord, current: DerivativeRecord): boolean {
  if (candidate.tsEvent !== current.tsEvent) {
    return candidate.tsEvent > current.tsEvent;
  }
  return isNewerDerivativeRecord(candidate, current);
}

/**
 * Upserts a live derivative tick using 1-minute bucketing per `(kind, granularity)` to bound memory.
 */
export function upsertLiveDerivativeRecord(
  existing: readonly DerivativeRecord[],
  record: DerivativeRecord,
  maxPerKind = 2000,
): readonly DerivativeRecord[] {
  const bucket = Math.floor(record.tsEvent / 60_000);
  const recordGranularity = record.granularity ?? "";

  let replacedSameBucket = false;
  let skippedOlder = false;
  const nextSameKind: DerivativeRecord[] = [];
  const otherKinds: DerivativeRecord[] = [];

  for (const cur of existing) {
    if (cur.kind !== record.kind) {
      otherKinds.push(cur);
      continue;
    }
    const curGranularity = cur.granularity ?? "";
    if (curGranularity === recordGranularity && Math.floor(cur.tsEvent / 60_000) === bucket) {
      replacedSameBucket = true;
      if (isLaterDerivativeTick(record, cur)) {
        nextSameKind.push(record);
      } else {
        skippedOlder = true;
        nextSameKind.push(cur);
      }
    } else {
      nextSameKind.push(cur);
    }
  }

  if (skippedOlder) {
    return existing;
  }
  if (!replacedSameBucket) {
    nextSameKind.push(record);
  }
  nextSameKind.sort((a, b) => a.tsEvent - b.tsEvent);
  const cappedSameKind =
    nextSameKind.length > maxPerKind ? nextSameKind.slice(-maxPerKind) : nextSameKind;

  return [...otherKinds, ...cappedSameKind].sort(
    (a, b) => a.tsEvent - b.tsEvent || a.kind.localeCompare(b.kind),
  );
}

/**
 * Merges orderbook summaries using 1-minute bucketing and caps total records to `maxRecords`.
 */
export function mergeOrderBookSummaries(
  existing: readonly OrderBookSummaryRecord[],
  incoming: readonly OrderBookSummaryRecord[],
  maxRecords = 2000,
): readonly OrderBookSummaryRecord[] {
  if (incoming.length === 0) {
    return existing;
  }
  const byBucket = new Map<number, OrderBookSummaryRecord>();
  const add = (rec: OrderBookSummaryRecord) => {
    const bucket = Math.floor(rec.tsEvent / 60_000);
    const cur = byBucket.get(bucket);
    if (
      !cur ||
      rec.tsEvent > cur.tsEvent ||
      (rec.tsEvent === cur.tsEvent && rec.tsAvailable >= cur.tsAvailable)
    ) {
      byBucket.set(bucket, rec);
    }
  };
  for (const rec of existing) add(rec);
  for (const rec of incoming) add(rec);
  const sorted = Array.from(byBucket.values()).sort(
    (a, b) => a.tsEvent - b.tsEvent || a.tsAvailable - b.tsAvailable,
  );
  return sorted.length > maxRecords ? sorted.slice(-maxRecords) : sorted;
}

/**
 * Merges liquidation records deduplicating via `keyFn`, sorted ascending and capped to `maxRecords`.
 */
export function mergeLiquidationRecords(
  existing: readonly LiquidationRecord[],
  incoming: readonly LiquidationRecord[],
  keyFn: (record: LiquidationRecord) => string,
  maxRecords = 2000,
): readonly LiquidationRecord[] {
  if (incoming.length === 0) {
    return existing;
  }
  const byKey = new Map<string, LiquidationRecord>();
  const add = (rec: LiquidationRecord) => {
    const key = keyFn(rec);
    const cur = byKey.get(key);
    if (!cur || rec.tsAvailable >= cur.tsAvailable) {
      byKey.set(key, rec);
    }
  };
  for (const rec of existing) add(rec);
  for (const rec of incoming) add(rec);
  const sorted = Array.from(byKey.values()).sort(
    (a, b) => a.tsEvent - b.tsEvent || a.tsAvailable - b.tsAvailable,
  );
  return sorted.length > maxRecords ? sorted.slice(-maxRecords) : sorted;
}

export interface DetectedChartGap {
  readonly prevBarTs: number;
  readonly nextBarTs: number;
  readonly prevBarIndex: number;
  readonly nextBarIndex: number;
  readonly gapStartTs: number;
  readonly gapEndTs: number;
  readonly missingBars: number;
  readonly durationMs: number;
}

/**
 * Detects time gaps between adjacent ascending bars relative to `timeframe`.
 */
export function detectOhlcvBarGaps(
  bars: readonly { readonly time: number }[],
  timeframe: Timeframe,
): readonly DetectedChartGap[] {
  if (bars.length < 2) {
    return [];
  }
  const gaps: DetectedChartGap[] = [];
  for (let i = 1; i < bars.length; i += 1) {
    const prev = bars[i - 1]!;
    const curr = bars[i]!
    if (!Number.isFinite(prev.time) || !Number.isFinite(curr.time) || curr.time <= prev.time) {
      continue;
    }
    const expectedNext = expectedBarCloseTs(prev.time, timeframe);
    if (curr.time <= expectedNext) {
      continue;
    }
    let missingBars = 1;
    if (timeframe === "1M") {
      let cursor = expectedNext;
      let count = 0;
      while (cursor < curr.time && count < 1200) {
        count += 1;
        cursor = expectedBarCloseTs(cursor, "1M");
      }
      missingBars = Math.max(1, count);
    } else {
      const tfMs = FIXED_TIMEFRAME_MS[timeframe];
      missingBars = Math.max(1, Math.round((curr.time - expectedNext) / tfMs));
    }
    gaps.push({
      prevBarTs: prev.time,
      nextBarTs: curr.time,
      prevBarIndex: i - 1,
      nextBarIndex: i,
      gapStartTs: expectedNext,
      gapEndTs: curr.time,
      missingBars,
      durationMs: curr.time - expectedNext,
    });
  }
  return gaps;
}

export function formatCompactDuration(durationMs: number, locale: "zh" | "en"): string {
  const totalMinutes = Math.max(1, Math.floor(Math.max(0, durationMs) / 60_000));
  const days = Math.floor(totalMinutes / 1_440);
  const hours = Math.floor((totalMinutes % 1_440) / 60);
  const minutes = totalMinutes % 60;
  if (locale === "zh") {
    if (days > 0) {
      return hours > 0 ? `${days}天${hours}小时` : `${days}天`;
    }
    if (hours > 0) {
      return minutes > 0 ? `${hours}小时${minutes}分钟` : `${hours}小时`;
    }
    return `${minutes}分钟`;
  }
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return `${minutes}m`;
}

export interface TailLagSummary {
  readonly lagMs: number;
  readonly missingClosedBars: number;
  readonly latestBarTs: number;
  readonly expectedCloseTs: number;
}

export function computeTailLagSummary(input: {
  readonly latestBarTs: number | null;
  readonly timeframe: Timeframe;
  readonly nowTs: number;
  readonly isDemoMode?: boolean;
  readonly isReplayActive?: boolean;
  readonly feedMode?: FeedConnectionMode;
}): TailLagSummary | null {
  if (input.latestBarTs === null || input.isDemoMode || input.isReplayActive) {
    return null;
  }
  if (!Number.isFinite(input.latestBarTs) || !Number.isFinite(input.nowTs)) {
    return null;
  }
  const expectedCloseTs = expectedBarCloseTs(input.latestBarTs, input.timeframe);
  const lagMs = input.nowTs - expectedCloseTs;
  if (lagMs <= 0) {
    return null;
  }
  const tfMs =
    input.timeframe === "1M"
      ? expectedCloseTs - input.latestBarTs
      : FIXED_TIMEFRAME_MS[input.timeframe];
  const isFeedDegraded =
    input.feedMode === "RECONNECTING" ||
    input.feedMode === "STALE" ||
    input.feedMode === "OFFLINE";
  const thresholdMs = isFeedDegraded ? 60_000 : Math.max(tfMs, 90_000);
  if (lagMs < thresholdMs) {
    return null;
  }

  let missingClosedBars = 0;
  if (input.timeframe === "1M") {
    let cursor = expectedCloseTs;
    while (expectedBarCloseTs(cursor, "1M") <= input.nowTs && missingClosedBars < 1200) {
      missingClosedBars += 1;
      cursor = expectedBarCloseTs(cursor, "1M");
    }
  } else {
    missingClosedBars = Math.max(0, Math.floor(lagMs / tfMs));
  }

  return {
    lagMs,
    missingClosedBars,
    latestBarTs: input.latestBarTs,
    expectedCloseTs,
  };
}

export type UpstreamFeedHealthState =
  | "LIVE"
  | "DEMO"
  | "BACKFILLING"
  | "RECONNECTING"
  | "STALE"
  | "OFFLINE"
  | "IDLE";

export interface UpstreamFeedHealthSummary {
  readonly state: UpstreamFeedHealthState;
  readonly isAlert: boolean;
  readonly affectedCount: number;
  readonly totalCount: number;
  readonly maxReconnectAttempt: number;
  readonly reason: string | null;
  readonly detailLines: readonly string[];
}

const FEED_MODE_SEVERITY: Readonly<Record<FeedConnectionMode, number>> = {
  OFFLINE: 5,
  RECONNECTING: 4,
  STALE: 3,
  BACKFILLING: 2,
  DEMO: 1,
  LIVE: 0,
};

function isUnhealthyFeedMode(mode: FeedConnectionMode): boolean {
  return mode === "OFFLINE" || mode === "RECONNECTING" || mode === "STALE";
}

function compactUpstreamErrorMessage(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (!collapsed) return "";
  const fetchFailedIdx = collapsed.indexOf("fetch failed:");
  let concise =
    fetchFailedIdx >= 0
      ? collapsed.slice(fetchFailedIdx + "fetch failed:".length).trim()
      : collapsed.replace(/^[a-z0-9_-]+\s+(?:GET|POST)\s+https?:\/\/\S+\s*/i, "").trim();
  if (!concise) {
    concise = collapsed;
  }
  return concise.length > 44 ? `${concise.slice(0, 41)}...` : concise;
}

/**
 * Aggregates upstream exchange feed stream statuses for the active instrument/timeframe.
 */
export function summarizeUpstreamFeedHealth(input: {
  readonly feedStatuses: readonly FeedStreamStatus[];
  readonly activeInstrumentId?: string;
  readonly activeTimeframe?: Timeframe;
  readonly wsStatus: "connected" | "connecting" | "disconnected";
}): UpstreamFeedHealthSummary {
  if (input.wsStatus === "disconnected") {
    return {
      state: "OFFLINE",
      isAlert: true,
      affectedCount: 0,
      totalCount: input.feedStatuses.length,
      maxReconnectAttempt: 0,
      reason: null,
      detailLines: [],
    };
  }

  const scoped = input.activeInstrumentId
    ? input.feedStatuses.filter((s) => s.instrumentId === input.activeInstrumentId)
    : [];
  const targetStreams = scoped.length > 0 ? scoped : input.feedStatuses;
  if (targetStreams.length === 0) {
    return {
      state: "IDLE",
      isAlert: false,
      affectedCount: 0,
      totalCount: 0,
      maxReconnectAttempt: 0,
      reason: null,
      detailLines: [],
    };
  }

  const activeBarsStream = targetStreams.find(
    (s) =>
      s.instrumentId === input.activeInstrumentId &&
      s.timeframe === input.activeTimeframe &&
      s.kind === "bars",
  );
  const unhealthy = targetStreams.filter((s) => isUnhealthyFeedMode(s.mode));

  let primaryMode: FeedConnectionMode = targetStreams[0]!.mode;
  if (activeBarsStream && isUnhealthyFeedMode(activeBarsStream.mode)) {
    primaryMode = activeBarsStream.mode;
  } else {
    for (const stream of targetStreams) {
      if (FEED_MODE_SEVERITY[stream.mode] > FEED_MODE_SEVERITY[primaryMode]) {
        primaryMode = stream.mode;
      }
    }
  }

  const isAlert = isUnhealthyFeedMode(primaryMode);
  const maxReconnectAttempt = targetStreams.reduce(
    (max, s) => Math.max(max, s.reconnectAttempt ?? 0),
    0,
  );

  let rawReason = "";
  if (activeBarsStream && isUnhealthyFeedMode(activeBarsStream.mode) && activeBarsStream.message?.trim()) {
    rawReason = activeBarsStream.message.trim();
  }
  if (!rawReason) {
    const sortedUnhealthy = [...unhealthy].sort(
      (a, b) =>
        FEED_MODE_SEVERITY[b.mode] - FEED_MODE_SEVERITY[a.mode] ||
        (b.reconnectAttempt ?? 0) - (a.reconnectAttempt ?? 0),
    );
    rawReason = sortedUnhealthy.find((s) => Boolean(s.message?.trim()))?.message?.trim() ?? "";
  }
  if (!rawReason) {
    rawReason =
      input.feedStatuses
        .filter((s) => isUnhealthyFeedMode(s.mode))
        .find((s) => Boolean(s.message?.trim()))
        ?.message?.trim() ?? "";
  }

  const reason = rawReason ? compactUpstreamErrorMessage(rawReason) : null;
  const detailLines = targetStreams.map((s) => {
    const attemptSuffix = s.reconnectAttempt > 0 ? ` #${s.reconnectAttempt}` : "";
    const msgSuffix = s.message?.trim() ? `: ${s.message.trim()}` : "";
    return `${s.streamKey} [${s.mode}${attemptSuffix}]${msgSuffix}`;
  });

  return {
    state: primaryMode,
    isAlert,
    affectedCount: unhealthy.length,
    totalCount: targetStreams.length,
    maxReconnectAttempt,
    reason,
    detailLines,
  };
}
