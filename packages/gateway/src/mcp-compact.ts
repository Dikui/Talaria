import { z } from "zod";
import type {
  AnalysisConclusion,
  AnalysisConclusionPage,
  DerivativeRecord,
  EvidenceSnapshot,
  MarketBriefing,
  SystemAnomalyRecord,
  SystemHealthSummary,
  SystemTradingMode,
} from "@talaria/types";
import type { AggregatedContextResult, QueryMarketDataResult } from "./agent-context-service.js";

export const McpDetailModeSchema = z.enum(["full", "compact"]);
export type McpDetailMode = z.infer<typeof McpDetailModeSchema>;

export interface CompactSystemHealthResult {
  readonly tradingMode: SystemTradingMode;
  readonly summary: SystemHealthSummary;
  readonly anomalies: readonly SystemAnomalyRecord[];
  readonly anomaliesTruncatedFrom?: number;
  readonly instrumentHealth?: unknown;
}

export interface CompactSnapshotResult {
  readonly snapshotId: string;
  readonly instrumentId: string;
  readonly timeframe: EvidenceSnapshot["timeframe"];
  readonly cutoffTs: number;
  readonly createdTs: number;
  readonly reason: EvidenceSnapshot["reason"];
  readonly sha256: string;
  readonly barCount: number;
  readonly derivativeCount: number;
  readonly operation: "freeze" | "read";
  readonly barsOmittedCount: number;
  readonly derivativesOmittedCount: number;
  readonly pluginContextCount: number;
  readonly pluginContext?: EvidenceSnapshot["pluginContext"];
}

export interface CompactQueryMarketDataResult extends QueryMarketDataResult {
  readonly barsTruncatedFrom?: number;
  readonly derivativesTruncatedFrom?: number;
}

export interface CompactActivePluginItem {
  readonly id?: string;
  readonly kind?: string;
  readonly displayName?: string;
}

export interface CompactActivePluginsSummary {
  readonly totalRegistered: number;
  readonly classicCount: number;
  readonly corePlugins: readonly CompactActivePluginItem[];
}

export interface CompactAggregatedContextOptions {
  readonly maxBars?: number;
  readonly maxSeriesPoints?: number;
  readonly maxSignals?: number;
  readonly maxSeriesMetaChars?: number;
}

export interface CompactAggregatedContextPlugins extends Pick<AggregatedContextResult["plugins"],
  "climateSummary" | "marketDataSeries" | "aggregatedSignals"> {
  readonly source: AggregatedContextResult["plugins"]["source"];
  readonly parameterSource?: AggregatedContextResult["plugins"]["parameterSource"];
  readonly marketDataPointsTruncatedFrom?: number;
  readonly aggregatedSignalsTruncatedFrom?: number;
  readonly activePluginsSummary: CompactActivePluginsSummary;
  readonly seriesByPlugin: AggregatedContextResult["plugins"]["seriesByPlugin"];
  readonly seriesTruncatedFromByPlugin?: Readonly<Record<string, number>>;
  readonly seriesMetaByPlugin?: AggregatedContextResult["plugins"]["seriesMetaByPlugin"];
  readonly seriesMetaByPluginOmitted?: true;
  readonly instances?: AggregatedContextResult["plugins"]["instances"];
  readonly seriesByInstance?: AggregatedContextResult["plugins"]["seriesByInstance"];
  readonly seriesTruncatedFromByInstance?: Readonly<Record<string, number>>;
  readonly seriesMetaByInstance?: AggregatedContextResult["plugins"]["seriesMetaByInstance"];
  readonly seriesMetaByInstanceOmitted?: true;
  readonly overlays: AggregatedContextResult["plugins"]["overlays"];
  readonly signals: AggregatedContextResult["plugins"]["signals"];
  readonly signalsTruncatedFrom?: number;
  readonly warnings?: AggregatedContextResult["plugins"]["warnings"];
}

export interface CompactAggregatedContextResult extends Omit<AggregatedContextResult, "plugins"> {
  readonly barsTruncatedFrom?: number;
  readonly plugins: CompactAggregatedContextPlugins;
}

export interface CompactMarketBriefing extends Omit<MarketBriefing, "rationale" | "evidenceRefs"> {
  readonly rationale?: string;
  readonly rationaleTruncated?: true;
  readonly evidenceRefs: readonly string[];
  readonly evidenceRefsTruncatedFrom?: number;
}

export interface CompactAnalysisConclusion extends Omit<AnalysisConclusion, "rationale"> {
  readonly rationale?: string;
  readonly rationaleTruncated?: true;
}

export interface CompactAnalysisConclusionPage {
  readonly items: readonly CompactAnalysisConclusion[];
  readonly nextCursor: number | null;
  readonly totalCount: number;
  readonly limitCappedFrom?: number;
}

const DEFAULT_MAX_ANOMALIES = 20;
const DEFAULT_MAX_QUERY_BARS = 200;
const DEFAULT_MAX_QUERY_DERIVATIVES = 20;
const DEFAULT_MAX_CONTEXT_BARS = 60;
const DEFAULT_MAX_SERIES_POINTS = 30;
const DEFAULT_MAX_SIGNALS = 30;
const DEFAULT_MAX_SERIES_META_CHARS = 4_000;
const DEFAULT_MAX_RATIONALE_CHARS = 600;
const DEFAULT_MAX_BRIEFING_EVIDENCE_REFS = 8;

function truncateRationale(
  rationale: string | undefined,
  maxChars = DEFAULT_MAX_RATIONALE_CHARS,
): { readonly rationale?: string; readonly rationaleTruncated?: true } {
  if (rationale === undefined) return {};
  if (rationale.length <= maxChars) return { rationale };
  return {
    rationale: `${rationale.slice(0, maxChars)}…`,
    rationaleTruncated: true,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Compacts get_system_health output while preserving tradingMode, summary, and instrumentHealth. */
export function compactSystemHealthResult(
  result: {
    readonly tradingMode: SystemTradingMode;
    readonly summary: SystemHealthSummary;
    readonly anomalies: readonly SystemAnomalyRecord[];
    readonly instrumentHealth?: unknown;
  },
  maxAnomalies = DEFAULT_MAX_ANOMALIES,
): CompactSystemHealthResult {
  const limit = Math.max(1, Math.trunc(maxAnomalies));
  const truncated = result.anomalies.length > limit;
  return {
    tradingMode: result.tradingMode,
    summary: result.summary,
    anomalies: truncated ? result.anomalies.slice(0, limit) : result.anomalies,
    ...(truncated ? { anomaliesTruncatedFrom: result.anomalies.length } : {}),
    ...(result.instrumentHealth !== undefined ? { instrumentHealth: result.instrumentHealth } : {}),
  };
}

/** Compacts freeze_or_get_snapshot output, reading real view array lengths and preserving pluginContext on read. */
export function compactSnapshotResult(
  snapshot: Omit<EvidenceSnapshot, "view"> & {
    readonly view?: {
      readonly bars?: readonly unknown[];
      readonly derivatives?: readonly unknown[];
    };
  },
  operation: "freeze" | "read",
): CompactSnapshotResult {
  const viewBarsCount = Array.isArray(snapshot.view?.bars) ? snapshot.view.bars.length : undefined;
  const viewDerivativesCount = Array.isArray(snapshot.view?.derivatives)
    ? snapshot.view.derivatives.length
    : undefined;
  const pluginContext = snapshot.pluginContext;
  return {
    snapshotId: snapshot.snapshotId,
    instrumentId: snapshot.instrumentId,
    timeframe: snapshot.timeframe,
    cutoffTs: snapshot.cutoffTs,
    createdTs: snapshot.createdTs,
    reason: snapshot.reason,
    sha256: snapshot.sha256,
    barCount: snapshot.barCount,
    derivativeCount: snapshot.derivativeCount,
    operation,
    barsOmittedCount: viewBarsCount ?? snapshot.barCount,
    derivativesOmittedCount: viewDerivativesCount ?? snapshot.derivativeCount,
    pluginContextCount: Array.isArray(pluginContext) ? pluginContext.length : 0,
    ...(operation === "read" && pluginContext !== undefined ? { pluginContext } : {}),
  };
}

/** Compacts query_market_data while keeping derivatives as a DerivativeRecord[] array. */
export function compactQueryMarketDataResult(
  result: QueryMarketDataResult,
  maxBars = DEFAULT_MAX_QUERY_BARS,
  maxDerivatives = DEFAULT_MAX_QUERY_DERIVATIVES,
): CompactQueryMarketDataResult {
  const barCap = Math.max(1, Math.trunc(maxBars));
  const derivCap = Math.max(1, Math.trunc(maxDerivatives));
  const barsTruncated = result.bars.length > barCap;
  const bars = barsTruncated ? result.bars.slice(-barCap) : result.bars;

  let derivatives = result.derivatives;
  let derivativesTruncatedFrom: number | undefined;
  if (result.derivatives.length > derivCap) {
    derivativesTruncatedFrom = result.derivatives.length;
    const latestByKind = new Map<string, DerivativeRecord>();
    for (const item of result.derivatives) {
      const prev = latestByKind.get(item.kind);
      if (!prev || item.tsEvent >= prev.tsEvent) {
        latestByKind.set(item.kind, item);
      }
    }
    derivatives = Array.from(latestByKind.values()).sort(
      (a, b) => a.tsEvent - b.tsEvent || a.kind.localeCompare(b.kind),
    );
  }

  return {
    ...result,
    bars,
    derivatives,
    ...(barsTruncated ? { barsTruncatedFrom: result.bars.length } : {}),
    ...(derivativesTruncatedFrom !== undefined ? { derivativesTruncatedFrom } : {}),
  };
}

function compactSeriesRecord<T>(
  seriesMap: Readonly<Record<string, readonly T[]>>,
  maxPoints: number,
): {
  readonly series: Readonly<Record<string, readonly T[]>>;
  readonly truncatedFrom?: Readonly<Record<string, number>>;
} {
  const next: Record<string, readonly T[]> = {};
  const truncatedFrom: Record<string, number> = {};
  let anyTruncated = false;
  for (const [key, points] of Object.entries(seriesMap)) {
    if (points.length > maxPoints) {
      next[key] = points.slice(-maxPoints);
      truncatedFrom[key] = points.length;
      anyTruncated = true;
    } else {
      next[key] = points;
    }
  }
  return {
    series: next,
    ...(anyTruncated ? { truncatedFrom } : {}),
  };
}

/** Compacts get_aggregated_context output while keeping tail series points, coverage, annotations, and derivativesSummary. */
export function compactAggregatedContextResult(
  result: AggregatedContextResult,
  opts?: CompactAggregatedContextOptions,
): CompactAggregatedContextResult {
  const maxBars = Math.max(1, Math.trunc(opts?.maxBars ?? DEFAULT_MAX_CONTEXT_BARS));
  const maxSeriesPoints = Math.max(1, Math.trunc(opts?.maxSeriesPoints ?? DEFAULT_MAX_SERIES_POINTS));
  const maxSignals = Math.max(1, Math.trunc(opts?.maxSignals ?? DEFAULT_MAX_SIGNALS));
  const maxSeriesMetaChars = Math.max(
    1,
    Math.trunc(opts?.maxSeriesMetaChars ?? DEFAULT_MAX_SERIES_META_CHARS),
  );

  const barsTruncated = result.bars.length > maxBars;
  const bars = barsTruncated ? result.bars.slice(-maxBars) : result.bars;

  const totalRegistered = result.plugins.activePlugins.length;
  let classicCount = 0;
  const corePlugins: CompactActivePluginItem[] = [];
  for (const entry of result.plugins.activePlugins) {
    const rawEntry = entry as unknown;
    const obj = isPlainRecord(rawEntry) ? rawEntry : {};
    const manifest = isPlainRecord(obj.manifest) ? obj.manifest : obj;
    const isClassic = Boolean(manifest.classic ?? obj.classic);
    if (isClassic) {
      classicCount += 1;
      continue;
    }
    const id = typeof manifest.id === "string"
      ? manifest.id
      : typeof obj.pluginId === "string"
        ? obj.pluginId
        : typeof obj.id === "string"
          ? obj.id
          : undefined;
    const kind = typeof manifest.kind === "string"
      ? manifest.kind
      : typeof obj.kind === "string"
        ? obj.kind
        : undefined;
    const displayName = typeof manifest.displayName === "string"
      ? manifest.displayName
      : typeof obj.displayName === "string"
        ? obj.displayName
        : undefined;
    corePlugins.push({
      ...(id !== undefined ? { id } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
    });
  }

  const byPlugin = compactSeriesRecord(result.plugins.seriesByPlugin, maxSeriesPoints);
  const byInstance =
    result.plugins.seriesByInstance !== undefined
      ? compactSeriesRecord(result.plugins.seriesByInstance, maxSeriesPoints)
      : undefined;

  const signalsTruncated = result.plugins.signals.length > maxSignals;
  const signals = signalsTruncated
    ? result.plugins.signals.slice(-maxSignals)
    : result.plugins.signals;

  const omitSeriesMetaByPlugin =
    JSON.stringify(result.plugins.seriesMetaByPlugin).length > maxSeriesMetaChars;
  const omitSeriesMetaByInstance =
    result.plugins.seriesMetaByInstance !== undefined &&
    JSON.stringify(result.plugins.seriesMetaByInstance).length > maxSeriesMetaChars;

  return {
    instrument: result.instrument,
    timeframe: result.timeframe,
    analysisMode: result.analysisMode,
    cutoffTs: result.cutoffTs,
    anchorTs: result.anchorTs,
    truncatedToCutoff: result.truncatedToCutoff,
    wakeup: result.wakeup,
    snapshot: result.snapshot,
    bars,
    ...(barsTruncated ? { barsTruncatedFrom: result.bars.length } : {}),
    anchorBar: result.anchorBar,
    coverage: result.coverage,
    plugins: {
      source: result.plugins.source,
      climateSummary: result.plugins.climateSummary,
      ...(result.plugins.marketDataSeries && {
        marketDataSeries: { ...result.plugins.marketDataSeries, points: result.plugins.marketDataSeries.points.slice(-maxSeriesPoints) },
        ...(result.plugins.marketDataSeries.points.length > maxSeriesPoints &&
          { marketDataPointsTruncatedFrom: result.plugins.marketDataSeries.points.length }),
      }),
      ...(result.plugins.aggregatedSignals && {
        aggregatedSignals: result.plugins.aggregatedSignals.slice(-maxSignals),
        ...(result.plugins.aggregatedSignals.length > maxSignals &&
          { aggregatedSignalsTruncatedFrom: result.plugins.aggregatedSignals.length }),
      }),
      ...(result.plugins.parameterSource !== undefined
        ? { parameterSource: result.plugins.parameterSource }
        : {}),
      activePluginsSummary: {
        totalRegistered,
        classicCount,
        corePlugins,
      },
      seriesByPlugin: byPlugin.series,
      ...(byPlugin.truncatedFrom !== undefined
        ? { seriesTruncatedFromByPlugin: byPlugin.truncatedFrom }
        : {}),
      ...(omitSeriesMetaByPlugin
        ? { seriesMetaByPluginOmitted: true as const }
        : { seriesMetaByPlugin: result.plugins.seriesMetaByPlugin }),
      ...(result.plugins.instances !== undefined ? { instances: result.plugins.instances } : {}),
      ...(byInstance !== undefined
        ? {
            seriesByInstance: byInstance.series,
            ...(byInstance.truncatedFrom !== undefined
              ? { seriesTruncatedFromByInstance: byInstance.truncatedFrom }
              : {}),
          }
        : {}),
      ...(result.plugins.seriesMetaByInstance !== undefined
        ? omitSeriesMetaByInstance
          ? { seriesMetaByInstanceOmitted: true as const }
          : { seriesMetaByInstance: result.plugins.seriesMetaByInstance }
        : {}),
      overlays: result.plugins.overlays,
      signals,
      ...(signalsTruncated ? { signalsTruncatedFrom: result.plugins.signals.length } : {}),
      ...(result.plugins.warnings !== undefined ? { warnings: result.plugins.warnings } : {}),
    },
    annotations: result.annotations,
    derivativesSummary: result.derivativesSummary,
    ...(result.dataHealthNotice !== undefined ? { dataHealthNotice: result.dataHealthNotice } : {}),
  };
}

/** Compacts list_briefings while preserving the MarketBriefing[] array contract. */
export function compactBriefingsResult(
  briefings: readonly MarketBriefing[],
): CompactMarketBriefing[] {
  return briefings.map((briefing) => {
    const {
      decisionTrace: _omitDecisionTrace,
      rationale,
      evidenceRefs,
      ...rest
    } = briefing as MarketBriefing & { readonly decisionTrace?: unknown };
    const refsTruncated = evidenceRefs.length > DEFAULT_MAX_BRIEFING_EVIDENCE_REFS;
    return {
      ...rest,
      ...truncateRationale(rationale),
      evidenceRefs: refsTruncated
        ? evidenceRefs.slice(0, DEFAULT_MAX_BRIEFING_EVIDENCE_REFS)
        : evidenceRefs,
      ...(refsTruncated ? { evidenceRefsTruncatedFrom: evidenceRefs.length } : {}),
    };
  });
}

/** Compacts list_analysis_conclusions while preserving cursor pagination integrity. */
export function compactAnalysisConclusionsResult(
  page: AnalysisConclusionPage,
  requestedLimit?: number,
): CompactAnalysisConclusionPage {
  const limitCapped = requestedLimit !== undefined && requestedLimit > 20;
  return {
    items: page.items.map((item) => {
      const { rationale, ...rest } = item;
      return {
        ...rest,
        ...truncateRationale(rationale),
      };
    }),
    nextCursor: page.nextCursor,
    totalCount: page.totalCount,
    ...(limitCapped ? { limitCappedFrom: requestedLimit } : {}),
  };
}
