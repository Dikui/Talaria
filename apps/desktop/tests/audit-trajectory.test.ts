import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type AnalysisConclusion,
  type SubAccountConfig,
} from "@talaria/types";
import {
  STAGE_ORDER,
  computeDecisionGateFunnel,
  computeZeroLookaheadCounterfactual,
  detectRuleConfigConflicts,
  getConclusionBlockedStages,
  matchesBlockedGateFilter,
  type CounterfactualBarInput,
} from "../src/chart/audit-trajectory.js";

function makeSubAccount(overrides: Partial<SubAccountConfig> = {}): SubAccountConfig {
  return {
    subAccountId: "paper-default",
    displayName: "Paper Default",
    mode: "paper",
    venue: "binance",
    marginMode: "isolated",
    positionMode: "one_way",
    initialBalance: assertDecimalStr("10000"),
    quoteAsset: "USDT",
    maxLeverage: 75,
    maxCompositeLeverage: assertDecimalStr("3"),
    defaultRUnitPct: assertDecimalStr("1"),
    maxSingleRPct: assertDecimalStr("2"),
    maxOpenRiskR: assertDecimalStr("6"),
    maxClusterRiskR: assertDecimalStr("3"),
    minNetRR: assertDecimalStr("1.5"),
    liqSafetyBufferPct: assertDecimalStr("1"),
    dailyLossLimitPct: assertDecimalStr("5"),
    peakDrawdownSoftPct: assertDecimalStr("10"),
    peakDrawdownHardPct: assertDecimalStr("15"),
    maxConsecutiveLosses: 5,
    highVolPercentileThreshold: assertDecimalStr("85"),
    highVolRiskScale: assertDecimalStr("0.5"),
    minProfitRForBreakeven: assertDecimalStr("0.8"),
    agentAutonomyMode: "DRAFT_ONLY",
    active: true,
    createdTs: 0,
    updatedTs: 0,
    ...overrides,
  };
}

function makeConclusion(
  id: string,
  overrides: Partial<AnalysisConclusion> = {},
): AnalysisConclusion {
  return {
    conclusionId: id,
    analysisId: `a-${id}`,
    source: "AI",
    principal: "EXTERNAL_AGENT",
    actorId: "bot-1",
    scopeKind: "single_instrument",
    verdict: "stand_aside",
    analysisMode: "LIVE",
    instrumentIds: ["BINANCE:BTC-USDT-PERP"],
    timeframes: ["1h"],
    title: `Conclusion ${id}`,
    summary: `Summary ${id}`,
    keyFindings: [],
    evidenceRefs: [],
    snapshotIds: [],
    createdTs: 1_700_000_000_000,
    ...overrides,
  };
}

describe("audit-trajectory pure helpers", () => {
  it("exposes canonical 6-stage order and filters blocked stages accurately", () => {
    expect(STAGE_ORDER).toEqual([
      "TRIGGER",
      "SYSTEM_HEALTH",
      "REGIME",
      "STRUCTURE",
      "SIZING",
      "OUTPUT",
    ]);

    const legacy = makeConclusion("legacy");
    expect(getConclusionBlockedStages(legacy)).toEqual([]);
    expect(matchesBlockedGateFilter(legacy, "ALL")).toBe(true);
    expect(matchesBlockedGateFilter(legacy, "SIZING")).toBe(false);

    const blocked = makeConclusion("blocked", {
      decisionTrace: {
        actionTag: "HOLD",
        gates: [
          { stage: "TRIGGER", status: "PASS", summary: "Closed bar" },
          { stage: "SYSTEM_HEALTH", status: "BLOCK", summary: "Latched" },
          { stage: "SIZING", status: "BLOCK", summary: "Low R:R" },
        ],
      },
    });
    expect(getConclusionBlockedStages(blocked)).toEqual(["SYSTEM_HEALTH", "SIZING"]);
    expect(matchesBlockedGateFilter(blocked, "SYSTEM_HEALTH")).toBe(true);
    expect(matchesBlockedGateFilter(blocked, "SIZING")).toBe(true);
    expect(matchesBlockedGateFilter(blocked, "REGIME")).toBe(false);
  });

  it("computes decision gate funnel counts, cumulative survival, and legacy untraceable count", () => {
    const items: AnalysisConclusion[] = [
      makeConclusion("c-pass", {
        decisionTrace: {
          actionTag: "ENTER_LONG",
          gates: [
            { stage: "TRIGGER", status: "PASS", summary: "ok" },
            { stage: "SYSTEM_HEALTH", status: "PASS", summary: "ok" },
            { stage: "REGIME", status: "WARN", summary: "elevated vol" },
            { stage: "STRUCTURE", status: "PASS", summary: "ok" },
            { stage: "SIZING", status: "PASS", summary: "ok" },
            { stage: "OUTPUT", status: "PASS", summary: "ok" },
          ],
        },
      }),
      makeConclusion("c-block-health", {
        decisionTrace: {
          actionTag: "SKIPPED",
          gates: [
            { stage: "TRIGGER", status: "PASS", summary: "ok" },
            { stage: "SYSTEM_HEALTH", status: "BLOCK", summary: "latched" },
            { stage: "REGIME", status: "SKIP", summary: "skipped" },
          ],
        },
      }),
      makeConclusion("c-block-sizing", {
        decisionTrace: {
          actionTag: "HOLD",
          gates: [
            { stage: "TRIGGER", status: "PASS", summary: "ok" },
            { stage: "SYSTEM_HEALTH", status: "PASS", summary: "ok" },
            { stage: "REGIME", status: "PASS", summary: "ok" },
            { stage: "STRUCTURE", status: "PASS", summary: "ok" },
            { stage: "SIZING", status: "BLOCK", summary: "rr < 1.5" },
            { stage: "OUTPUT", status: "PASS", summary: "saved" },
          ],
        },
      }),
      makeConclusion("c-legacy"),
    ];

    const funnel = computeDecisionGateFunnel(items);
    expect(funnel.totalCount).toBe(4);
    expect(funnel.tracedCount).toBe(3);
    expect(funnel.untraceableCount).toBe(1);

    const byStage = Object.fromEntries(funnel.stages.map((s) => [s.stage, s]));
    expect(byStage.TRIGGER!.survivalCount).toBe(3);
    expect(byStage.TRIGGER!.counts).toEqual({ PASS: 3, WARN: 0, BLOCK: 0, SKIP: 0 });
    expect(byStage.SYSTEM_HEALTH!.survivalCount).toBe(2);
    expect(byStage.SYSTEM_HEALTH!.counts).toEqual({ PASS: 2, WARN: 0, BLOCK: 1, SKIP: 0 });
    expect(byStage.REGIME!.counts.WARN).toBe(1);
    expect(byStage.REGIME!.counts.SKIP).toBe(1);
    expect(byStage.REGIME!.survivalCount).toBe(2);
    expect(byStage.SIZING!.survivalCount).toBe(1);
    expect(byStage.OUTPUT!.survivalCount).toBe(1);
    expect(byStage.OUTPUT!.counts.PASS).toBe(2);
  });

  it("detects Sub-Account guardrail conflicts and recorded minRequiredRR mismatches", () => {
    const clean = detectRuleConfigConflicts(makeSubAccount(), [
      makeConclusion("ok", {
        decisionTrace: {
          actionTag: "HOLD",
          gates: [],
          consideredSetup: {
            direction: "long",
            entryPrice: assertDecimalStr("100"),
            stopLossPrice: assertDecimalStr("95"),
            targetPrice: assertDecimalStr("108"),
            rewardToRisk: assertDecimalStr("1.6"),
            minRequiredRR: assertDecimalStr("1.5"),
          },
        },
      }),
    ]);
    expect(clean).toEqual([]);

    const risky = makeSubAccount({
      maxCompositeLeverage: assertDecimalStr("5"),
      defaultRUnitPct: assertDecimalStr("2"),
      maxSingleRPct: assertDecimalStr("3"),
      minNetRR: assertDecimalStr("1.2"),
      dailyLossLimitPct: assertDecimalStr("8"),
      peakDrawdownHardPct: assertDecimalStr("20"),
      liqSafetyBufferPct: assertDecimalStr("0.5"),
    });
    const mismatched = [
      makeConclusion("m-1", {
        decisionTrace: {
          actionTag: "HOLD",
          gates: [],
          consideredSetup: {
            direction: "long",
            entryPrice: assertDecimalStr("100"),
            stopLossPrice: assertDecimalStr("95"),
            targetPrice: assertDecimalStr("108"),
            rewardToRisk: assertDecimalStr("1.6"),
            minRequiredRR: assertDecimalStr("2.0"),
          },
        },
      }),
      makeConclusion("m-2", {
        decisionTrace: {
          actionTag: "HOLD",
          gates: [],
          consideredSetup: {
            direction: "short",
            entryPrice: assertDecimalStr("100"),
            stopLossPrice: assertDecimalStr("105"),
            targetPrice: assertDecimalStr("92"),
            rewardToRisk: assertDecimalStr("1.6"),
            minRequiredRR: assertDecimalStr("2"),
          },
        },
      }),
    ];

    const conflicts = detectRuleConfigConflicts(risky, mismatched);
    const codes = conflicts.map((c) => c.code);
    expect(codes).toContain("MAX_COMPOSITE_LEVERAGE_EXCEEDED");
    expect(codes).toContain("DEFAULT_R_UNIT_EXCEEDED");
    expect(codes).toContain("MAX_SINGLE_R_EXCEEDED");
    expect(codes).toContain("MIN_NET_RR_BELOW_BASELINE");
    expect(codes).toContain("DAILY_LOSS_LIMIT_EXCEEDED");
    expect(codes).toContain("PEAK_DRAWDOWN_HARD_EXCEEDED");
    expect(codes).toContain("LIQ_SAFETY_BUFFER_BELOW_BASELINE");
    const rrMismatch = conflicts.find((c) => c.code === "RECORDED_MIN_RR_MISMATCH");
    expect(rrMismatch?.count).toBe(2);
    expect(rrMismatch?.conclusionIds).toEqual(["m-1", "m-2"]);
  });

  it("enforces zero-lookahead mid-bar exclusion, directional MFE/MAE, and insufficient-sample guards", () => {
    const hourMs = 3_600_000;
    const aligned = Math.floor(1_700_000_000_000 / hourMs) * hourMs;
    const anchorMidBar = aligned + 15 * 60_000; // 15m into the bar opening at `aligned`

    // Construct a trap bar at `aligned` with wild wick that MUST be excluded
    const bars: CounterfactualBarInput[] = [
      { tsEvent: aligned, open: "90", high: "999", low: "1", close: "95" },
      // First eligible bar is at `aligned + 1h` (entry = 100)
      { tsEvent: aligned + 1 * hourMs, open: "100", high: "105", low: "98", close: "102" },
      { tsEvent: aligned + 2 * hourMs, open: "102", high: "110", low: "99", close: "108" },
      { tsEvent: aligned + 3 * hourMs, open: "108", high: "109", low: "95", close: "96" },
      { tsEvent: aligned + 4 * hourMs, open: "96", high: "104", low: "94", close: "104" },
      // Bar at +5h (after +4h horizon close) — excluded from +4h, insufficient for +24h
      { tsEvent: aligned + 5 * hourMs, open: "104", high: "120", low: "80", close: "120" },
    ];

    const longResult = computeZeroLookaheadCounterfactual(anchorMidBar, bars, hourMs, "long");
    expect(longResult.firstEligibleOpenTs).toBe(aligned + hourMs);
    expect(longResult.entryPrice).toBe(100);
    expect(longResult.horizons[4].insufficientSample).toBe(false);
    expect(longResult.horizons[4].barCount).toBe(4);
    expect(longResult.horizons[4].returnPct).toBeCloseTo(4, 6);
    expect(longResult.horizons[4].maxFavorablePct).toBeCloseTo(10, 6);
    expect(longResult.horizons[4].maxDrawdownPct).toBeCloseTo(-6, 6);
    expect(longResult.horizons[24].insufficientSample).toBe(true);

    const shortResult = computeZeroLookaheadCounterfactual(anchorMidBar, bars, hourMs, "short");
    expect(shortResult.horizons[4].returnPct).toBeCloseTo(-4, 6);
    expect(shortResult.horizons[4].maxFavorablePct).toBeCloseTo(6, 6);
    expect(shortResult.horizons[4].maxDrawdownPct).toBeCloseTo(-10, 6);

    // Gap > 1 bar after firstEligibleOpenTs triggers insufficient sample for both horizons
    const gappedBars: CounterfactualBarInput[] = [
      { tsEvent: aligned + 3 * hourMs, open: "100", high: "105", low: "95", close: "101" },
    ];
    const gapped = computeZeroLookaheadCounterfactual(anchorMidBar, gappedBars, hourMs, "long");
    expect(gapped.horizons[4].insufficientSample).toBe(true);
    expect(gapped.horizons[24].insufficientSample).toBe(true);

    // Full 24h coverage computes both horizons cleanly
    const full24Bars: CounterfactualBarInput[] = Array.from({ length: 24 }, (_, idx) => ({
      tsEvent: aligned + (idx + 1) * hourMs,
      open: idx === 0 ? "100" : "101",
      high: idx === 10 ? "125" : "103",
      low: idx === 15 ? "90" : "98",
      close: idx === 23 ? "112" : "101",
    }));
    const full24 = computeZeroLookaheadCounterfactual(anchorMidBar, full24Bars, hourMs, "long");
    expect(full24.horizons[24].insufficientSample).toBe(false);
    expect(full24.horizons[24].barCount).toBe(24);
    expect(full24.horizons[24].returnPct).toBeCloseTo(12, 6);
    expect(full24.horizons[24].maxFavorablePct).toBeCloseTo(25, 6);
    expect(full24.horizons[24].maxDrawdownPct).toBeCloseTo(-10, 6);
  });
});
