import { describe, expect, it } from "vitest";
import {
  AnalysisConclusionSchema,
  DECISION_GATE_STAGES,
  DECISION_GATE_STATUSES,
  DECISION_TRACE_ACTION_TAGS,
  DECISION_TRACE_DETAIL_MAX_LEN,
  DECISION_TRACE_MAX_GATES,
  DECISION_TRACE_REJECTION_REASON_MAX_LEN,
  DECISION_TRACE_SUMMARY_MAX_LEN,
  DecisionTraceSchema,
  RecordAnalysisConclusionInputSchema,
  assertDecimalStr,
} from "../src/index.js";

function makeValidTrace() {
  return {
    actionTag: "HOLD" as const,
    gates: [
      { stage: "TRIGGER" as const, status: "PASS" as const, summary: "4H bar closed" },
      {
        stage: "SYSTEM_HEALTH" as const,
        status: "PASS" as const,
        summary: "Feeds healthy",
        detail: "No active anomalies",
      },
      { stage: "REGIME" as const, status: "WARN" as const, summary: "Range compression" },
      { stage: "STRUCTURE" as const, status: "PASS" as const, summary: "Support retest held" },
      { stage: "SIZING" as const, status: "BLOCK" as const, summary: "R:R below minimum" },
      { stage: "OUTPUT" as const, status: "SKIP" as const, summary: "No order submitted" },
    ],
    consideredSetup: {
      direction: "long" as const,
      entryPrice: assertDecimalStr("50000.5"),
      stopLossPrice: assertDecimalStr("49500"),
      targetPrice: assertDecimalStr("50750"),
      rewardToRisk: assertDecimalStr("1.49"),
      minRequiredRR: assertDecimalStr("2.0"),
      rejectionReason: "R:R 1.49 < 2.0",
    },
    opsSummary: {
      readCalls: 4,
      snapshotFrozen: true,
      overlaysUpserted: 1,
      overlaysDeactivated: 0,
      alertsUpserted: 0,
      alertsControlled: 0,
      previewSizingCalled: 1,
      ordersSubmitted: 0,
      toolErrors: 0,
    },
  };
}

describe("DecisionTraceSchema", () => {
  it("accepts a full valid trace and all declared enum values", () => {
    const valid = makeValidTrace();
    expect(DecisionTraceSchema.parse(valid)).toEqual(valid);

    for (const actionTag of DECISION_TRACE_ACTION_TAGS) {
      const parsed = DecisionTraceSchema.parse({ actionTag, gates: [] });
      expect(parsed.actionTag).toBe(actionTag);
    }

    for (const status of DECISION_GATE_STATUSES) {
      const gates = DECISION_GATE_STAGES.map((stage) => ({
        stage,
        status,
        summary: `${stage} ${status}`,
      }));
      const parsed = DecisionTraceSchema.parse({ actionTag: "HOLD", gates });
      expect(parsed.gates).toHaveLength(DECISION_TRACE_MAX_GATES);
    }

    const input = RecordAnalysisConclusionInputSchema.parse({
      scopeKind: "single_instrument",
      verdict: "stand_aside",
      title: "Hold BTC",
      summary: "Waiting for R:R >= 2.0",
      decisionTrace: valid,
    });
    expect(input.decisionTrace).toEqual(valid);

    const legacy = AnalysisConclusionSchema.parse({
      conclusionId: "conc-legacy",
      analysisId: "an-1",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      actorId: "agent-1",
      scopeKind: "single_instrument",
      verdict: "review",
      title: "Legacy conclusion",
      summary: "Recorded before decisionTrace existed",
      createdTs: 1_700_000_000_000,
    });
    expect(legacy.decisionTrace).toBeUndefined();
  });

  it("rejects invalid enums", () => {
    expect(() => DecisionTraceSchema.parse({ actionTag: "MOON", gates: [] })).toThrow();
    expect(() =>
      DecisionTraceSchema.parse({
        actionTag: "HOLD",
        gates: [{ stage: "UNKNOWN", status: "PASS", summary: "bad stage" }],
      }),
    ).toThrow();
    expect(() =>
      DecisionTraceSchema.parse({
        actionTag: "HOLD",
        gates: [{ stage: "TRIGGER", status: "MAYBE", summary: "bad status" }],
      }),
    ).toThrow();
    expect(() =>
      DecisionTraceSchema.parse({
        ...makeValidTrace(),
        consideredSetup: {
          ...makeValidTrace().consideredSetup,
          direction: "sideways",
        },
      }),
    ).toThrow();
  });

  it("rejects more than 6 gates and duplicate stages", () => {
    const sevenGates = [
      ...DECISION_GATE_STAGES.map((stage) => ({ stage, status: "PASS" as const, summary: "ok" })),
      { stage: "TRIGGER" as const, status: "PASS" as const, summary: "extra" },
    ];
    expect(() => DecisionTraceSchema.parse({ actionTag: "HOLD", gates: sevenGates })).toThrow();

    expect(() =>
      DecisionTraceSchema.parse({
        actionTag: "HOLD",
        gates: [
          { stage: "SIZING", status: "PASS", summary: "first" },
          { stage: "SIZING", status: "BLOCK", summary: "duplicate" },
        ],
      }),
    ).toThrow(/Duplicate gate stage/);
  });

  it("rejects non-decimal prices and R:R values in consideredSetup", () => {
    const base = makeValidTrace().consideredSetup;
    for (const bad of ["1e5", "0100", "50000 ", "abc", "", 50000, "NaN", "Infinity"]) {
      expect(() =>
        DecisionTraceSchema.parse({
          actionTag: "HOLD",
          gates: [],
          consideredSetup: { ...base, entryPrice: bad },
        }),
      ).toThrow();
      expect(() =>
        DecisionTraceSchema.parse({
          actionTag: "HOLD",
          gates: [],
          consideredSetup: { ...base, rewardToRisk: bad },
        }),
      ).toThrow();
      expect(() =>
        DecisionTraceSchema.parse({
          actionTag: "HOLD",
          gates: [],
          consideredSetup: { ...base, minRequiredRR: bad },
        }),
      ).toThrow();
    }
  });

  it("rejects negative or non-integer opsSummary counts", () => {
    for (const bad of [-1, 1.5, Number.NaN, "2"]) {
      expect(() =>
        DecisionTraceSchema.parse({
          actionTag: "HOLD",
          gates: [],
          opsSummary: { readCalls: bad },
        }),
      ).toThrow();
      expect(() =>
        DecisionTraceSchema.parse({
          actionTag: "HOLD",
          gates: [],
          opsSummary: { toolErrors: bad },
        }),
      ).toThrow();
    }
  });

  it("rejects excessive lengths, empty strings, and unexpected CoT fields", () => {
    expect(() =>
      DecisionTraceSchema.parse({
        actionTag: "HOLD",
        gates: [{ stage: "TRIGGER", status: "PASS", summary: "   " }],
      }),
    ).toThrow();
    expect(() =>
      DecisionTraceSchema.parse({
        actionTag: "HOLD",
        gates: [
          {
            stage: "TRIGGER",
            status: "PASS",
            summary: "x".repeat(DECISION_TRACE_SUMMARY_MAX_LEN + 1),
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      DecisionTraceSchema.parse({
        actionTag: "HOLD",
        gates: [
          {
            stage: "TRIGGER",
            status: "PASS",
            summary: "ok",
            detail: "x".repeat(DECISION_TRACE_DETAIL_MAX_LEN + 1),
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      DecisionTraceSchema.parse({
        actionTag: "HOLD",
        gates: [],
        consideredSetup: {
          ...makeValidTrace().consideredSetup,
          rejectionReason: "x".repeat(DECISION_TRACE_REJECTION_REASON_MAX_LEN + 1),
        },
      }),
    ).toThrow();

    expect(() =>
      DecisionTraceSchema.parse({
        actionTag: "HOLD",
        gates: [],
        thinking: "raw chain of thought",
      }),
    ).toThrow();
    expect(() =>
      DecisionTraceSchema.parse({
        actionTag: "HOLD",
        gates: [{ stage: "TRIGGER", status: "PASS", summary: "ok", cot: "secret" }],
      }),
    ).toThrow();
    expect(() =>
      DecisionTraceSchema.parse({
        actionTag: "HOLD",
        gates: [],
        opsSummary: { readCalls: 1, promptDump: "secret" },
      }),
    ).toThrow();
  });
});
