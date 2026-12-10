import type {
  DataFoundationPort,
  DecimalStr,
  HealthReporter,
  HistoricalScanReport,
  IndicatorAlertCondition,
  PluginScanBreakdown,
  ReactionMetricsSummary,
  ScanHitRecord,
  Timeframe,
} from "@talaria/types";
import type { PluginRegistry } from "@talaria/core";

export type {
  HistoricalScanReport,
  PluginScanBreakdown,
  ReactionMetricsSummary,
  ScanHitRecord,
};

export interface ResearchScannerOptions {
  readonly dataDir?: string;
  readonly dataFoundation?: DataFoundationPort;
  readonly pluginsDir?: string;
  readonly registry?: PluginRegistry;
  readonly includeClassicIndicators?: boolean;
  readonly healthReporter?: HealthReporter;
  readonly now?: () => number;
  readonly discoveryPageSize?: number;
  readonly maxDiscoveryBars?: number;
}

export interface ResearchScanProgress {
  readonly barsProcessed: number;
  readonly totalBars: number;
}

export interface ResearchScanExecutionOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: ResearchScanProgress) => void;
}

export interface HistoricalScanRequest {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly startTs: number;
  readonly endTs: number;
  readonly pluginIds?: readonly string[];
  readonly pluginParams?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly indicatorConditions?: readonly IndicatorAlertCondition[];
  readonly horizonBars?: number;
  readonly warmupBars?: number;
  readonly touchTolerancePct?: DecimalStr;
  readonly referenceTs?: number;
}

export interface LookAheadAuditRequest {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly cutoffTimestamps?: readonly number[];
  readonly sampleCount?: number;
  readonly pluginIds?: readonly string[];
  readonly pluginParams?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly warmupBars?: number;
}

export interface FutureAppendInvarianceRequest {
  readonly pastDataFoundation: DataFoundationPort;
  readonly extendedDataFoundation: DataFoundationPort;
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly cutoffTimestamps: readonly number[];
  readonly pluginIds?: readonly string[];
  readonly pluginParams?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly warmupBars?: number;
  readonly includeClassicIndicators?: boolean;
}

export interface LookAheadMismatch {
  readonly cutoffTs: number;
  readonly pluginId: string;
  readonly reason: string;
  readonly expectedHash?: string;
  readonly actualHash?: string;
  readonly detail?: string;
}

export interface LookAheadAuditReport {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly passed: boolean;
  readonly checkedCutoffs: readonly number[];
  readonly checkedPlugins: readonly string[];
  readonly mismatches: readonly LookAheadMismatch[];
}
