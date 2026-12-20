import {
  DynamicCandidatePoolSchema,
  ScannerConfigSchema,
  absDec,
  addDec,
  assertDecimalStr,
  cmpDec,
  divDec,
  mulDec,
  subDec,
  type CandidateSelectionReason,
  type DecimalStr,
  type DynamicCandidateEntry,
  type DynamicCandidatePool,
  type MarketTickerSnapshot,
  type ScannerConfig,
} from "@talaria/types";

const ZERO_DEC = assertDecimalStr("0");
const HUNDRED_DEC = assertDecimalStr("100");
const TEN_THOUSAND_DEC = assertDecimalStr("10000");
const VOLUME_SPIKE_THRESHOLD_PCT = assertDecimalStr("15");
const OI_MOVER_THRESHOLD_PCT = assertDecimalStr("5");

const CANONICAL_REASON_ORDER: readonly CandidateSelectionReason[] = [
  "top_volume",
  "price_mover",
  "extreme_funding",
  "volume_spike",
  "oi_mover",
];

export interface EvaluateDynamicCandidatePoolInput {
  readonly snapshots: readonly MarketTickerSnapshot[];
  readonly config: ScannerConfig;
  readonly previousPool: DynamicCandidatePool | null;
  readonly previousBaseline: ReadonlyMap<string, MarketTickerSnapshot>;
  readonly nowTs: number;
}

interface ScoredCandidate {
  readonly snapshot: MarketTickerSnapshot;
  readonly reasons: Set<CandidateSelectionReason>;
  readonly score: DecimalStr;
}

function sortReasonsCanonical(reasons: ReadonlySet<CandidateSelectionReason>): CandidateSelectionReason[] {
  const ordered: CandidateSelectionReason[] = [];
  for (const reason of CANONICAL_REASON_ORDER) {
    if (reasons.has(reason)) {
      ordered.push(reason);
    }
  }
  return ordered;
}

function computeCandidateMetrics(
  snap: MarketTickerSnapshot,
  baseline: MarketTickerSnapshot | undefined,
  config: ScannerConfig,
): {
  readonly anomalyReasons: CandidateSelectionReason[];
  readonly score: DecimalStr;
} {
  const absChangePct = absDec(snap.priceChangePct24h);
  const absFunding = snap.fundingRate !== undefined ? absDec(snap.fundingRate) : ZERO_DEC;

  let volumeJumpPct = ZERO_DEC;
  if (
    baseline &&
    cmpDec(baseline.quoteVolume24h, ZERO_DEC) > 0 &&
    cmpDec(snap.quoteVolume24h, baseline.quoteVolume24h) > 0
  ) {
    volumeJumpPct = mulDec(
      divDec(subDec(snap.quoteVolume24h, baseline.quoteVolume24h), baseline.quoteVolume24h),
      HUNDRED_DEC,
    );
  }

  let oiDeltaPct = ZERO_DEC;
  const curOi = snap.openInterestValue ?? snap.openInterest;
  const baseOi = baseline ? (baseline.openInterestValue ?? baseline.openInterest) : undefined;
  if (curOi !== undefined && baseOi !== undefined && cmpDec(baseOi, ZERO_DEC) > 0) {
    oiDeltaPct = mulDec(divDec(absDec(subDec(curOi, baseOi)), baseOi), HUNDRED_DEC);
  }

  const anomalyReasons: CandidateSelectionReason[] = [];
  if (cmpDec(absChangePct, config.minAbsPriceChangePct24h) >= 0) {
    anomalyReasons.push("price_mover");
  }
  if (snap.fundingRate !== undefined && cmpDec(absFunding, config.minAbsFundingRate) >= 0) {
    anomalyReasons.push("extreme_funding");
  }
  if (cmpDec(volumeJumpPct, VOLUME_SPIKE_THRESHOLD_PCT) >= 0) {
    anomalyReasons.push("volume_spike");
  }
  if (cmpDec(oiDeltaPct, OI_MOVER_THRESHOLD_PCT) >= 0) {
    anomalyReasons.push("oi_mover");
  }

  const score = addDec(
    addDec(absChangePct, mulDec(absFunding, TEN_THOUSAND_DEC)),
    addDec(volumeJumpPct, oiDeltaPct),
  );
  return { anomalyReasons, score };
}

/**
 * Pure deterministic two-track L0 screener computing the `DynamicCandidatePool`
 * strictly with `DecimalStr` math (zero raw floats).
 */
export function evaluateDynamicCandidatePool(
  input: EvaluateDynamicCandidatePoolInput,
): DynamicCandidatePool {
  const config = ScannerConfigSchema.parse(input.config);
  const nowTs = input.nowTs;
  const nextRefreshTs = nowTs + config.refreshIntervalMs;

  const venueSet = new Set(config.venues.map((v) => v.trim().toLowerCase()));
  const maxAgeMs = Math.max(config.refreshIntervalMs * 2, 120_000);
  const freshInUniverse = input.snapshots.filter(
    (snap) =>
      snap.contractType === "perpetual" &&
      venueSet.has(snap.venue.trim().toLowerCase()) &&
      nowTs - snap.tsEvent <= maxAgeMs,
  );
  const eligible = freshInUniverse.filter(
    (snap) => cmpDec(snap.quoteVolume24h, config.minQuoteVolume24h) >= 0,
  );
  const totalUniverseCount = freshInUniverse.length;

  const prevById = new Map<string, DynamicCandidateEntry>();
  for (const prevEntry of input.previousPool?.entries ?? []) {
    prevById.set(prevEntry.instrumentId, prevEntry);
  }

  if (!config.enabled) {
    return DynamicCandidatePoolSchema.parse({
      refreshedTs: nowTs,
      nextRefreshTs,
      config,
      entries: [],
      addedInstrumentIds: [],
      removedInstrumentIds: Array.from(prevById.keys()).sort((a, b) => a.localeCompare(b)),
      totalUniverseCount,
    });
  }

  const metricsById = new Map<string, { anomalyReasons: CandidateSelectionReason[]; score: DecimalStr }>();
  for (const snap of eligible) {
    const rawBaseline = input.previousBaseline.get(snap.instrumentId);
    const freshBaseline =
      rawBaseline &&
      rawBaseline.tsEvent <= snap.tsEvent &&
      nowTs - rawBaseline.tsEvent <= maxAgeMs
        ? rawBaseline
        : undefined;
    metricsById.set(
      snap.instrumentId,
      computeCandidateMetrics(snap, freshBaseline, config),
    );
  }

  // Track 1: top quoteVolume24h perpetuals
  const topVolumeSorted = [...eligible].sort((a, b) => {
    const volCmp = cmpDec(b.quoteVolume24h, a.quoteVolume24h);
    if (volCmp !== 0) return volCmp;
    return a.instrumentId.localeCompare(b.instrumentId);
  });
  const topVolumePicks = topVolumeSorted.slice(0, config.topVolumeCount);

  // Track 2: anomaly hits sorted by deterministic composite score
  const anomalyHits = eligible
    .filter((snap) => (metricsById.get(snap.instrumentId)?.anomalyReasons.length ?? 0) > 0)
    .sort((a, b) => {
      const scoreA = metricsById.get(a.instrumentId)!.score;
      const scoreB = metricsById.get(b.instrumentId)!.score;
      const scoreCmp = cmpDec(scoreB, scoreA);
      if (scoreCmp !== 0) return scoreCmp;
      const volCmp = cmpDec(b.quoteVolume24h, a.quoteVolume24h);
      if (volCmp !== 0) return volCmp;
      return a.instrumentId.localeCompare(b.instrumentId);
    });
  const anomalyPicks = anomalyHits.slice(0, config.anomalyCount);

  // Merge deterministically honoring maxPoolSize (Track 1 liquidity base + Track 2 anomalies)
  const selectedById = new Map<string, ScoredCandidate>();
  const orderedIds: string[] = [];

  for (const snap of topVolumePicks) {
    if (orderedIds.length >= config.maxPoolSize) break;
    const m = metricsById.get(snap.instrumentId)!;
    const reasons = new Set<CandidateSelectionReason>(["top_volume", ...m.anomalyReasons]);
    selectedById.set(snap.instrumentId, { snapshot: snap, reasons, score: m.score });
    orderedIds.push(snap.instrumentId);
  }

  for (const snap of anomalyPicks) {
    const m = metricsById.get(snap.instrumentId)!;
    const existing = selectedById.get(snap.instrumentId);
    if (existing) {
      for (const reason of m.anomalyReasons) {
        existing.reasons.add(reason);
      }
      continue;
    }
    if (orderedIds.length >= config.maxPoolSize) break;
    const reasons = new Set<CandidateSelectionReason>(m.anomalyReasons);
    selectedById.set(snap.instrumentId, { snapshot: snap, reasons, score: m.score });
    orderedIds.push(snap.instrumentId);
  }

  const entries: DynamicCandidateEntry[] = [];
  const addedInstrumentIds: string[] = [];
  const selectedIdSet = new Set<string>(orderedIds);

  for (let i = 0; i < orderedIds.length; i += 1) {
    const id = orderedIds[i]!;
    const picked = selectedById.get(id)!;
    const prev = prevById.get(id);
    if (!prev) {
      addedInstrumentIds.push(id);
    }
    entries.push({
      instrumentId: id,
      venue: picked.snapshot.venue,
      symbol: picked.snapshot.symbol,
      reasons: sortReasonsCanonical(picked.reasons),
      rank: i + 1,
      score: picked.score,
      snapshot: picked.snapshot,
      enteredPoolTs: prev ? prev.enteredPoolTs : nowTs,
      lastSeenTs: picked.snapshot.tsEvent,
    });
  }

  const removedInstrumentIds = Array.from(prevById.keys())
    .filter((id) => !selectedIdSet.has(id))
    .sort((a, b) => a.localeCompare(b));

  return DynamicCandidatePoolSchema.parse({
    refreshedTs: nowTs,
    nextRefreshTs,
    config,
    entries,
    addedInstrumentIds: addedInstrumentIds.sort((a, b) => a.localeCompare(b)),
    removedInstrumentIds,
    totalUniverseCount,
  });
}

export function createEmptyDynamicCandidatePool(
  config: ScannerConfig,
  nowTs: number,
): DynamicCandidatePool {
  const parsed = ScannerConfigSchema.parse(config);
  return DynamicCandidatePoolSchema.parse({
    refreshedTs: nowTs,
    nextRefreshTs: nowTs + parsed.refreshIntervalMs,
    config: parsed,
    entries: [],
    addedInstrumentIds: [],
    removedInstrumentIds: [],
    totalUniverseCount: 0,
  });
}
