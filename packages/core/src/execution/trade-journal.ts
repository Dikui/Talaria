import type { DecimalStr, PositionRound, TradeJournalEntry } from "@talaria/types";
import { dec, fmtDec } from "./decimal-math.js";

/** Gross target projection only. Unpriced remainders have no full-round planned R. */
export function plannedTargetR(round: PositionRound): DecimalStr | null {
  // Targets are placed for the original position only. Older rounds count
  // submissions, so full coverage cannot be verified after an add-on attempt.
  if (round.hasAddOnFill ?? (round.addOnCount > 0)) return null;
  // Older rounds only stored the last target list. After an intervention we
  // cannot assume that list still represents the original plan.
  if (!round.initialTakeProfitTargets && round.interventionCount > 0) return null;
  const risk = dec(round.initialRiskAmount);
  if (!risk.gt("0")) return null;

  const entry = dec(round.entryAvgPrice);
  let totalPct = dec("0");
  let reward = dec("0");
  for (const target of round.initialTakeProfitTargets ?? round.takeProfitTargets) {
    const pct = dec(target.ratioPct);
    if (!pct.gt("0")) return null;
    totalPct = totalPct.plus(pct);
    const gain = round.direction === "long" ? dec(target.price).minus(entry) : entry.minus(target.price);
    reward = reward.plus(gain.times(pct));
  }
  if (!totalPct.eq("100")) return null;
  return fmtDec(reward.times(round.peakQty).dividedBy("100").dividedBy(risk));
}

// ADR-0012: only a known outcome of the original plan can measure the impact
// of an intervention. Legacy rows used the first target or a synthetic 2R.
export function journalAttribution(entry: TradeJournalEntry, legacyRound: PositionRound | null): TradeJournalEntry {
  const baseline = entry.complianceStatus === "COMPLIANT" ? entry.actualR : entry.plannedCounterfactualR ?? null;
  const legacy = entry.plannedCounterfactualR === undefined;
  return {
    ...entry,
    plannedR: legacy ? (legacyRound && plannedTargetR(legacyRound)) : entry.plannedR,
    plannedCounterfactualR: baseline,
    complianceLeakageR: baseline === null ? null : fmtDec(dec(entry.actualR).minus(baseline)),
  };
}
