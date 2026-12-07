/**
 * Contract tests for @talaria/types research scan and background job schemas.
 * Provenance: Task 06 (research-panel), spec.md §3.4.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import {
  MAX_RESEARCH_PARAMETER_SETS,
  RESEARCH_SCAN_JOB_STATUSES,
  ResearchScanJobRecordSchema,
  ResearchScanJobRequestSchema,
  ResearchScanJobStatusSchema,
  ResearchScanJobSummarySchema,
  ResearchScanParameterSetSchema,
} from "../src/index.js";

describe("@talaria/types research scan job schemas", () => {
  it("validates ResearchScanJobStatus and ResearchScanParameterSet", () => {
    expect(RESEARCH_SCAN_JOB_STATUSES).toEqual([
      "queued",
      "running",
      "completed",
      "cancelled",
      "failed",
    ]);
    for (const status of RESEARCH_SCAN_JOB_STATUSES) {
      expect(ResearchScanJobStatusSchema.parse(status)).toBe(status);
    }

    const set = ResearchScanParameterSetSchema.parse({
      label: "Fast BOS",
      pluginParams: {
        "structure.bos-choch": { confirmBars: 2, maxEvents: 10 },
      },
    });
    expect(set.label).toBe("Fast BOS");
    expect(() => ResearchScanParameterSetSchema.parse({ label: "   " })).toThrow();
  });

  it("enforces 1 to 5 parameterSets and endTs >= startTs on ResearchScanJobRequestSchema", () => {
    const valid = ResearchScanJobRequestSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_086_400_000,
      pluginIds: ["structure.swing-key-level"],
      parameterSets: [
        { label: "Set A", pluginParams: { "structure.swing-key-level": { pivotLookback: 3 } } },
        { label: "Set B", pluginParams: { "structure.swing-key-level": { pivotLookback: 5 } } },
      ],
      horizonBars: 10,
      warmupBars: 50,
      touchTolerancePct: "0.001",
    });
    expect(valid.parameterSets).toHaveLength(2);

    expect(() =>
      ResearchScanJobRequestSchema.parse({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "15m",
        startTs: 1_700_086_400_000,
        endTs: 1_700_000_000_000,
      }),
    ).toThrow();

    const tooManySets = Array.from({ length: MAX_RESEARCH_PARAMETER_SETS + 1 }, (_, i) => ({
      label: `Set ${i + 1}`,
    }));
    expect(() =>
      ResearchScanJobRequestSchema.parse({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "15m",
        startTs: 1_700_000_000_000,
        endTs: 1_700_086_400_000,
        parameterSets: tooManySets,
      }),
    ).toThrow();
  });

  it("validates ResearchScanJobSummarySchema and ResearchScanJobRecordSchema", () => {
    const summaryPayload = {
      jobId: "scan-job-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h" as const,
      startTs: 1_700_000_000_000,
      endTs: 1_700_086_400_000,
      pluginIds: ["structure.fvg"],
      horizonBars: 10,
      status: "completed" as const,
      progress: {
        completedSets: 1,
        totalSets: 1,
        currentSetIndex: 0,
        currentSetLabel: null,
        barsProcessed: 24,
        totalBars: 24,
        percent: 100,
      },
      createdTs: 1_700_090_000_000,
      startedTs: 1_700_090_000_010,
      completedTs: 1_700_090_000_250,
      totalHits: 1,
      warningCount: 0,
    };
    expect(ResearchScanJobSummarySchema.parse(summaryPayload).jobId).toBe("scan-job-1");

    const record = ResearchScanJobRecordSchema.parse({
      ...summaryPayload,
      request: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        startTs: 1_700_000_000_000,
        endTs: 1_700_086_400_000,
        pluginIds: ["structure.fvg"],
        horizonBars: 10,
      },
      sets: [
        {
          label: "Default",
          pluginParams: {},
          report: {
            instrumentId: "BINANCE:BTC-USDT-PERP",
            timeframe: "1h",
            startTs: 1_700_000_000_000,
            endTs: 1_700_086_400_000,
            barsScanned: 24,
            horizonBars: 10,
            warmupBars: 100,
            touchTolerancePct: "0.001",
            summary: {
              totalEvents: 1,
              evaluatedCount: 1,
              touches: 1,
              bounces: 1,
              breaks: 0,
              touchRate: "1",
              bounceRate: "1",
              breakRate: "0",
              meanMfePct: "1.5",
              medianMfePct: "1.5",
              meanMaePct: "0.2",
              medianMaePct: "0.2",
            },
            byPlugin: {
              "structure.fvg": {
                pluginId: "structure.fvg",
                pluginKind: "structure",
                barsEvaluated: 24,
                summary: {
                  totalEvents: 1,
                  evaluatedCount: 1,
                  touches: 1,
                  bounces: 1,
                  breaks: 0,
                  touchRate: "1",
                  bounceRate: "1",
                  breakRate: "0",
                  meanMfePct: "1.5",
                  medianMfePct: "1.5",
                  meanMaePct: "0.2",
                  medianMaePct: "0.2",
                },
              },
            },
            hits: [
              {
                hitId: "hit-1",
                pluginId: "structure.fvg",
                pluginKind: "structure",
                hitKind: "structure",
                key: "fvg:1",
                title: "Bullish FVG",
                direction: "bullish",
                structureKind: "zone",
                activationTs: 1_700_003_600_000,
                activationAvailableTs: 1_700_007_200_000,
                referencePrice: "50000",
                touched: true,
                bounced: true,
                broken: false,
                touchTs: 1_700_007_200_000,
                resolutionTs: 1_700_010_800_000,
                evaluatedForwardBars: 5,
                mfePct: "1.5",
                maePct: "0.2",
              },
            ],
            warnings: [],
            truncated: false,
          },
        },
      ],
    });
    expect(record.sets).toHaveLength(1);
    expect(record.sets[0]?.report.hits[0]?.mfePct).toBe("1.5");
  });
});
