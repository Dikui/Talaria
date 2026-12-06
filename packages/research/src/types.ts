import type {
  ChartOverlayKind,
  DataFoundationPort,
  DecimalStr,
  ResearchCoverageWarning,
  Timeframe,
} from "@talaria/types";
import type { PluginRegistry } from "@talaria/core";
import type { PluginKind } from "@talaria/plugin-sdk";

export interface ResearchScannerOptions {
  readonly dataDir?: string;
  readonly dataFoundation?: DataFoundationPort;
  readonly pluginsDir?: string;
  readonly registry?: PluginRegistry;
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
  readonly horizonBars?: number;
  readonly warmupBars?: number;
  readonly touchTolerancePct?: DecimalStr;
  readonly referenceTs?: number;
}

export interface ScanHitRecord {
  readonly hitId: string;
  readonly pluginId: string;
  readonly pluginKind: PluginKind;
  readonly hitKind: "structure" | "signal";
  readonly key: string;
  readonly title: string;
  readonly direction: "bullish" | "bearish" | "neutral";
  readonly structureKind?: ChartOverlayKind;
  readonly activationTs: number;
  readonly activationAvailableTs: number;
  readonly referencePrice: DecimalStr;
  readonly touched: boolean;
  readonly bounced: boolean;
  readonly broken: boolean;
  readonly touchTs?: number;
  readonly resolutionTs?: number;
  readonly evaluatedForwardBars: number;
  readonly mfePct: DecimalStr;
  readonly maePct: DecimalStr;
}

export interface ReactionMetricsSummary {
  readonly totalEvents: number;
  readonly evaluatedCount: number;
  readonly touches: number;
  readonly bounces: number;
  readonly breaks: number;
  readonly touchRate: DecimalStr;
  readonly bounceRate: DecimalStr;
  readonly breakRate: DecimalStr;
  readonly meanMfePct: DecimalStr;
  readonly medianMfePct: DecimalStr;
  readonly meanMaePct: DecimalStr;
  readonly medianMaePct: DecimalStr;
}

export interface PluginScanBreakdown {
  readonly pluginId: string;
  readonly pluginKind: PluginKind;
  readonly barsEvaluated: number;
  readonly summary: ReactionMetricsSummary;
}

export interface HistoricalScanReport {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly startTs: number;
  readonly endTs: number;
  readonly barsScanned: number;
  readonly horizonBars: number;
  readonly warmupBars: number;
  readonly touchTolerancePct: DecimalStr;
  readonly summary: ReactionMetricsSummary;
  readonly byPlugin: Readonly<Record<string, PluginScanBreakdown>>;
  readonly hits: readonly ScanHitRecord[];
  readonly warnings: readonly ResearchCoverageWarning[];
  readonly truncated?: boolean;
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
