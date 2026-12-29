/**
 * Contract tests for @talaria/types research scan and background job schemas.
 * Provenance: Task 06 (research-panel), spec.md §3.4.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import {
  AgentReplayAnonymizeConfigSchema,
  AgentReplayMonteCarloSummarySchema,
  AgentReplayRequestSchema,
  AgentReplaySessionSummarySchema,
  BACKTEST_AVAILABILITY_MODES,
  BacktestAvailabilityModeSchema,
  BacktestReportSchema,
  BacktestRequestSchema,
  DEFAULT_BACKTEST_AVAILABILITY_MODE,
  MAX_RESEARCH_PARAMETER_SETS,
  RESEARCH_SCAN_JOB_STATUSES,
  ResearchScanJobRecordSchema,
  ResearchScanJobRequestSchema,
  ResearchScanJobStatusSchema,
  ResearchScanJobSummarySchema,
  ResearchScanParameterSetSchema,
  resolveBacktestAvailabilityMode,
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

  it("validates BacktestAvailabilityMode, optional availabilityMode/disclosure fields, and rejects zero anonymize timeOffsetMs", () => {
    expect(BACKTEST_AVAILABILITY_MODES).toEqual(["event_clock", "strict_pit"]);
    expect(BacktestAvailabilityModeSchema.parse("event_clock")).toBe("event_clock");
    expect(BacktestAvailabilityModeSchema.parse("strict_pit")).toBe("strict_pit");
    expect(BacktestAvailabilityModeSchema.safeParse("legacy").success).toBe(false);
    expect(DEFAULT_BACKTEST_AVAILABILITY_MODE).toBe("event_clock");
    expect(resolveBacktestAvailabilityMode({})).toBe("event_clock");
    expect(resolveBacktestAvailabilityMode({ availabilityMode: "strict_pit" })).toBe("strict_pit");

    const baseBtReq = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m" as const,
      startTs: 1_700_000_000_000,
      endTs: 1_700_086_400_000,
      strategy: {},
    };
    const parsedBtDefault = BacktestRequestSchema.parse(baseBtReq);
    expect(resolveBacktestAvailabilityMode(parsedBtDefault)).toBe("event_clock");
    expect(
      BacktestRequestSchema.parse({ ...baseBtReq, availabilityMode: "strict_pit" })
        .availabilityMode,
    ).toBe("strict_pit");

    const baseReplayReq = {
      ...baseBtReq,
      driverMode: "external_mcp" as const,
    };
    expect(resolveBacktestAvailabilityMode(AgentReplayRequestSchema.parse(baseReplayReq))).toBe(
      "event_clock",
    );
    expect(
      AgentReplayRequestSchema.parse({
        ...baseReplayReq,
        availabilityMode: "strict_pit",
        anonymize: { enabled: true, timeOffsetMs: 86_400_000 },
      }).availabilityMode,
    ).toBe("strict_pit");

    // enabled: true with timeOffsetMs === 0 must fail on both direct schema and AgentReplayRequestSchema
    expect(
      AgentReplayAnonymizeConfigSchema.safeParse({ enabled: true, timeOffsetMs: 0 }).success,
    ).toBe(false);
    expect(
      AgentReplayRequestSchema.safeParse({
        ...baseReplayReq,
        anonymize: { enabled: true, timeOffsetMs: 0 },
      }).success,
    ).toBe(false);
    expect(
      AgentReplayAnonymizeConfigSchema.safeParse({ enabled: false, timeOffsetMs: 0 }).success,
    ).toBe(true);
    expect(
      AgentReplayAnonymizeConfigSchema.safeParse({ enabled: true }).success,
    ).toBe(true);

    const parsedReport = BacktestReportSchema.parse({
      runId: "run-1",
      deterministicDigest: "digest-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_086_400_000,
      initialCapital: "10000",
      finalEquity: "10000",
      waterfall: {
        grossTheoreticalPnl: "0",
        latencyDriftCost: "0",
        slippageCost: "0",
        tradingFees: "0",
        netFunding: "0",
        liquidationPenalty: "0",
        netPnl: "0",
        identityResidual: "0",
      },
      metrics: {
        netPnl: "0",
        netReturnPct: "0",
        cagrPct: "0",
        maxDrawdown: "0",
        maxDrawdownPct: "0",
        maxUnderwaterMs: 0,
        calmarRatio: "0",
        sharpeRatio: "0",
        sortinoRatio: "0",
        profitFactor: "0",
        totalRounds: 0,
        wins: 0,
        losses: 0,
        even: 0,
        winRatePct: "0",
        payoffRatio: "0",
        meanR: "0",
        medianR: "0",
        maxConsecutiveLosses: 0,
        meanMfePct: "0",
        meanMaePct: "0",
        meanHoldingMs: 0,
        costToGrossRatio: "0",
        turnoverNotional: "0",
        buyHoldReturnPct: "0",
        buyHoldPnl: "0",
        outperformancePct: "0",
      },
      trades: [],
      equityCurve: [],
      warnings: [],
      availabilityMode: "event_clock",
      availabilityAssumption: "bar_close + 0ms delay",
    });
    expect(parsedReport.availabilityMode).toBe("event_clock");
    expect(parsedReport.availabilityAssumption).toBe("bar_close + 0ms delay");

    const parsedSummary = AgentReplaySessionSummarySchema.parse({
      sessionId: "sess-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_086_400_000,
      driverMode: "external_mcp",
      status: "completed",
      progress: {
        currentRunIndex: 0,
        totalRuns: 1,
        wakeupsProcessed: 0,
        barsProcessed: 10,
        totalBars: 10,
        percent: 100,
      },
      createdTs: 1_700_090_000_000,
      anonymized: true,
      plannedRuns: 1,
      completedRuns: 1,
      availabilityMode: "strict_pit",
      availabilityAssumption: "sourceTsAvailable ?? tsAvailable",
    });
    expect(parsedSummary.availabilityMode).toBe("strict_pit");

    const parsedMc = AgentReplayMonteCarloSummarySchema.parse({
      completedRuns: 1,
      plannedRuns: 1,
      medianReturnPct: "0",
      meanReturnPct: "0",
      p10ReturnPct: "0",
      p90ReturnPct: "0",
      bestReturnPct: "0",
      worstReturnPct: "0",
      medianMaxDrawdownPct: "0",
      worstMaxDrawdownPct: "0",
      medianSharpe: "0",
      meanTradesPerRun: "0",
      decisionAgreementRatePct: "100",
      availabilityMode: "event_clock",
      availabilityAssumption: "bar_close + 0ms delay",
    });
    expect(parsedMc.availabilityAssumption).toBe("bar_close + 0ms delay");
  });

  it("validates eventClockDelayMs and strictPitMaxFirstArrivalDelayMs on backtest and agent replay requests", () => {
    const bt = BacktestRequestSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_086_400_000,
      eventClockDelayMs: 0,
      strictPitMaxFirstArrivalDelayMs: 30_000,
      strategy: {
        kind: "plugin_signal",
        pluginId: "structure.bos-choch",
        entrySignalName: "bos_bullish",
        direction: "long",
        stopLossPct: "0.01",
        takeProfitRMultiple: "2",
        riskPerTradePct: "1",
      },
    });
    expect(bt.eventClockDelayMs).toBe(0);
    expect(bt.strictPitMaxFirstArrivalDelayMs).toBe(30_000);

    const replay = AgentReplayRequestSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_086_400_000,
      driverMode: "external_mcp",
      eventClockDelayMs: 5_000,
      strictPitMaxFirstArrivalDelayMs: 60_000,
      strategy: {
        kind: "plugin_signal",
        pluginId: "structure.bos-choch",
        entrySignalName: "bos_bullish",
        direction: "long",
        stopLossPct: "0.01",
        takeProfitRMultiple: "2",
        riskPerTradePct: "1",
      },
    });
    expect(replay.eventClockDelayMs).toBe(5_000);
    expect(replay.strictPitMaxFirstArrivalDelayMs).toBe(60_000);

    expect(() =>
      BacktestRequestSchema.parse({
        ...bt,
        strictPitMaxFirstArrivalDelayMs: 0,
      }),
    ).toThrow();
    expect(() =>
      BacktestRequestSchema.parse({
        ...bt,
        eventClockDelayMs: 3_600_001,
      }),
    ).toThrow();
    expect(() =>
      AgentReplayRequestSchema.parse({
        ...replay,
        strictPitMaxFirstArrivalDelayMs: 3_600_001,
      }),
    ).toThrow();
    expect(() =>
      AgentReplayRequestSchema.parse({
        ...replay,
        eventClockDelayMs: -1,
      }),
    ).toThrow();
  });
});
