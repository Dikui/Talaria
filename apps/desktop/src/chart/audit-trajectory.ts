import type {
  AnalysisConclusion,
  DecisionGateStage,
  DecisionGateStatus,
  SubAccountConfig,
} from "@talaria/types";
import { DECISION_GATE_STAGES } from "@talaria/types";
import { normalizeSixGates } from "./agent-trajectory.js";

/**
 * Canonical 6-gate decision pipeline order shared across Trade and Audit views.
 */
export const STAGE_ORDER: readonly DecisionGateStage[] = DECISION_GATE_STAGES;

/**
 * Default Sub-Account risk guardrails mirroring `createDefaultSubAccountConfig`
 * in `packages/core/src/execution/two-phase-ledger.ts`.
 */
export const TALARIA_DEFAULT_RISK_GUARDRAILS = {
  maxCompositeLeverage: 3,
  defaultRUnitPct: 1,
  maxSingleRPct: 2,
  maxOpenRiskR: 6,
  maxClusterRiskR: 3,
  minNetRR: 1.5,
  liqSafetyBufferPct: 1,
  dailyLossLimitPct: 5,
  peakDrawdownSoftPct: 10,
  peakDrawdownHardPct: 15,
  maxConsecutiveLosses: 5,
  highVolPercentileThreshold: 85,
  highVolRiskScale: 0.5,
} as const;

export const COUNTERFACTUAL_HORIZONS_HOURS = [4, 24] as const;
export type CounterfactualHorizonHours = (typeof COUNTERFACTUAL_HORIZONS_HOURS)[number];

export interface DecisionGateFunnelStageStat {
  readonly stage: DecisionGateStage;
  readonly counts: Readonly<Record<DecisionGateStatus, number>>;
  readonly reachedCount: number;
  readonly survivalCount: number;
  readonly survivalRatePct: number;
  readonly stagePassRatePct: number;
}

export interface DecisionGateFunnelSummary {
  readonly totalCount: number;
  readonly tracedCount: number;
  readonly untraceableCount: number;
  readonly stages: readonly DecisionGateFunnelStageStat[];
}

export type RuleConfigConflictCode =
  | "MAX_COMPOSITE_LEVERAGE_EXCEEDED"
  | "DEFAULT_R_UNIT_EXCEEDED"
  | "MAX_SINGLE_R_EXCEEDED"
  | "MIN_NET_RR_BELOW_BASELINE"
  | "DAILY_LOSS_LIMIT_EXCEEDED"
  | "PEAK_DRAWDOWN_HARD_EXCEEDED"
  | "LIQ_SAFETY_BUFFER_BELOW_BASELINE"
  | "RECORDED_MIN_RR_MISMATCH";

export type RuleConfigConflictSeverity = "warn" | "danger";

export interface RuleConfigConflict {
  readonly id: string;
  readonly code: RuleConfigConflictCode;
  readonly stage: DecisionGateStage;
  readonly severity: RuleConfigConflictSeverity;
  readonly actualValue: string;
  readonly expectedValue: string;
  readonly count?: number;
  readonly conclusionIds?: readonly string[];
}

export interface CounterfactualBarInput {
  readonly tsEvent: number;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
}

export interface CounterfactualHorizonResult {
  readonly horizonHours: CounterfactualHorizonHours;
  readonly horizonEndTs: number;
  readonly insufficientSample: boolean;
  readonly direction: "long" | "short";
  readonly entryPrice: number | null;
  readonly exitPrice: number | null;
  readonly firstBarTs: number | null;
  readonly lastBarTs: number | null;
  readonly barCount: number;
  readonly returnPct: number | null;
  readonly maxFavorablePct: number | null;
  readonly maxDrawdownPct: number | null;
}

export interface ZeroLookaheadCounterfactualResult {
  readonly anchorTs: number;
  readonly barMs: number;
  readonly firstEligibleOpenTs: number;
  readonly direction: "long" | "short";
  readonly entryPrice: number | null;
  readonly firstBarTs: number | null;
  readonly horizons: Readonly<Record<CounterfactualHorizonHours, CounterfactualHorizonResult>>;
}

/**
 * Returns every pipeline stage whose gate status is explicitly `BLOCK`.
 */
export function getConclusionBlockedStages(
  conclusion: AnalysisConclusion,
): readonly DecisionGateStage[] {
  if (!conclusion.decisionTrace) return [];
  return normalizeSixGates(conclusion)
    .filter(({ record }) => record?.status === "BLOCK")
    .map(({ stage }) => stage);
}

/**
 * Matches a conclusion against the blocked-gate stage dropdown filter.
 */
export function matchesBlockedGateFilter(
  conclusion: AnalysisConclusion,
  stageFilter: "ALL" | DecisionGateStage,
): boolean {
  if (stageFilter === "ALL") return true;
  return getConclusionBlockedStages(conclusion).includes(stageFilter);
}

/**
 * Aggregates per-stage gate status counts and cumulative survival across all
 * traced conclusions while counting legacy records without `decisionTrace`.
 */
export function computeDecisionGateFunnel(
  conclusions: readonly AnalysisConclusion[],
): DecisionGateFunnelSummary {
  const countsByStage: Record<DecisionGateStage, Record<DecisionGateStatus, number>> = {
    TRIGGER: { PASS: 0, WARN: 0, BLOCK: 0, SKIP: 0 },
    SYSTEM_HEALTH: { PASS: 0, WARN: 0, BLOCK: 0, SKIP: 0 },
    REGIME: { PASS: 0, WARN: 0, BLOCK: 0, SKIP: 0 },
    STRUCTURE: { PASS: 0, WARN: 0, BLOCK: 0, SKIP: 0 },
    SIZING: { PASS: 0, WARN: 0, BLOCK: 0, SKIP: 0 },
    OUTPUT: { PASS: 0, WARN: 0, BLOCK: 0, SKIP: 0 },
  };
  const reachedByStage: Record<DecisionGateStage, number> = {
    TRIGGER: 0,
    SYSTEM_HEALTH: 0,
    REGIME: 0,
    STRUCTURE: 0,
    SIZING: 0,
    OUTPUT: 0,
  };
  const survivedByStage: Record<DecisionGateStage, number> = {
    TRIGGER: 0,
    SYSTEM_HEALTH: 0,
    REGIME: 0,
    STRUCTURE: 0,
    SIZING: 0,
    OUTPUT: 0,
  };

  let tracedCount = 0;
  let untraceableCount = 0;

  for (const conclusion of conclusions) {
    if (!conclusion.decisionTrace) {
      untraceableCount += 1;
      continue;
    }
    tracedCount += 1;
    const normalized = normalizeSixGates(conclusion);
    let alive = true;
    for (const { stage, record } of normalized) {
      const status: DecisionGateStatus = record?.status ?? "SKIP";
      countsByStage[stage][status] += 1;
      if (alive) {
        reachedByStage[stage] += 1;
        if (status !== "BLOCK") {
          survivedByStage[stage] += 1;
        } else {
          alive = false;
        }
      }
    }
  }

  const stages: DecisionGateFunnelStageStat[] = STAGE_ORDER.map((stage) => {
    const reachedCount = reachedByStage[stage];
    const survivalCount = survivedByStage[stage];
    const survivalRatePct = tracedCount > 0 ? (survivalCount / tracedCount) * 100 : 0;
    const stagePassRatePct = reachedCount > 0 ? (survivalCount / reachedCount) * 100 : 0;
    return {
      stage,
      counts: countsByStage[stage],
      reachedCount,
      survivalCount,
      survivalRatePct,
      stagePassRatePct,
    };
  });

  return {
    totalCount: conclusions.length,
    tracedCount,
    untraceableCount,
    stages,
  };
}

function parseFiniteDecimal(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

/**
 * Compares the active `SubAccountConfig` against Talaria's default risk
 * guardrails AND checks for mismatches between active `minNetRR` and recorded
 * `decisionTrace.consideredSetup.minRequiredRR` values. Returns typed conflict
 * descriptors meant to be rendered strictly via `i18n.ts`.
 */
export function detectRuleConfigConflicts(
  subAccount: SubAccountConfig | null | undefined,
  conclusions: readonly AnalysisConclusion[],
): readonly RuleConfigConflict[] {
  if (!subAccount) return [];
  const conflicts: RuleConfigConflict[] = [];
  const defaults = TALARIA_DEFAULT_RISK_GUARDRAILS;

  const maxCompLev = parseFiniteDecimal(subAccount.maxCompositeLeverage);
  if (maxCompLev !== null && maxCompLev > defaults.maxCompositeLeverage) {
    conflicts.push({
      id: "MAX_COMPOSITE_LEVERAGE_EXCEEDED",
      code: "MAX_COMPOSITE_LEVERAGE_EXCEEDED",
      stage: "SIZING",
      severity: "danger",
      actualValue: subAccount.maxCompositeLeverage,
      expectedValue: String(defaults.maxCompositeLeverage),
    });
  }

  const defaultRUnit = parseFiniteDecimal(subAccount.defaultRUnitPct);
  if (defaultRUnit !== null && defaultRUnit > defaults.defaultRUnitPct) {
    conflicts.push({
      id: "DEFAULT_R_UNIT_EXCEEDED",
      code: "DEFAULT_R_UNIT_EXCEEDED",
      stage: "SIZING",
      severity: "warn",
      actualValue: subAccount.defaultRUnitPct,
      expectedValue: String(defaults.defaultRUnitPct),
    });
  }

  const maxSingleR = parseFiniteDecimal(subAccount.maxSingleRPct);
  if (maxSingleR !== null && maxSingleR > defaults.maxSingleRPct) {
    conflicts.push({
      id: "MAX_SINGLE_R_EXCEEDED",
      code: "MAX_SINGLE_R_EXCEEDED",
      stage: "SIZING",
      severity: "danger",
      actualValue: subAccount.maxSingleRPct,
      expectedValue: String(defaults.maxSingleRPct),
    });
  }

  const minNetRR = parseFiniteDecimal(subAccount.minNetRR);
  if (minNetRR !== null && minNetRR < defaults.minNetRR) {
    conflicts.push({
      id: "MIN_NET_RR_BELOW_BASELINE",
      code: "MIN_NET_RR_BELOW_BASELINE",
      stage: "SIZING",
      severity: "warn",
      actualValue: subAccount.minNetRR,
      expectedValue: String(defaults.minNetRR),
    });
  }

  const dailyLoss = parseFiniteDecimal(subAccount.dailyLossLimitPct);
  if (dailyLoss !== null && dailyLoss > defaults.dailyLossLimitPct) {
    conflicts.push({
      id: "DAILY_LOSS_LIMIT_EXCEEDED",
      code: "DAILY_LOSS_LIMIT_EXCEEDED",
      stage: "SYSTEM_HEALTH",
      severity: "danger",
      actualValue: subAccount.dailyLossLimitPct,
      expectedValue: String(defaults.dailyLossLimitPct),
    });
  }

  const peakDdHard = parseFiniteDecimal(subAccount.peakDrawdownHardPct);
  if (peakDdHard !== null && peakDdHard > defaults.peakDrawdownHardPct) {
    conflicts.push({
      id: "PEAK_DRAWDOWN_HARD_EXCEEDED",
      code: "PEAK_DRAWDOWN_HARD_EXCEEDED",
      stage: "SYSTEM_HEALTH",
      severity: "danger",
      actualValue: subAccount.peakDrawdownHardPct,
      expectedValue: String(defaults.peakDrawdownHardPct),
    });
  }

  const liqBuffer = parseFiniteDecimal(subAccount.liqSafetyBufferPct);
  if (liqBuffer !== null && liqBuffer < defaults.liqSafetyBufferPct) {
    conflicts.push({
      id: "LIQ_SAFETY_BUFFER_BELOW_BASELINE",
      code: "LIQ_SAFETY_BUFFER_BELOW_BASELINE",
      stage: "SIZING",
      severity: "warn",
      actualValue: subAccount.liqSafetyBufferPct,
      expectedValue: String(defaults.liqSafetyBufferPct),
    });
  }

  if (minNetRR !== null) {
    const mismatchGroups = new Map<string, { raw: string; ids: string[] }>();
    for (const conclusion of conclusions) {
      const recordedRaw = conclusion.decisionTrace?.consideredSetup?.minRequiredRR;
      const recordedNum = parseFiniteDecimal(recordedRaw);
      if (recordedRaw === undefined || recordedNum === null) continue;
      if (Math.abs(recordedNum - minNetRR) > 1e-9) {
        const key = String(recordedNum);
        const existing = mismatchGroups.get(key);
        if (existing) {
          existing.ids.push(conclusion.conclusionId);
        } else {
          mismatchGroups.set(key, { raw: recordedRaw, ids: [conclusion.conclusionId] });
        }
      }
    }
    for (const [key, group] of mismatchGroups) {
      conflicts.push({
        id: `RECORDED_MIN_RR_MISMATCH:${key}`,
        code: "RECORDED_MIN_RR_MISMATCH",
        stage: "SIZING",
        severity: "warn",
        actualValue: subAccount.minNetRR,
        expectedValue: group.raw,
        count: group.ids.length,
        conclusionIds: group.ids,
      });
    }
  }

  return conflicts;
}

function makeInsufficientHorizon(
  horizonHours: CounterfactualHorizonHours,
  firstEligibleOpenTs: number,
  direction: "long" | "short",
): CounterfactualHorizonResult {
  return {
    horizonHours,
    horizonEndTs: firstEligibleOpenTs + horizonHours * 3_600_000,
    insufficientSample: true,
    direction,
    entryPrice: null,
    exitPrice: null,
    firstBarTs: null,
    lastBarTs: null,
    barCount: 0,
    returnPct: null,
    maxFavorablePct: null,
    maxDrawdownPct: null,
  };
}

/**
 * Computes zero-lookahead `+4h` and `+24h` counterfactual return, MFE, and MAE
 * strictly starting from the first full bar opening at or after `anchorTs`
 * (`firstEligibleOpenTs = Math.ceil(anchorTs / barMs) * barMs`). Any bar that
 * opened before `anchorTs` is excluded to eliminate intrabar lookahead bias.
 */
export function computeZeroLookaheadCounterfactual(
  anchorTs: number,
  bars: readonly CounterfactualBarInput[],
  barMs: number,
  direction?: "long" | "short",
): ZeroLookaheadCounterfactualResult {
  const dir: "long" | "short" = direction === "short" ? "short" : "long";
  if (!Number.isFinite(anchorTs) || !Number.isFinite(barMs) || barMs <= 0) {
    return {
      anchorTs,
      barMs,
      firstEligibleOpenTs: anchorTs,
      direction: dir,
      entryPrice: null,
      firstBarTs: null,
      horizons: {
        4: makeInsufficientHorizon(4, anchorTs, dir),
        24: makeInsufficientHorizon(24, anchorTs, dir),
      },
    };
  }

  const firstEligibleOpenTs = Math.ceil(anchorTs / barMs) * barMs;

  // Deduplicate by `tsEvent` (keeping latest entry) and sort ascending.
  const dedupedByTs = new Map<number, CounterfactualBarInput>();
  for (const bar of bars) {
    if (Number.isFinite(bar.tsEvent)) {
      dedupedByTs.set(bar.tsEvent, bar);
    }
  }
  const eligibleBars = Array.from(dedupedByTs.values())
    .filter((bar) => bar.tsEvent >= firstEligibleOpenTs)
    .sort((a, b) => a.tsEvent - b.tsEvent);

  const firstBar = eligibleBars[0];
  if (!firstBar || firstBar.tsEvent > firstEligibleOpenTs + barMs) {
    return {
      anchorTs,
      barMs,
      firstEligibleOpenTs,
      direction: dir,
      entryPrice: null,
      firstBarTs: null,
      horizons: {
        4: makeInsufficientHorizon(4, firstEligibleOpenTs, dir),
        24: makeInsufficientHorizon(24, firstEligibleOpenTs, dir),
      },
    };
  }

  const entryPrice = Number(firstBar.open);
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
    return {
      anchorTs,
      barMs,
      firstEligibleOpenTs,
      direction: dir,
      entryPrice: null,
      firstBarTs: null,
      horizons: {
        4: makeInsufficientHorizon(4, firstEligibleOpenTs, dir),
        24: makeInsufficientHorizon(24, firstEligibleOpenTs, dir),
      },
    };
  }

  const computeHorizon = (
    horizonHours: CounterfactualHorizonHours,
  ): CounterfactualHorizonResult => {
    const horizonEndTs = firstEligibleOpenTs + horizonHours * 3_600_000;
    const windowBars = eligibleBars.filter(
      (bar) => bar.tsEvent >= firstEligibleOpenTs && bar.tsEvent + barMs <= horizonEndTs,
    );
    const lastBar = windowBars[windowBars.length - 1];
    if (!lastBar || lastBar.tsEvent + barMs < horizonEndTs) {
      return makeInsufficientHorizon(horizonHours, firstEligibleOpenTs, dir);
    }

    let maxHigh = -Infinity;
    let minLow = Infinity;
    for (const bar of windowBars) {
      const h = Number(bar.high);
      const l = Number(bar.low);
      if (!Number.isFinite(h) || !Number.isFinite(l)) {
        return makeInsufficientHorizon(horizonHours, firstEligibleOpenTs, dir);
      }
      if (h > maxHigh) maxHigh = h;
      if (l < minLow) minLow = l;
    }

    const lastClose = Number(lastBar.close);
    if (!Number.isFinite(lastClose)) {
      return makeInsufficientHorizon(horizonHours, firstEligibleOpenTs, dir);
    }

    const returnPct =
      dir === "short"
        ? ((entryPrice - lastClose) / entryPrice) * 100
        : ((lastClose - entryPrice) / entryPrice) * 100;
    const maxFavorablePct =
      dir === "short"
        ? Math.max(0, ((entryPrice - minLow) / entryPrice) * 100)
        : Math.max(0, ((maxHigh - entryPrice) / entryPrice) * 100);
    const maxDrawdownPct =
      dir === "short"
        ? Math.min(0, ((entryPrice - maxHigh) / entryPrice) * 100)
        : Math.min(0, ((minLow - entryPrice) / entryPrice) * 100);

    return {
      horizonHours,
      horizonEndTs,
      insufficientSample: false,
      direction: dir,
      entryPrice,
      exitPrice: lastClose,
      firstBarTs: firstBar.tsEvent,
      lastBarTs: lastBar.tsEvent,
      barCount: windowBars.length,
      returnPct,
      maxFavorablePct,
      maxDrawdownPct,
    };
  };

  return {
    anchorTs,
    barMs,
    firstEligibleOpenTs,
    direction: dir,
    entryPrice,
    firstBarTs: firstBar.tsEvent,
    horizons: {
      4: computeHorizon(4),
      24: computeHorizon(24),
    },
  };
}
