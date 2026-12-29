import { z } from "zod";
import {
  AnalysisModeSchema,
  ChartOverlayKindSchema,
  ContractTypeSchema,
  DecimalStrSchema,
  PluginInstanceDescriptorSchema,
  PluginSignalDirectionSchema,
  TimeframeSchema,
  absDec,
  assertDecimalStr,
  addDec,
  cmpDec,
  resolveAlertSource,
  resolveAlertStatus,
  overlayStatus,
  thesisAt,
  subDec,
  type AlertRule,
  type AlertTriggerEvent,
  type AnalysisMode,
  type BarRecord,
  type ChartOverlay,
  type ChartOverlayKind,
  type ContractType,
  type CoreIndicatorPoint,
  type DataFoundationPort,
  type DecimalStr,
  type DerivativeKind,
  type DerivativeRecord,
  type HealthReader,
  type Instrument,
  type LocalDatasetSummary,
  type LocalTimeframeCoverage,
  type MarketBriefing,
  type OutputSource,
  type PluginDescriptor,
  type PluginInstanceDescriptor,
  type PluginSeriesRenderMeta,
  type PluginSignalDirection,
  type SnapshotReplayInstance,
  type SnapshotReplayParameterSource,
  type Timeframe,
  type WakeupEvent,
} from "@talaria/types";
import {
  barCloseTs,
  deriveCoverageFromBars,
  latestClosedBarEndTs,
  mergeCoverageIntervals,
  stepBarWindowStart,
  subtractCoverageIntervals,
  timeframeToMs,
  type BarCoverageInterval,
} from "@talaria/data-foundation";
import type {
  ChartStateProjection,
  DeterministicCore,
  EmittedPluginSignal,
} from "@talaria/core";
import type { WakeupHub } from "./wakeup-hub.js";
import type { GatewayCallerContext } from "./permission-gateway.js";

const DEFAULT_QUERY_LIMIT_BARS = 200;
const MAX_QUERY_LIMIT_BARS = 2_000;
const DEFAULT_CONTEXT_LIMIT_BARS = 100;
const MIN_CONTEXT_PLUGIN_WARMUP_BARS = 200;
const DEFAULT_SCREENER_LOOKBACK_BARS = 100;
const DEFAULT_SCREENER_SIGNAL_LOOKBACK_BARS = 5;
const DEFAULT_SCREENER_LIMIT = 20;
const MAX_SCREENER_CANDIDATES = 100;
const LIVE_TAIL_SETTLEMENT_GRACE_MS = 3_000;
const END_BAR_ONLY_SIGNAL_PLUGIN_IDS = new Set<string>([
  "signal.pa-pullback",
  "signal.bos-pullback",
  "signal.structure-touch",
  "structure.bos-choch",
  "structure.auto-fibonacci",
  "structure.auto-trendlines",
]);

export const QueryMarketDataInputSchema = z.object({
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  analysisMode: AnalysisModeSchema.optional(),
  wakeupId: z.string().min(1).optional(),
  cutoffTs: z.number().int().nonnegative().optional(),
  startTs: z.number().int().nonnegative().optional(),
  endTs: z.number().int().nonnegative().optional(),
  beforeTs: z.number().int().nonnegative().optional(),
  limitBars: z.number().int().positive().max(MAX_QUERY_LIMIT_BARS).optional(),
  includeDerivatives: z.boolean().optional(),
});

export type QueryMarketDataInput = z.infer<typeof QueryMarketDataInputSchema>;

export const GetAggregatedContextInputSchema = z.object({
  wakeupId: z.string().min(1).optional(),
  instrumentId: z.string().min(1).optional(),
  timeframe: TimeframeSchema.optional(),
  anchorTs: z.number().int().nonnegative().optional(),
  timestamp: z.number().int().nonnegative().optional(),
  analysisMode: AnalysisModeSchema.optional(),
  cutoffTs: z.number().int().nonnegative().optional(),
  limitBars: z.number().int().positive().max(MAX_QUERY_LIMIT_BARS).optional(),
  beforeBars: z.number().int().positive().max(MAX_QUERY_LIMIT_BARS).optional(),
  afterBars: z.number().int().nonnegative().max(MAX_QUERY_LIMIT_BARS).optional(),
  includePlugins: z.boolean().optional(),
  pluginIds: z.array(z.string().min(1)).optional(),
  pluginInstances: z.array(PluginInstanceDescriptorSchema).optional(),
  includeDerivatives: z.boolean().optional(),
  includeOverlaysAndAlerts: z.boolean().optional(),
});

export type GetAggregatedContextInput = z.infer<typeof GetAggregatedContextInputSchema>;

export const ScreenerDerivativeFilterSchema = z.object({
  minFundingRate: DecimalStrSchema.optional(),
  maxFundingRate: DecimalStrSchema.optional(),
  minAbsFundingRate: DecimalStrSchema.optional(),
  minOpenInterest: DecimalStrSchema.optional(),
  maxOpenInterest: DecimalStrSchema.optional(),
  minPremiumIndex: DecimalStrSchema.optional(),
  maxPremiumIndex: DecimalStrSchema.optional(),
  minTopLongShortRatio: DecimalStrSchema.optional(),
  maxTopLongShortRatio: DecimalStrSchema.optional(),
});

export type ScreenerDerivativeFilter = z.infer<typeof ScreenerDerivativeFilterSchema>;

export const ScreenInstrumentsInputSchema = z.object({
  pool: z.enum(["archived", "pinned", "watchlist", "all"]).optional(),
  watchlistId: z.string().min(1).optional(),
  instrumentIds: z.array(z.string().min(1)).optional(),
  venue: z.string().min(1).optional(),
  contractType: ContractTypeSchema.optional(),
  timeframe: TimeframeSchema.optional(),
  analysisMode: AnalysisModeSchema.optional(),
  cutoffTs: z.number().int().nonnegative().optional(),
  lookbackBars: z.number().int().positive().max(1_000).optional(),
  signalLookbackBars: z.number().int().positive().max(200).optional(),
  pluginIds: z.array(z.string().min(1)).optional(),
  signalNames: z.array(z.string().min(1)).optional(),
  signalDirection: PluginSignalDirectionSchema.optional(),
  structureKinds: z.array(ChartOverlayKindSchema).optional(),
  derivativeFilters: ScreenerDerivativeFilterSchema.optional(),
  requireAllFilters: z.boolean().optional(),
  limit: z.number().int().positive().max(MAX_SCREENER_CANDIDATES).optional(),
});

export type ScreenInstrumentsInput = z.infer<typeof ScreenInstrumentsInputSchema>;

export interface CoverageReport {
  readonly status: "COMPLETE" | "PARTIAL" | "MISSING";
  readonly isArchived: boolean;
  readonly requestedRange: {
    readonly startTs: number;
    readonly endTs: number;
  };
  readonly localCoverage: {
    readonly earliestBarTs: number | null;
    readonly latestBarTs: number | null;
    readonly barCount: number;
    readonly coveredIntervals: readonly BarCoverageInterval[];
    readonly gapWindows: readonly { readonly startTs: number; readonly endTs: number }[];
    readonly venueEarliestBarTs?: number;
  };
  readonly missingRanges: readonly BarCoverageInterval[];
  readonly message: string;
  readonly suggestedDownload?: {
    readonly instrumentId: string;
    readonly timeframes: readonly Timeframe[];
    readonly startTs: number;
    readonly endTs: number;
  };
}

export interface QueryMarketDataResult {
  readonly instrument: Instrument;
  readonly timeframe: Timeframe;
  readonly analysisMode: AnalysisMode;
  readonly cutoffTs: number;
  readonly truncatedToCutoff: boolean;
  readonly bars: readonly BarRecord[];
  readonly derivatives: readonly DerivativeRecord[];
  readonly coverage: CoverageReport;
  readonly dataHealthNotice?: string;
}

export interface DerivativeFreshnessEntry {
  readonly tsEvent: number;
  readonly tsAvailable: number;
  readonly granularity?: string;
  readonly ageMs: number;
  readonly stale: boolean;
}

export interface DerivativesSummaryPayload {
  readonly latestByKind: Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>;
  readonly freshnessByKind?: Readonly<Partial<Record<DerivativeKind, DerivativeFreshnessEntry>>>;
  readonly basis: DecimalStr | null;
  readonly latestTs: number | null;
  readonly recordCount: number;
}

export interface AggregatedContextResult {
  readonly instrument: Instrument;
  readonly timeframe: Timeframe;
  readonly analysisMode: AnalysisMode;
  readonly cutoffTs: number;
  readonly anchorTs: number;
  readonly truncatedToCutoff: boolean;
  readonly wakeup: WakeupEvent | null;
  readonly snapshot: {
    readonly snapshotId: string;
    readonly reason: string;
    readonly cutoffTs: number;
    readonly sha256: string;
    readonly parameterSource?: SnapshotReplayParameterSource;
  } | null;
  readonly bars: readonly BarRecord[];
  readonly anchorBar: BarRecord | null;
  readonly coverage: CoverageReport;
  readonly plugins: {
    readonly climateSummary?: ChartStateProjection["climateSummary"];
    readonly marketDataSeries?: ChartStateProjection["marketDataSeries"];
    readonly aggregatedSignals?: ChartStateProjection["aggregatedSignals"];
    readonly source: "SNAPSHOT_REPLAY" | "CORE_COMPUTE" | "SKIPPED";
    readonly parameterSource?: SnapshotReplayParameterSource;
    readonly activePlugins: readonly PluginDescriptor[];
    readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
    readonly seriesMetaByPlugin: Readonly<
      Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
    >;
    readonly instances?: readonly SnapshotReplayInstance[];
    readonly seriesByInstance?: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
    readonly seriesMetaByInstance?: Readonly<
      Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
    >;
    readonly overlays: readonly ChartOverlay[];
    readonly signals: readonly EmittedPluginSignal[];
    readonly warnings?: readonly string[];
  };
  readonly annotations: {
    readonly overlaysBySource: Readonly<Record<OutputSource, readonly ChartOverlay[]>>;
    readonly briefingsBySource: Readonly<Record<OutputSource, readonly MarketBriefing[]>>;
    readonly alertsBySource: Readonly<Record<OutputSource, readonly AlertRule[]>>;
    readonly recentAlertTriggers: readonly AlertTriggerEvent[];
  };
  readonly derivativesSummary: DerivativesSummaryPayload;
  readonly dataHealthNotice?: string;
}

export interface ScreenerMatchItem {
  readonly instrumentId: string;
  readonly venue: string;
  readonly contractType: ContractType;
  readonly score: number;
  readonly latestBar: BarRecord | null;
  readonly effectiveCutoffTs?: number;
  readonly signalLookbackCutoffs?: readonly {
    readonly barTsEvent: number;
    readonly effectiveCutoffTs: number;
  }[];
  readonly matchedSignals: readonly EmittedPluginSignal[];
  readonly matchedStructures: readonly ChartOverlay[];
  readonly derivativesSummary: DerivativesSummaryPayload;
  readonly matchReasons: readonly string[];
  readonly coverageStatus: CoverageReport["status"];
  readonly dataHealthNotice?: string;
}

export interface ScreenerCoverageGap {
  readonly instrumentId: string;
  readonly status: "MISSING" | "PARTIAL";
  readonly missingRanges: readonly BarCoverageInterval[];
  readonly message: string;
}

export interface ScreenInstrumentsResult {
  readonly analysisMode: AnalysisMode;
  readonly cutoffTs: number;
  readonly timeframe: Timeframe;
  readonly pool: string;
  readonly evaluatedCount: number;
  readonly matchedCount: number;
  readonly matches: readonly ScreenerMatchItem[];
  readonly coverageGaps: readonly ScreenerCoverageGap[];
  readonly dataHealthNotice?: string;
}

export interface AgentContextHost {
  readonly dataFoundation: DataFoundationPort;
  readonly core: DeterministicCore;
  readonly wakeupHub: WakeupHub;
  readonly healthReader: HealthReader;
  readonly now: () => number;
  buildPluginDescriptors(): Promise<readonly PluginDescriptor[]>;
  denyGate(
    ctx: GatewayCallerContext,
    action: "snapshot.read" | "core.read" | "research.scan",
    resource: string,
    code: string,
    statusCode: number,
    message: string,
    snapshotId?: string | null,
  ): never;
  authorizeOrThrow(
    ctx: GatewayCallerContext,
    action: "snapshot.read" | "core.read" | "research.scan",
    resource: string,
    snapshotId?: string | null,
    skipAuditOnAllow?: boolean,
  ): void;
  recordAudit(
    ctx: GatewayCallerContext,
    action: string,
    resource: string,
    decision: "ALLOW" | "DENY",
    reason: string,
    snapshotId?: string | null,
  ): void;
}

interface ResolvedTimeScope {
  readonly wakeup: WakeupEvent | null;
  readonly instrument: Instrument;
  readonly timeframe: Timeframe;
  readonly analysisMode: AnalysisMode;
  readonly hardCutoffTs: number;
  readonly effectiveEndTs: number;
  readonly effectiveBeforeTs: number | undefined;
  readonly truncatedToCutoff: boolean;
}

function resolveExternalAgentDataHealthNotice(
  host: AgentContextHost,
  ctx: GatewayCallerContext,
  instrumentId: string,
): string | undefined {
  if (ctx.principal !== "EXTERNAL_AGENT") {
    return undefined;
  }
  const notice = host.healthReader.getInstrumentHealth(instrumentId).degradedNotice;
  return notice !== null ? notice : undefined;
}

function resolveTimeScope(
  host: AgentContextHost,
  ctx: GatewayCallerContext,
  action: "snapshot.read" | "core.read" | "research.scan",
  resource: string,
  params: {
    readonly wakeupId?: string;
    readonly instrumentId?: string;
    readonly timeframe?: Timeframe;
    readonly analysisMode?: AnalysisMode;
    readonly cutoffTs?: number;
    readonly startTs?: number;
    readonly endTs?: number;
    readonly beforeTs?: number;
  },
): ResolvedTimeScope {
  let wakeup: WakeupEvent | null = null;
  if (params.wakeupId) {
    wakeup = host.wakeupHub.getWakeup(params.wakeupId);
    if (!wakeup) {
      host.denyGate(ctx, action, resource, "NOT_FOUND", 404, `WakeupEvent not found: ${params.wakeupId}`);
    }
  }

  const instrumentId = params.instrumentId ?? wakeup?.instrumentId;
  const timeframe = params.timeframe ?? wakeup?.timeframe;
  if (!instrumentId || !timeframe) {
    host.denyGate(
      ctx,
      action,
      resource,
      "BAD_REQUEST",
      400,
      "Provide wakeupId or both instrumentId and timeframe",
    );
  }

  const instrument = host.dataFoundation.instruments.get(instrumentId);
  if (!instrument) {
    host.denyGate(ctx, action, resource, "UNKNOWN_INSTRUMENT", 404, `Unknown instrumentId: ${instrumentId}`);
  }

  let effectiveMode: AnalysisMode;
  let hardCutoffTs: number;

  if (wakeup?.analysisMode === "BACKTEST") {
    if (params.analysisMode === "LIVE") {
      host.denyGate(
        ctx,
        action,
        resource,
        "LOOKAHEAD_FORBIDDEN",
        403,
        `Cannot override BACKTEST wakeup '${wakeup.wakeupId}' to LIVE mode`,
        wakeup.snapshotId,
      );
    }
    if (params.cutoffTs !== undefined && params.cutoffTs > wakeup.cutoffTs) {
      host.denyGate(
        ctx,
        action,
        resource,
        "LOOKAHEAD_FORBIDDEN",
        403,
        `Requested cutoffTs (${params.cutoffTs}) exceeds BACKTEST wakeup cutoffTs (${wakeup.cutoffTs})`,
        wakeup.snapshotId,
      );
    }
    effectiveMode = "BACKTEST";
    hardCutoffTs = Math.min(params.cutoffTs ?? wakeup.cutoffTs, wakeup.cutoffTs);
  } else {
    effectiveMode = params.analysisMode ?? wakeup?.analysisMode ?? "LIVE";
    if (effectiveMode === "BACKTEST") {
      const resolvedCutoff = params.cutoffTs ?? wakeup?.cutoffTs;
      if (resolvedCutoff === undefined) {
        host.denyGate(
          ctx,
          action,
          resource,
          "BAD_REQUEST",
          400,
          "cutoffTs or wakeupId is required in BACKTEST mode",
        );
      }
      hardCutoffTs = resolvedCutoff;
    } else {
      hardCutoffTs = params.cutoffTs ?? host.now();
    }
  }

  if (params.startTs !== undefined && params.endTs !== undefined && params.endTs < params.startTs) {
    host.denyGate(ctx, action, resource, "BAD_REQUEST", 400, "endTs must be >= startTs");
  }

  if (effectiveMode === "BACKTEST") {
    if (params.startTs !== undefined && params.startTs > hardCutoffTs) {
      host.denyGate(
        ctx,
        action,
        resource,
        "LOOKAHEAD_FORBIDDEN",
        403,
        `Requested startTs (${params.startTs}) exceeds BACKTEST cutoffTs (${hardCutoffTs})`,
        wakeup?.snapshotId ?? null,
      );
    }
    const truncatedToCutoff =
      (params.endTs !== undefined && params.endTs > hardCutoffTs) ||
      (params.beforeTs !== undefined && params.beforeTs > hardCutoffTs + 1);
    const effectiveEndTs = params.endTs !== undefined ? Math.min(params.endTs, hardCutoffTs) : hardCutoffTs;
    const effectiveBeforeTs =
      params.beforeTs !== undefined ? Math.min(params.beforeTs, hardCutoffTs + 1) : undefined;
    return {
      wakeup,
      instrument,
      timeframe,
      analysisMode: effectiveMode,
      hardCutoffTs,
      effectiveEndTs,
      effectiveBeforeTs,
      truncatedToCutoff,
    };
  }

  return {
    wakeup,
    instrument,
    timeframe,
    analysisMode: effectiveMode,
    hardCutoffTs,
    effectiveEndTs: params.endTs ?? hardCutoffTs,
    effectiveBeforeTs: params.beforeTs,
    truncatedToCutoff: false,
  };
}

function clipCoverageToCutoff(
  intervals: readonly BarCoverageInterval[],
  cutoffTs: number,
): BarCoverageInterval[] {
  const clipped: BarCoverageInterval[] = [];
  for (const item of intervals) {
    if (item.startTs > cutoffTs) {
      continue;
    }
    const endTs = Math.min(item.endTs, cutoffTs);
    if (item.startTs < endTs) {
      clipped.push({ startTs: item.startTs, endTs });
    }
  }
  return mergeCoverageIntervals(clipped);
}

async function resolveLocalCoverage(
  dataFoundation: DataFoundationPort,
  instrument: Instrument,
  timeframe: Timeframe,
  returnedBars: readonly BarRecord[],
  analysisMode: AnalysisMode,
  hardCutoffTs: number,
): Promise<LocalTimeframeCoverage> {
  if (dataFoundation.getLocalTimeframeCoverage) {
    const raw = await dataFoundation.getLocalTimeframeCoverage(instrument.instrumentId, timeframe);
    if (analysisMode === "BACKTEST") {
      const clippedIntervals = clipCoverageToCutoff(raw.coveredIntervals, hardCutoffTs);
      const clippedGaps = raw.gapWindows.filter(g => g.startTs <= hardCutoffTs)
        .map(g => ({...g, endTs: Math.min(g.endTs, hardCutoffTs)}));
      const barIntervals = deriveCoverageFromBars(returnedBars);
      const merged = mergeCoverageIntervals([...clippedIntervals, ...barIntervals]);
      const latestReturned = returnedBars[returnedBars.length - 1]?.tsEvent ?? null;
      const latestRaw =
        raw.latestBarTs !== null && raw.latestBarTs <= hardCutoffTs ? raw.latestBarTs : latestReturned;
      return {
        ...raw,
        barCount: merged.reduce((sum, span) => sum + Math.ceil((span.endTs - span.startTs) / timeframeToMs(timeframe)), 0),
        earliestBarTs: raw.earliestBarTs !== null && raw.earliestBarTs <= hardCutoffTs
          ? raw.earliestBarTs
          : (returnedBars[0]?.tsEvent ?? null),
        latestBarTs: latestRaw,
        coveredIntervals: merged,
        gapWindows: clippedGaps,
      };
    }
    if (returnedBars.length > 0) {
      const barIntervals = deriveCoverageFromBars(returnedBars);
      const merged = mergeCoverageIntervals([...raw.coveredIntervals, ...barIntervals]);
      return {
        ...raw,
        earliestBarTs: raw.earliestBarTs ?? returnedBars[0]!.tsEvent,
        latestBarTs: raw.latestBarTs ?? returnedBars[returnedBars.length - 1]!.tsEvent,
        barCount: Math.max(raw.barCount, returnedBars.length),
        coveredIntervals: merged,
      };
    }
    return raw;
  }

  const datasets = dataFoundation.listLocalDatasets ? await dataFoundation.listLocalDatasets() : [];
  const dataset = datasets.find((d) => d.instrumentId === instrument.instrumentId);
  const tfSummary = dataset?.timeframes.find((tf) => tf.timeframe === timeframe);
  const isArchived = dataFoundation.isArchivedInstrument
    ? dataFoundation.isArchivedInstrument(instrument.instrumentId)
    : dataset !== undefined;
  const barIntervals = deriveCoverageFromBars(returnedBars);

  if (tfSummary) {
    const gapIntervals = tfSummary.gapWindows.map((g) => ({
      startTs: g.startTs,
      endTs: g.endTs + timeframeToMs(timeframe),
    }));
    const fullSpan = {
      startTs: tfSummary.earliestBarTs,
      endTs: tfSummary.latestBarTs + timeframeToMs(timeframe),
    };
    const datasetIntervals = subtractCoverageIntervals(fullSpan, gapIntervals);
    const merged = mergeCoverageIntervals([...datasetIntervals, ...barIntervals]);
    const finalIntervals =
      analysisMode === "BACKTEST" ? clipCoverageToCutoff(merged, hardCutoffTs) : merged;
    return {
      instrumentId: instrument.instrumentId,
      timeframe,
      isArchived,
      earliestBarTs:
        analysisMode === "BACKTEST" && tfSummary.earliestBarTs > hardCutoffTs
          ? (returnedBars[0]?.tsEvent ?? null)
          : tfSummary.earliestBarTs,
      latestBarTs:
        analysisMode === "BACKTEST" && tfSummary.latestBarTs > hardCutoffTs
          ? (returnedBars[returnedBars.length - 1]?.tsEvent ?? null)
          : tfSummary.latestBarTs,
      barCount: analysisMode === "BACKTEST"
        ? finalIntervals.reduce((sum, span) => sum + Math.ceil((span.endTs - span.startTs) / timeframeToMs(timeframe)), 0)
        : tfSummary.barCount,
      coveredIntervals: finalIntervals,
      gapWindows:
        analysisMode === "BACKTEST"
          ? tfSummary.gapWindows.filter(g => g.startTs <= hardCutoffTs).map(g => ({...g, endTs: Math.min(g.endTs, hardCutoffTs)}))
          : tfSummary.gapWindows,
    };
  }

  return {
    instrumentId: instrument.instrumentId,
    timeframe,
    isArchived,
    earliestBarTs: returnedBars[0]?.tsEvent ?? null,
    latestBarTs: returnedBars.length > 0 ? returnedBars[returnedBars.length - 1]!.tsEvent : null,
    barCount: returnedBars.length,
    coveredIntervals: barIntervals,
    gapWindows: [],
  };
}

function buildCoverageReport(params: {
  readonly instrument: Instrument;
  readonly timeframe: Timeframe;
  readonly analysisMode: AnalysisMode;
  readonly localCoverage: LocalTimeframeCoverage;
  readonly returnedBars: readonly BarRecord[];
  readonly explicitStartTs?: number;
  readonly explicitEndTs?: number;
  readonly effectiveEndTs: number;
  readonly effectiveBeforeTs?: number;
  readonly limitBars: number;
}): CoverageReport {
  const {
    instrument,
    timeframe,
    analysisMode,
    localCoverage,
    returnedBars,
    explicitStartTs,
    explicitEndTs,
    effectiveEndTs,
    effectiveBeforeTs,
    limitBars,
  } = params;

  const upperBound = effectiveBeforeTs ?? effectiveEndTs;
  const requestedStartTs =
    explicitStartTs ?? stepBarWindowStart(upperBound, timeframe, limitBars);
  const tfMs = timeframeToMs(timeframe);
  const lastReturnedEnd =
    returnedBars.length > 0
      ? barCloseTs(returnedBars[returnedBars.length - 1]!.tsEvent, timeframe)
      : undefined;
  const expectedLiveTailEnd =
    analysisMode === "LIVE" &&
    explicitStartTs === undefined &&
    explicitEndTs === undefined &&
    effectiveBeforeTs === undefined
      ? latestClosedBarEndTs(Math.max(0, upperBound - LIVE_TAIL_SETTLEMENT_GRACE_MS), timeframe)
      : undefined;

  let checkEndTs: number;
  if (explicitEndTs !== undefined) {
    checkEndTs = explicitEndTs;
  } else if (effectiveBeforeTs !== undefined) {
    checkEndTs = effectiveBeforeTs;
  } else if (lastReturnedEnd !== undefined && explicitStartTs === undefined) {
    checkEndTs =
      expectedLiveTailEnd !== undefined
        ? Math.max(lastReturnedEnd, expectedLiveTailEnd)
        : Math.min(upperBound, lastReturnedEnd);
  } else {
    checkEndTs = Math.max(requestedStartTs + 1, latestClosedBarEndTs(upperBound, timeframe) || upperBound);
  }
  if (checkEndTs <= requestedStartTs) {
    checkEndTs = requestedStartTs + tfMs;
  }

  let missingRanges: BarCoverageInterval[] = [];
  if (returnedBars.length === 0) {
    missingRanges = subtractCoverageIntervals(
      { startTs: requestedStartTs, endTs: checkEndTs },
      localCoverage.coveredIntervals,
    );
    if (missingRanges.length === 0) {
      missingRanges = [{ startTs: requestedStartTs, endTs: checkEndTs }];
    }
  } else if (explicitStartTs !== undefined || explicitEndTs !== undefined) {
    missingRanges = subtractCoverageIntervals(
      { startTs: requestedStartTs, endTs: checkEndTs },
      localCoverage.coveredIntervals,
    );
  } else {
    // No explicit start/end bounds: report internal gap windows plus any trailing gap on LIVE queries
    const spanStart = returnedBars[0]!.tsEvent;
    const spanEnd =
      expectedLiveTailEnd !== undefined
        ? Math.max(lastReturnedEnd!, expectedLiveTailEnd)
        : lastReturnedEnd!;
    missingRanges = subtractCoverageIntervals(
      { startTs: spanStart, endTs: spanEnd },
      localCoverage.coveredIntervals,
    );
  }

  const status: CoverageReport["status"] =
    returnedBars.length === 0
      ? "MISSING"
      : missingRanges.length > 0
        ? "PARTIAL"
        : "COMPLETE";

  const fmtIso = (ts: number) => new Date(ts).toISOString();
  let message: string;
  if (status === "COMPLETE") {
    message = `Local ${timeframe} coverage is complete for ${instrument.instrumentId} (${returnedBars.length} bar(s)).`;
  } else if (status === "MISSING") {
    const localNote =
      localCoverage.earliestBarTs !== null && localCoverage.latestBarTs !== null
        ? `local coverage spans [${fmtIso(localCoverage.earliestBarTs)} .. ${fmtIso(localCoverage.latestBarTs)}]`
        : "no local archived or cached bars exist";
    message = `Missing local ${timeframe} coverage for ${instrument.instrumentId} in [${fmtIso(requestedStartTs)} .. ${fmtIso(checkEndTs)}); ${localNote}.`;
  } else {
    const localNote =
      localCoverage.earliestBarTs !== null && localCoverage.latestBarTs !== null
        ? `[${fmtIso(localCoverage.earliestBarTs)} .. ${fmtIso(localCoverage.latestBarTs)}]`
        : "empty";
    message = `Partial local ${timeframe} coverage for ${instrument.instrumentId} (local=${localNote}); ${missingRanges.length} missing range(s) detected.`;
  }

  const venueEarliest = localCoverage.venueEarliestBarTs;
  const downloadableStart =
    missingRanges.length > 0
      ? venueEarliest !== undefined
        ? Math.max(missingRanges[0]!.startTs, venueEarliest)
        : missingRanges[0]!.startTs
      : undefined;
  const downloadableEnd =
    missingRanges.length > 0 ? Math.max(downloadableStart ?? 0, missingRanges[missingRanges.length - 1]!.endTs - 1) : undefined;

  return {
    status,
    isArchived: localCoverage.isArchived,
    requestedRange: { startTs: requestedStartTs, endTs: checkEndTs },
    localCoverage: {
      earliestBarTs: localCoverage.earliestBarTs,
      latestBarTs: localCoverage.latestBarTs,
      barCount: localCoverage.barCount,
      coveredIntervals: localCoverage.coveredIntervals,
      gapWindows: localCoverage.gapWindows,
      ...(localCoverage.venueEarliestBarTs !== undefined
        ? { venueEarliestBarTs: localCoverage.venueEarliestBarTs }
        : {}),
    },
    missingRanges,
    message,
    ...(missingRanges.length > 0 &&
    downloadableStart !== undefined &&
    downloadableEnd !== undefined &&
    downloadableEnd >= downloadableStart
      ? {
          suggestedDownload: {
            instrumentId: instrument.instrumentId,
            timeframes: [timeframe],
            startTs: downloadableStart,
            endTs: downloadableEnd,
          },
        }
      : {}),
  };
}

function computeRequiredLimitBars(params: {
  readonly requestedLimitBars?: number;
  readonly startTs?: number;
  readonly endTs: number;
  readonly timeframe: Timeframe;
  readonly defaultLimit: number;
}): number {
  const baseLimit = params.requestedLimitBars ?? params.defaultLimit;
  if (params.startTs === undefined) {
    return Math.min(MAX_QUERY_LIMIT_BARS, baseLimit);
  }
  const tfMs = timeframeToMs(params.timeframe);
  const estimated = Math.ceil(Math.max(0, params.endTs - params.startTs) / tfMs) + 4;
  return Math.min(MAX_QUERY_LIMIT_BARS, Math.max(baseLimit, estimated));
}

function summarizeDerivatives(
  pitDerivatives: readonly DerivativeRecord[],
  liveFallback: Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>> | null,
  analysisMode: AnalysisMode,
  cutoffTs: number,
): DerivativesSummaryPayload {
  const latestMap = new Map<DerivativeKind, DerivativeRecord>();
  let recordCount = 0;

  for (const rec of pitDerivatives) {
    if (analysisMode === "BACKTEST" && rec.tsAvailable > cutoffTs) {
      continue;
    }
    recordCount += 1;
    const prev = latestMap.get(rec.kind);
    if (
      !prev ||
      rec.tsEvent > prev.tsEvent ||
      (rec.tsEvent === prev.tsEvent && rec.tsAvailable > prev.tsAvailable)
    ) {
      latestMap.set(rec.kind, rec);
    }
  }

  if (analysisMode === "LIVE" && liveFallback) {
    for (const [kind, rec] of Object.entries(liveFallback) as Array<
      [DerivativeKind, DerivativeRecord | undefined]
    >) {
      if (!rec) continue;
      const prev = latestMap.get(kind);
      if (!prev || rec.tsEvent >= prev.tsEvent) {
        latestMap.set(kind, rec);
      }
    }
  }

  const latestByKind: Partial<Record<DerivativeKind, DerivativeRecord>> = {};
  const freshnessByKind: Partial<Record<DerivativeKind, DerivativeFreshnessEntry>> = {};
  let latestTs: number | null = null;
  for (const [kind, rec] of latestMap.entries()) {
    latestByKind[kind] = rec;
    const ageMs = Math.max(0, cutoffTs - rec.tsEvent);
    let thresholdMs = 15 * 60_000;
    if (
      kind === "funding_rate" &&
      rec.granularity !== "predicted" &&
      rec.granularity !== "live"
    ) {
      thresholdMs = 9 * 3_600_000;
    } else if (rec.granularity !== undefined && TimeframeSchema.safeParse(rec.granularity).success) {
      thresholdMs = Math.max(timeframeToMs(rec.granularity as Timeframe) * 2, 15 * 60_000);
    }
    freshnessByKind[kind] = {
      tsEvent: rec.tsEvent,
      tsAvailable: rec.tsAvailable,
      ...(rec.granularity !== undefined ? { granularity: rec.granularity } : {}),
      ageMs,
      stale: ageMs > thresholdMs,
    };
    if (latestTs === null || rec.tsEvent > latestTs) {
      latestTs = rec.tsEvent;
    }
  }

  const mark = latestByKind.mark_price;
  const index = latestByKind.index_price;
  const basis = mark && index ? subDec(mark.value, index.value) : null;

  return {
    latestByKind,
    freshnessByKind,
    basis,
    latestTs,
    recordCount,
  };
}

function groupBySource<T>(
  items: readonly T[],
  getSource: (item: T) => OutputSource,
): Record<OutputSource, readonly T[]> {
  const grouped: Record<OutputSource, T[]> = {
    HUMAN: [],
    SCRIPT: [],
    AI: [],
  };
  for (const item of items) {
    grouped[getSource(item)].push(item);
  }
  return grouped;
}

export async function queryMarketDataForGateway(
  host: AgentContextHost,
  ctx: GatewayCallerContext,
  rawInput: QueryMarketDataInput,
): Promise<QueryMarketDataResult> {
  const raw = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Partial<QueryMarketDataInput>;
  const resource = `market_data:${String(raw.instrumentId ?? "unknown")}:${String(raw.timeframe ?? "unknown")}`;
  host.authorizeOrThrow(ctx, "snapshot.read", resource, null, true);

  const parsed = QueryMarketDataInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    host.denyGate(ctx, "snapshot.read", resource, "BAD_REQUEST", 400, parsed.error.message);
  }
  const input = parsed.data;
  const scope = resolveTimeScope(host, ctx, "snapshot.read", resource, input);

  const effectiveLimit = computeRequiredLimitBars({
    requestedLimitBars: input.limitBars,
    startTs: input.startTs,
    endTs: scope.effectiveEndTs,
    timeframe: scope.timeframe,
    defaultLimit: DEFAULT_QUERY_LIMIT_BARS,
  });

  const view = await host.dataFoundation.queryPit({
    instrumentId: scope.instrument.instrumentId,
    timeframe: scope.timeframe,
    cutoffTs: scope.hardCutoffTs,
    limitBars: effectiveLimit,
    ...(scope.effectiveBeforeTs !== undefined ? { beforeTs: scope.effectiveBeforeTs } : {}),
    maxEventTs: scope.effectiveEndTs,
    includeDerivatives: input.includeDerivatives ?? true,
    ...(scope.analysisMode === "BACKTEST"
      ? { strictCutoff: true }
      : scope.effectiveBeforeTs === undefined
        ? { awaitTailCatchup: true }
        : {}),
  });

  const filterTs = <T extends { readonly tsEvent: number; readonly tsAvailable: number }>(
    rows: readonly T[] | undefined,
    applyStartTs: boolean,
  ): T[] => {
    if (!rows) return [];
    return rows.filter((row) => {
      if (scope.analysisMode === "BACKTEST" && row.tsAvailable > scope.hardCutoffTs) {
        return false;
      }
      if (row.tsEvent > scope.effectiveEndTs) {
        return false;
      }
      if (applyStartTs && input.startTs !== undefined && row.tsEvent < input.startTs) {
        return false;
      }
      return true;
    });
  };

  let bars = filterTs(view.bars, true);
  if (input.limitBars !== undefined && bars.length > input.limitBars) {
    bars = bars.slice(-input.limitBars);
  }
  const derivatives = filterTs(view.derivatives, false);

  const localCoverage = await resolveLocalCoverage(
    host.dataFoundation,
    scope.instrument,
    scope.timeframe,
    bars,
    scope.analysisMode,
    scope.hardCutoffTs,
  );
  const coverage = buildCoverageReport({
    instrument: scope.instrument,
    timeframe: scope.timeframe,
    analysisMode: scope.analysisMode,
    localCoverage,
    returnedBars: bars,
    explicitStartTs: input.startTs,
    explicitEndTs: input.endTs,
    effectiveEndTs: scope.effectiveEndTs,
    effectiveBeforeTs: scope.effectiveBeforeTs,
    limitBars: input.limitBars ?? DEFAULT_QUERY_LIMIT_BARS,
  });

  host.recordAudit(
    ctx,
    "snapshot.read",
    `market_data:${scope.instrument.instrumentId}:${scope.timeframe}`,
    "ALLOW",
    `Queried ${bars.length} bar(s) [${scope.analysisMode}, cutoff=${scope.hardCutoffTs}, coverage=${coverage.status}]`,
    scope.wakeup?.snapshotId ?? null,
  );

  const dataHealthNotice = resolveExternalAgentDataHealthNotice(
    host,
    ctx,
    scope.instrument.instrumentId,
  );

  return {
    instrument: scope.instrument,
    timeframe: scope.timeframe,
    analysisMode: scope.analysisMode,
    cutoffTs: scope.hardCutoffTs,
    truncatedToCutoff: scope.truncatedToCutoff,
    bars,
    derivatives,
    coverage,
    ...(dataHealthNotice !== undefined ? { dataHealthNotice } : {}),
  };
}

export async function getAggregatedContextForGateway(
  host: AgentContextHost,
  ctx: GatewayCallerContext,
  rawInput: GetAggregatedContextInput,
): Promise<AggregatedContextResult> {
  const raw = (rawInput && typeof rawInput === "object"
    ? rawInput
    : {}) as Partial<GetAggregatedContextInput>;
  const resource = `context:${String(raw.wakeupId ?? raw.instrumentId ?? "unknown")}`;
  host.authorizeOrThrow(ctx, "snapshot.read", resource, null, true);

  const parsed = GetAggregatedContextInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    host.denyGate(ctx, "snapshot.read", resource, "BAD_REQUEST", 400, parsed.error.message);
  }
  const input = parsed.data;
  const requestedAnchor = input.anchorTs ?? input.timestamp;

  const initialScope = resolveTimeScope(host, ctx, "snapshot.read", resource, {
    wakeupId: input.wakeupId,
    instrumentId: input.instrumentId,
    timeframe: input.timeframe,
    analysisMode: input.analysisMode,
    cutoffTs: input.cutoffTs,
  });

  const anchorTs =
    requestedAnchor ??
    initialScope.wakeup?.anchor.focus?.anchorTs ??
    initialScope.wakeup?.anchor.endTs ??
    initialScope.wakeup?.cutoffTs ??
    initialScope.hardCutoffTs;

  const tfMs = timeframeToMs(initialScope.timeframe);
  if (initialScope.analysisMode === "BACKTEST" && anchorTs > initialScope.hardCutoffTs) {
    host.denyGate(
      ctx,
      "snapshot.read",
      resource,
      "LOOKAHEAD_FORBIDDEN",
      403,
      `Requested anchorTs (${anchorTs}) exceeds BACKTEST cutoffTs (${initialScope.hardCutoffTs})`,
      initialScope.wakeup?.snapshotId ?? null,
    );
  }
  if (
    initialScope.analysisMode === "BACKTEST" &&
    input.afterBars !== undefined &&
    input.afterBars > 0 &&
    anchorTs + input.afterBars * tfMs > initialScope.hardCutoffTs
  ) {
    // Allow truncation to cutoffTs while preserving backward lookback
  }

  let effectiveEndTs = initialScope.hardCutoffTs;
  let truncatedToCutoff = initialScope.truncatedToCutoff;
  if (input.afterBars !== undefined) {
    const desiredEnd = anchorTs + input.afterBars * tfMs;
    if (desiredEnd > initialScope.hardCutoffTs) {
      truncatedToCutoff = initialScope.analysisMode === "BACKTEST";
      effectiveEndTs = initialScope.hardCutoffTs;
    } else {
      effectiveEndTs = desiredEnd;
    }
  }

  const historical = initialScope.analysisMode === "BACKTEST" || effectiveEndTs < initialScope.hardCutoffTs ||
    (input.cutoffTs !== undefined && input.cutoffTs < host.now());
  const limitBars = input.limitBars ?? input.beforeBars ?? DEFAULT_CONTEXT_LIMIT_BARS;
  const includePlugins = input.includePlugins ?? true;
  const includeDerivatives = input.includeDerivatives ?? true;
  const includeOverlaysAndAlerts = input.includeOverlaysAndAlerts ?? true;

  const view = await host.dataFoundation.queryPit({
    instrumentId: initialScope.instrument.instrumentId,
    timeframe: initialScope.timeframe,
    cutoffTs: effectiveEndTs,
    limitBars,
    maxEventTs: effectiveEndTs,
    includeDerivatives,
    ...(historical
      ? { strictCutoff: true }
      : { awaitTailCatchup: true }),
  });

  const filterPit = <T extends { readonly tsEvent: number; readonly tsAvailable: number }>(
    rows: readonly T[] | undefined,
  ): T[] => {
    if (!rows) return [];
    return rows.filter((r) => {
      if (historical && r.tsAvailable > effectiveEndTs) {
        return false;
      }
      return r.tsEvent <= effectiveEndTs;
    });
  };

  const bars = filterPit(view.bars);
  const derivatives = filterPit(view.derivatives);

  const anchorBar =
    bars.find((b) => b.tsEvent === anchorTs) ??
    [...bars].reverse().find((b) => b.tsEvent <= anchorTs) ??
    bars[bars.length - 1] ??
    null;

  const localCoverage = await resolveLocalCoverage(
    host.dataFoundation,
    initialScope.instrument,
    initialScope.timeframe,
    bars,
    historical ? "BACKTEST" : initialScope.analysisMode,
    effectiveEndTs,
  );
  const coverage = buildCoverageReport({
    instrument: initialScope.instrument,
    timeframe: initialScope.timeframe,
    analysisMode: initialScope.analysisMode,
    localCoverage,
    returnedBars: bars,
    effectiveEndTs,
    limitBars,
  });

  let snapshotMeta: AggregatedContextResult["snapshot"] = null;
  const analytics = (
    state: Pick<ChartStateProjection, "climateSummary" | "marketDataSeries" | "aggregatedSignals">,
  ) => {
    const { climateSummary, marketDataSeries, aggregatedSignals } = state;
    return {
      ...(climateSummary && climateSummary.cutoffTs <= effectiveEndTs
        ? {
            climateSummary: {
              ...climateSummary,
              rows: climateSummary.rows.filter(
                (row) => row.asOfTs === null || row.asOfTs <= effectiveEndTs,
              ),
            },
          }
        : {}),
      ...(marketDataSeries
        ? {
            marketDataSeries: {
              ...marketDataSeries,
              points: marketDataSeries.points
                .filter((p) => p.tsEvent <= effectiveEndTs)
                .slice(-limitBars),
            },
          }
        : {}),
      ...(aggregatedSignals
        ? { aggregatedSignals: aggregatedSignals.filter((s) => s.tsEvent <= effectiveEndTs) }
        : {}),
    };
  };
  let pluginsResult: AggregatedContextResult["plugins"] = {
    source: "SKIPPED",
    activePlugins: [],
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    overlays: [],
    signals: [],
  };

  const wakeupSnapshotId = initialScope.wakeup?.snapshotId;
  const candidateSnapshot = wakeupSnapshotId
    ? await host.dataFoundation.getEvidenceSnapshot(wakeupSnapshotId).catch(() => null)
    : null;
  const frozenSnapshot = candidateSnapshot?.instrumentId === initialScope.instrument.instrumentId &&
    candidateSnapshot.timeframe === initialScope.timeframe && candidateSnapshot.cutoffTs <= effectiveEndTs
    ? candidateSnapshot : null;
  if (frozenSnapshot) {
    snapshotMeta = {
      snapshotId: frozenSnapshot.snapshotId,
      reason: frozenSnapshot.reason,
      cutoffTs: frozenSnapshot.cutoffTs,
      sha256: frozenSnapshot.sha256,
    };
  }

  if (includePlugins) {
    const activePlugins = await host.buildPluginDescriptors();
    const requestedPluginInstances: readonly PluginInstanceDescriptor[] | undefined =
      input.pluginInstances && input.pluginInstances.length > 0
        ? (input.pluginInstances as readonly PluginInstanceDescriptor[])
        : undefined;
    const requestedPluginIds =
      input.pluginIds && input.pluginIds.length > 0 ? input.pluginIds : undefined;
    const hasExplicitPluginRequest =
      requestedPluginInstances !== undefined || requestedPluginIds !== undefined;

    if (
      !hasExplicitPluginRequest &&
      initialScope.analysisMode === "BACKTEST" &&
      frozenSnapshot &&
      frozenSnapshot.cutoffTs === effectiveEndTs &&
      limitBars <= frozenSnapshot.barCount
    ) {
      const replayed = await host.core.computeSnapshotReplay(frozenSnapshot);
      snapshotMeta = {
        ...snapshotMeta!,
        parameterSource: replayed.parameterSource,
      };
      pluginsResult = {
        source: "SNAPSHOT_REPLAY",
        ...analytics(replayed),
        parameterSource: replayed.parameterSource,
        activePlugins,
        seriesByPlugin: replayed.seriesByPlugin,
        seriesMetaByPlugin: replayed.seriesMetaByPlugin,
        ...(replayed.instances !== undefined ? { instances: replayed.instances } : {}),
        ...(replayed.seriesByInstance !== undefined
          ? { seriesByInstance: replayed.seriesByInstance }
          : {}),
        ...(replayed.seriesMetaByInstance !== undefined
          ? { seriesMetaByInstance: replayed.seriesMetaByInstance }
          : {}),
        overlays: replayed.overlays,
        signals: replayed.signals as readonly EmittedPluginSignal[],
        ...(replayed.pluginWarnings ? { warnings: replayed.pluginWarnings } : {}),
      };
    } else {
      const pluginLimitBars = Math.min(
        MAX_QUERY_LIMIT_BARS,
        Math.max(limitBars, MIN_CONTEXT_PLUGIN_WARMUP_BARS),
      );
      const chartState: ChartStateProjection = await host.core.computeChartState(
        initialScope.instrument.instrumentId,
        initialScope.timeframe,
        effectiveEndTs,
        {
          includeClimate: true,
          limitBars: pluginLimitBars,
          includeDerivatives,
          persistOverlays: false,
          strictCutoff: historical,
          ...(requestedPluginInstances !== undefined
            ? { instances: requestedPluginInstances }
            : requestedPluginIds !== undefined
              ? { pluginIds: requestedPluginIds }
              : {}),
        },
      );
      const trimSeries = (points: readonly CoreIndicatorPoint[]) =>
        points.filter((p) => p.tsEvent <= effectiveEndTs).slice(-limitBars);
      const trimSeriesRecord = (
        record: Readonly<Record<string, readonly CoreIndicatorPoint[]>> | undefined,
      ): Record<string, readonly CoreIndicatorPoint[]> => {
        const out: Record<string, readonly CoreIndicatorPoint[]> = {};
        if (!record) return out;
        for (const [key, points] of Object.entries(record)) {
          out[key] = trimSeries(points);
        }
        return out;
      };
      const trimmedInstances = chartState.instances?.map((inst) => ({
        ...inst,
        series: trimSeries(inst.series),
        signals: inst.signals.filter((s) => s.signal.tsEvent <= effectiveEndTs),
      }));
      pluginsResult = {
        source: "CORE_COMPUTE",
        ...analytics(chartState),
        activePlugins,
        seriesByPlugin: trimSeriesRecord(chartState.seriesByPlugin),
        seriesMetaByPlugin: chartState.seriesMetaByPlugin ?? {},
        ...(trimmedInstances !== undefined && trimmedInstances.length > 0
          ? { instances: trimmedInstances }
          : {}),
        ...(chartState.seriesByInstance !== undefined &&
        Object.keys(chartState.seriesByInstance).length > 0
          ? { seriesByInstance: trimSeriesRecord(chartState.seriesByInstance) }
          : {}),
        ...(chartState.seriesMetaByInstance !== undefined &&
        Object.keys(chartState.seriesMetaByInstance).length > 0
          ? { seriesMetaByInstance: chartState.seriesMetaByInstance }
          : {}),
        overlays: chartState.overlays,
        signals: chartState.signals.filter((s) => s.signal.tsEvent <= effectiveEndTs),
      };
    }
  }

  let overlaysBySource: Record<OutputSource, readonly ChartOverlay[]> = {
    HUMAN: [],
    SCRIPT: [],
    AI: [],
  };
  let briefingsBySource: Record<OutputSource, readonly MarketBriefing[]> = {
    HUMAN: [],
    SCRIPT: [],
    AI: [],
  };
  let alertsBySource: Record<OutputSource, readonly AlertRule[]> = {
    HUMAN: [],
    SCRIPT: [],
    AI: [],
  };
  let recentAlertTriggers: AlertTriggerEvent[] = [];

  if (includeOverlaysAndAlerts) {
    const [allOverlays, allBriefings, allAlerts, allTriggers] = await Promise.all([
      historical
        ? host.core.replayOverlays(initialScope.instrument.instrumentId, initialScope.timeframe, effectiveEndTs)
        : host.core.listOverlays(initialScope.instrument.instrumentId, initialScope.timeframe),
      historical
        ? host.core.replayBriefings(initialScope.instrument.instrumentId, initialScope.timeframe, effectiveEndTs)
        : host.core.listBriefings(initialScope.instrument.instrumentId, initialScope.timeframe),
      host.core.listAlertRules(initialScope.instrument.instrumentId),
      host.core.listAlertTriggers(50),
    ]);

    const visibleOverlays = allOverlays.map(o => thesisAt(o, effectiveEndTs)).filter(o =>
      overlayStatus(o) === "active" &&
      (!historical ||
        (o.createdTs <= effectiveEndTs && o.updatedTs <= effectiveEndTs &&
          !o.history?.some(revision => revision.updatedTs > effectiveEndTs))));

    const visibleBriefings = allBriefings;
    const visibleAlerts =
      historical
        ? allAlerts.filter(
            (a) => resolveAlertStatus(a) !== "deactivated" && a.createdTs <= effectiveEndTs && a.updatedTs <= effectiveEndTs,
          )
        : allAlerts.filter((a) => resolveAlertStatus(a) !== "deactivated");
    recentAlertTriggers = allTriggers.filter(
      (t) =>
        t.instrumentId === initialScope.instrument.instrumentId &&
        (!historical || t.tsTriggered <= effectiveEndTs),
    );

    overlaysBySource = groupBySource(visibleOverlays, (o) => o.source);
    briefingsBySource = groupBySource(visibleBriefings.map(b => thesisAt(b, effectiveEndTs)), (b) => b.source);
    alertsBySource = groupBySource(visibleAlerts, (a) => resolveAlertSource(a));
  }

  const liveDerivs =
    !historical && includeDerivatives && host.dataFoundation.getLatestDerivatives
      ? host.dataFoundation.getLatestDerivatives(initialScope.instrument.instrumentId)
      : null;
  const derivativesSummary = summarizeDerivatives(
    derivatives,
    liveDerivs,
    historical ? "BACKTEST" : initialScope.analysisMode,
    effectiveEndTs,
  );

  host.recordAudit(
    ctx,
    "snapshot.read",
    `context:${initialScope.instrument.instrumentId}:${initialScope.timeframe}`,
    "ALLOW",
    `Aggregated context (${initialScope.analysisMode}, cutoff=${initialScope.hardCutoffTs}, bars=${bars.length}, coverage=${coverage.status})`,
    initialScope.wakeup?.snapshotId ?? null,
  );

  const dataHealthNotice = resolveExternalAgentDataHealthNotice(
    host,
    ctx,
    initialScope.instrument.instrumentId,
  );

  return {
    instrument: initialScope.instrument,
    timeframe: initialScope.timeframe,
    analysisMode: initialScope.analysisMode,
    cutoffTs: initialScope.hardCutoffTs,
    anchorTs,
    truncatedToCutoff,
    wakeup: initialScope.wakeup && initialScope.wakeup.cutoffTs <= effectiveEndTs &&
      initialScope.wakeup.instrumentId === initialScope.instrument.instrumentId &&
      initialScope.wakeup.timeframe === initialScope.timeframe ? initialScope.wakeup : null,
    snapshot: snapshotMeta,
    bars,
    anchorBar,
    coverage,
    plugins: pluginsResult,
    annotations: {
      overlaysBySource,
      briefingsBySource,
      alertsBySource,
      recentAlertTriggers,
    },
    derivativesSummary,
    ...(dataHealthNotice !== undefined ? { dataHealthNotice } : {}),
  };
}

function evaluateDerivativeFilters(
  latestByKind: Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>,
  filters: ScreenerDerivativeFilter | undefined,
): { readonly matched: boolean; readonly reasons: string[] } {
  if (!filters) {
    return { matched: true, reasons: [] };
  }
  const reasons: string[] = [];
  const checks: Array<{
    readonly ok: boolean;
    readonly label: string;
  }> = [];

  const funding = latestByKind.funding_rate?.value;
  if (filters.minFundingRate !== undefined) {
    const ok = funding !== undefined && cmpDec(funding, filters.minFundingRate) >= 0;
    checks.push({ ok, label: `funding_rate >= ${filters.minFundingRate} (got ${funding ?? "missing"})` });
  }
  if (filters.maxFundingRate !== undefined) {
    const ok = funding !== undefined && cmpDec(funding, filters.maxFundingRate) <= 0;
    checks.push({ ok, label: `funding_rate <= ${filters.maxFundingRate} (got ${funding ?? "missing"})` });
  }
  if (filters.minAbsFundingRate !== undefined) {
    const ok = funding !== undefined && cmpDec(absDec(funding), filters.minAbsFundingRate) >= 0;
    checks.push({ ok, label: `|funding_rate| >= ${filters.minAbsFundingRate} (got ${funding ?? "missing"})` });
  }

  const oi = latestByKind.open_interest_value?.value ?? latestByKind.open_interest?.value;
  if (filters.minOpenInterest !== undefined) {
    const ok = oi !== undefined && cmpDec(oi, filters.minOpenInterest) >= 0;
    checks.push({ ok, label: `open_interest >= ${filters.minOpenInterest} (got ${oi ?? "missing"})` });
  }
  if (filters.maxOpenInterest !== undefined) {
    const ok = oi !== undefined && cmpDec(oi, filters.maxOpenInterest) <= 0;
    checks.push({ ok, label: `open_interest <= ${filters.maxOpenInterest} (got ${oi ?? "missing"})` });
  }

  const premium = latestByKind.premium_index?.value;
  if (filters.minPremiumIndex !== undefined) {
    const ok = premium !== undefined && cmpDec(premium, filters.minPremiumIndex) >= 0;
    checks.push({ ok, label: `premium_index >= ${filters.minPremiumIndex} (got ${premium ?? "missing"})` });
  }
  if (filters.maxPremiumIndex !== undefined) {
    const ok = premium !== undefined && cmpDec(premium, filters.maxPremiumIndex) <= 0;
    checks.push({ ok, label: `premium_index <= ${filters.maxPremiumIndex} (got ${premium ?? "missing"})` });
  }

  const ls =
    latestByKind.top_long_short_position_ratio?.value ??
    latestByKind.global_long_short_ratio?.value;
  if (filters.minTopLongShortRatio !== undefined) {
    const ok = ls !== undefined && cmpDec(ls, filters.minTopLongShortRatio) >= 0;
    checks.push({ ok, label: `long_short_ratio >= ${filters.minTopLongShortRatio} (got ${ls ?? "missing"})` });
  }
  if (filters.maxTopLongShortRatio !== undefined) {
    const ok = ls !== undefined && cmpDec(ls, filters.maxTopLongShortRatio) <= 0;
    checks.push({ ok, label: `long_short_ratio <= ${filters.maxTopLongShortRatio} (got ${ls ?? "missing"})` });
  }

  if (checks.length === 0) {
    return { matched: true, reasons: [] };
  }
  const matched = checks.every((c) => c.ok);
  for (const c of checks) {
    if (c.ok) reasons.push(c.label);
  }
  return { matched, reasons };
}

export async function screenInstrumentsForGateway(
  host: AgentContextHost,
  ctx: GatewayCallerContext,
  rawInput: ScreenInstrumentsInput,
): Promise<ScreenInstrumentsResult> {
  const resource = "research:screener";
  host.authorizeOrThrow(ctx, "research.scan", resource, null, true);

  const parsed = ScreenInstrumentsInputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    host.denyGate(ctx, "research.scan", resource, "BAD_REQUEST", 400, parsed.error.message);
  }
  const input = parsed.data;
  const analysisMode: AnalysisMode = input.analysisMode ?? "LIVE";
  if (analysisMode === "BACKTEST" && input.cutoffTs === undefined) {
    host.denyGate(
      ctx,
      "research.scan",
      resource,
      "BAD_REQUEST",
      400,
      "cutoffTs is required in BACKTEST mode",
    );
  }
  const cutoffTs = input.cutoffTs ?? host.now();
  const timeframe: Timeframe = input.timeframe ?? "1h";
  const lookbackBars = input.lookbackBars ?? DEFAULT_SCREENER_LOOKBACK_BARS;
  const signalLookbackBars = input.signalLookbackBars ?? DEFAULT_SCREENER_SIGNAL_LOOKBACK_BARS;
  const requireAllFilters = input.requireAllFilters ?? true;
  const limit = input.limit ?? DEFAULT_SCREENER_LIMIT;

  let poolLabel: string = input.pool ?? "all";
  let candidateIds: string[] = [];

  if (input.instrumentIds && input.instrumentIds.length > 0) {
    poolLabel = "specified";
    candidateIds = Array.from(new Set(input.instrumentIds));
  } else if (input.pool === "pinned") {
    candidateIds = [...(await host.core.listPinnedCollectors())];
  } else if (input.pool === "archived") {
    const datasets: readonly LocalDatasetSummary[] = host.dataFoundation.listLocalDatasets
      ? await host.dataFoundation.listLocalDatasets()
      : [];
    candidateIds = datasets.map((d) => d.instrumentId);
  } else if (input.pool === "watchlist") {
    if (input.watchlistId) {
      const wl = host.core.getWatchlist(input.watchlistId);
      if (!wl) {
        host.denyGate(
          ctx,
          "research.scan",
          resource,
          "NOT_FOUND",
          404,
          `Watchlist not found: ${input.watchlistId}`,
        );
      }
      candidateIds = [...wl.instrumentIds];
    } else {
      const wls = await host.core.listWatchlists({ includeInactive: false });
      candidateIds = Array.from(new Set(wls.flatMap((w) => w.instrumentIds)));
    }
  } else {
    const datasets: readonly LocalDatasetSummary[] = host.dataFoundation.listLocalDatasets
      ? await host.dataFoundation.listLocalDatasets()
      : [];
    const pinned = await host.core.listPinnedCollectors();
    const combined = new Set<string>([...datasets.map((d) => d.instrumentId), ...pinned]);
    if (combined.size === 0) {
      for (const inst of host.dataFoundation.instruments.list({ activeOnly: true })) {
        combined.add(inst.instrumentId);
      }
    }
    candidateIds = Array.from(combined);
  }

  const candidates: Instrument[] = [];
  for (const id of candidateIds) {
    const inst = host.dataFoundation.instruments.get(id);
    if (!inst) continue;
    if (input.venue && inst.venue !== input.venue) continue;
    if (input.contractType && inst.contractType !== input.contractType) continue;
    candidates.push(inst);
    if (candidates.length >= MAX_SCREENER_CANDIDATES) break;
  }

  const hasSignalCriteria =
    (input.signalNames !== undefined && input.signalNames.length > 0) ||
    input.signalDirection !== undefined;
  const hasStructureCriteria =
    input.structureKinds !== undefined && input.structureKinds.length > 0;
  const hasDerivCriteria =
    input.derivativeFilters !== undefined &&
    Object.values(input.derivativeFilters).some((v) => v !== undefined);
  const needPlugins =
    (input.pluginIds !== undefined && input.pluginIds.length > 0) ||
    hasSignalCriteria ||
    hasStructureCriteria ||
    (!hasDerivCriteria && host.core.registry.list().length > 0);
  const needDerivatives = hasDerivCriteria || needPlugins;

  const matches: Array<ScreenerMatchItem & { readonly latestMatchTs: number }> = [];
  const coverageGaps: ScreenerCoverageGap[] = [];

  for (const inst of candidates) {
    const view = await host.dataFoundation.queryPit({
      instrumentId: inst.instrumentId,
      timeframe,
      cutoffTs,
      limitBars: lookbackBars,
      includeDerivatives: needDerivatives,
      ...(analysisMode === "BACKTEST" ? { strictCutoff: true } : {}),
    });

    const bars =
      analysisMode === "BACKTEST"
        ? view.bars.filter((b) => b.tsAvailable <= cutoffTs)
        : view.bars;
    const derivatives =
      analysisMode === "BACKTEST"
        ? view.derivatives.filter((d) => d.tsAvailable <= cutoffTs)
        : view.derivatives;

    const localCoverage = await resolveLocalCoverage(
      host.dataFoundation,
      inst,
      timeframe,
      bars,
      analysisMode,
      cutoffTs,
    );
    const covReport = buildCoverageReport({
      instrument: inst,
      timeframe,
      analysisMode,
      localCoverage,
      returnedBars: bars,
      effectiveEndTs: cutoffTs,
      limitBars: lookbackBars,
    });

    if (bars.length === 0) {
      coverageGaps.push({
        instrumentId: inst.instrumentId,
        status: "MISSING",
        missingRanges: covReport.missingRanges,
        message: covReport.message,
      });
      continue;
    }
    if (covReport.status === "PARTIAL") {
      coverageGaps.push({
        instrumentId: inst.instrumentId,
        status: "PARTIAL",
        missingRanges: covReport.missingRanges,
        message: covReport.message,
      });
    }

    const signalMinBarTs = bars[Math.max(0, bars.length - signalLookbackBars)]!.tsEvent;
    let recentSignals: EmittedPluginSignal[] = [];
    let recentStructures: ChartOverlay[] = [];
    const latestBar = bars[bars.length - 1] ?? null;
    let effectiveCutoffTs = latestBar
      ? Math.min(
          cutoffTs,
          Math.max(
            barCloseTs(latestBar.tsEvent, timeframe),
            latestBar.sourceTsAvailable ?? 0,
            latestBar.tsAvailable,
          ),
        )
      : cutoffTs;
    const signalLookbackCutoffs: Array<{
      readonly barTsEvent: number;
      readonly effectiveCutoffTs: number;
    }> = [];

    if (needPlugins) {
      const projection = await host.core.computeChartState(
        inst.instrumentId,
        timeframe,
        cutoffTs,
        {
          limitBars: lookbackBars,
          includeDerivatives: true,
          persistOverlays: false,
          strictCutoff: analysisMode === "BACKTEST",
          ...(input.pluginIds && input.pluginIds.length > 0
            ? { pluginIds: input.pluginIds }
            : {}),
        },
      );
      effectiveCutoffTs = projection.cutoffTs;

      const filterMatchesSignal = (s: EmittedPluginSignal): boolean => {
        if (s.signal.tsEvent < signalMinBarTs || s.signal.tsEvent > cutoffTs) {
          return false;
        }
        if (
          input.signalNames &&
          input.signalNames.length > 0 &&
          !input.signalNames.includes(s.signal.signalName)
        ) {
          return false;
        }
        if (input.signalDirection && s.signal.direction !== input.signalDirection) {
          return false;
        }
        return true;
      };

      const seenSignalKeys = new Set<string>();
      const pushSignal = (s: EmittedPluginSignal): void => {
        if (!filterMatchesSignal(s)) return;
        const key = `${s.pluginId}|${s.instanceId ?? ""}|${s.signal.signalName}|${s.signal.direction}|${s.signal.tsEvent}`;
        if (seenSignalKeys.has(key)) return;
        seenSignalKeys.add(key);
        recentSignals.push(s);
      };

      for (const s of projection.signals) {
        pushSignal(s);
      }

      if (signalLookbackBars > 1 && bars.length > 1) {
        const requestedPluginIds =
          input.pluginIds && input.pluginIds.length > 0 ? new Set(input.pluginIds) : null;
        const pluginConfigs = host.core.listPluginConfigs
          ? await host.core.listPluginConfigs()
          : [];
        const disabledPluginIds = new Set<string>(
          pluginConfigs.filter((c) => c.enabled === false).map((c) => c.pluginId),
        );
        const endBarPluginsToBackstep = host.core.registry
          .list()
          .map((p) => p.manifest.id)
          .filter(
            (id) =>
              END_BAR_ONLY_SIGNAL_PLUGIN_IDS.has(id) &&
              (requestedPluginIds === null || requestedPluginIds.has(id)) &&
              (requestedPluginIds !== null || !disabledPluginIds.has(id)),
          );
        if (endBarPluginsToBackstep.length > 0) {
          const startIdx = Math.max(0, bars.length - signalLookbackBars);
          for (let idx = startIdx; idx < bars.length - 1; idx += 1) {
            const stepBar = bars[idx]!;
            const stepCutoffTs = Math.min(
              cutoffTs,
              Math.max(
                barCloseTs(stepBar.tsEvent, timeframe),
                stepBar.sourceTsAvailable ?? 0,
                stepBar.tsAvailable,
              ),
            );
            const stepProjection = await host.core.computeChartState(
              inst.instrumentId,
              timeframe,
              stepCutoffTs,
              {
                limitBars: lookbackBars,
                includeDerivatives: true,
                persistOverlays: false,
                strictCutoff: true,
                includeClimate: false,
                pluginIds: endBarPluginsToBackstep,
              },
            );
            if (stepProjection.cutoffTs > cutoffTs) {
              continue;
            }
            signalLookbackCutoffs.push({
              barTsEvent: stepBar.tsEvent,
              effectiveCutoffTs: stepProjection.cutoffTs,
            });
            for (const s of stepProjection.signals) {
              // Verify end-bar identity so missing stepBar cannot alias an earlier bar's signal.
              if (s.signal.tsEvent === stepBar.tsEvent) {
                pushSignal(s);
              }
            }
          }
          recentSignals.sort((a, b) => a.signal.tsEvent - b.signal.tsEvent);
        }
      }

      recentStructures = projection.overlays.filter((ov) => {
        if (input.structureKinds && input.structureKinds.length > 0 && !input.structureKinds.includes(ov.kind)) {
          return false;
        }
        return true;
      });
    }

    const liveDerivs =
      analysisMode === "LIVE" && derivatives.length === 0 && host.dataFoundation.getLatestDerivatives
        ? host.dataFoundation.getLatestDerivatives(inst.instrumentId)
        : null;
    const derivativesSummary = summarizeDerivatives(
      derivatives,
      liveDerivs,
      analysisMode,
      cutoffTs,
    );
    const derivCheck = evaluateDerivativeFilters(
      derivativesSummary.latestByKind,
      input.derivativeFilters,
    );

    const signalCriterionOk = !hasSignalCriteria || recentSignals.length > 0;
    const structureCriterionOk = !hasStructureCriteria || recentStructures.length > 0;
    const derivCriterionOk = !hasDerivCriteria || derivCheck.matched;

    const criteriaPassed = requireAllFilters
      ? signalCriterionOk && structureCriterionOk && derivCriterionOk
      : (hasSignalCriteria && recentSignals.length > 0) ||
        (hasStructureCriteria && recentStructures.length > 0) ||
        (hasDerivCriteria && derivCheck.matched) ||
        (!hasSignalCriteria && !hasStructureCriteria && !hasDerivCriteria);

    if (!criteriaPassed) {
      continue;
    }

    const matchReasons: string[] = [
      ...recentSignals.map((s) => `signal:${s.pluginId}:${s.signal.signalName}(${s.signal.direction})`),
      ...recentStructures.map((ov) => `structure:${ov.kind}:${ov.title}`),
      ...derivCheck.reasons,
    ];

    const latestSigTs = recentSignals.reduce(
      (maxTs, s) => Math.max(maxTs, s.signal.tsEvent),
      0,
    );
    const latestMatchTs = latestSigTs || (latestBar?.tsEvent ?? 0);
    const freshnessBonus =
      latestSigTs > 0 && latestBar && latestSigTs === latestBar.tsEvent ? 5 : 0;
    const score =
      recentSignals.length * 10 +
      recentStructures.length * 4 +
      derivCheck.reasons.length * 5 +
      freshnessBonus;

    const matchNotice = resolveExternalAgentDataHealthNotice(host, ctx, inst.instrumentId);

    matches.push({
      instrumentId: inst.instrumentId,
      venue: inst.venue,
      contractType: inst.contractType,
      score,
      latestBar,
      effectiveCutoffTs,
      ...(signalLookbackCutoffs.length > 0 ? { signalLookbackCutoffs } : {}),
      matchedSignals: recentSignals,
      matchedStructures: recentStructures,
      derivativesSummary,
      matchReasons,
      coverageStatus: covReport.status,
      ...(matchNotice !== undefined ? { dataHealthNotice: matchNotice } : {}),
      latestMatchTs,
    });
  }

  matches.sort(
    (a, b) =>
      b.score - a.score ||
      b.latestMatchTs - a.latestMatchTs ||
      a.instrumentId.localeCompare(b.instrumentId),
  );

  const trimmed: ScreenerMatchItem[] = matches
    .slice(0, limit)
    .map(({ latestMatchTs: _ignored, ...rest }) => rest);

  const degradedMatches = trimmed.filter((item) => item.dataHealthNotice !== undefined);
  let screenerHealthNotice: string | undefined;
  if (ctx.principal === "EXTERNAL_AGENT") {
    if (degradedMatches.length === 1) {
      const only = degradedMatches[0]!;
      screenerHealthNotice = `${only.instrumentId}: ${only.dataHealthNotice}`;
    } else if (degradedMatches.length > 1) {
      const preview = degradedMatches
        .slice(0, 3)
        .map((item) => `${item.instrumentId} (${item.dataHealthNotice})`)
        .join("; ");
      screenerHealthNotice = `${degradedMatches.length} matched instruments degraded: ${preview}`;
    } else if (input.instrumentIds && input.instrumentIds.length > 0) {
      const degradedExplicit: Array<{ readonly id: string; readonly notice: string }> = [];
      for (const id of input.instrumentIds) {
        const notice = resolveExternalAgentDataHealthNotice(host, ctx, id);
        if (notice !== undefined) {
          degradedExplicit.push({ id, notice });
        }
      }
      if (degradedExplicit.length === 1) {
        screenerHealthNotice = `${degradedExplicit[0]!.id}: ${degradedExplicit[0]!.notice}`;
      } else if (degradedExplicit.length > 1) {
        const preview = degradedExplicit
          .slice(0, 3)
          .map((item) => `${item.id} (${item.notice})`)
          .join("; ");
        screenerHealthNotice = `${degradedExplicit.length} requested instruments degraded: ${preview}`;
      }
    }
  }

  host.recordAudit(
    ctx,
    "research.scan",
    resource,
    "ALLOW",
    `Screened ${candidates.length} instrument(s) [${analysisMode}, tf=${timeframe}, matches=${trimmed.length}, gaps=${coverageGaps.length}]`,
  );

  return {
    analysisMode,
    cutoffTs,
    timeframe,
    pool: poolLabel,
    evaluatedCount: candidates.length,
    matchedCount: trimmed.length,
    matches: trimmed,
    coverageGaps,
    ...(screenerHealthNotice !== undefined ? { dataHealthNotice: screenerHealthNotice } : {}),
  };
}
