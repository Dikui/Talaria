import type { AlertRule, AlertRuleStatus, AlertTriggerEvent } from "./alert.js";
import type { DecimalStr } from "./decimal.js";
import type { CoreEventStream } from "./events.js";
import type {
  ApprovedExecutionPlan,
  ExecutionFill,
  ExecutionIntervention,
  ExecutionInterventionReceipt,
  ExecutionOrder,
  LedgerTransfer,
  PositionRound,
  ReconciliationReport,
  RiskVerdict,
  SizingDecision,
  SizingPreviewRequest,
  SubAccountConfig,
  SubAccountSummary,
  TradeJournalEntry,
  TradeJournalSummary,
} from "./execution.js";
import type {
  Principal,
  SystemTradingMode,
  SystemTradingModeInterval,
  SystemTradingModeIntervalQuery,
  SystemTradingModeTransition,
} from "./gateway.js";
import type {
  ArchivePromotionReason,
  BarRecord,
  ClearViewingCacheResult,
  ContractType,
  CreateDownloadJobInput,
  DeleteArchivedDatasetResult,
  DerivativeKind,
  DerivativeRecord,
  DownloadJob,
  FeedStreamStatus,
  HistoricalRangeDataset,
  HistoricalRangeQueryOptions,
  IncrementalSyncResult,
  Instrument,
  InstrumentCatalog,
  LocalDatasetSummary,
  LocalTimeframeCoverage,
  MarketTickEvent,
  SyncLocalDatasetsInput,
  Timeframe,
  VenueDataCapability,
  VenueDescriptor,
  ViewingCacheStats,
} from "./market.js";
import type { ChartOverlay, MarketBriefing, OutputSource, PluginConfig } from "./overlay.js";
import type { MarketTickerSnapshot } from "./scanner.js";
import type { ObservationWatchlist } from "./watchlist.js";
import type {
  EvidenceSnapshot,
  IndependentMarketQuote,
  ListEvidenceSnapshotsFilter,
  PitQueryOptions,
  PluginInstanceDescriptor,
  PointInTimeView,
  SnapshotPluginContextEntry,
  SnapshotReason,
} from "./pit.js";

export interface FreezeEvidenceSnapshotOptions {
  readonly pluginContext?: readonly SnapshotPluginContextEntry[];
  readonly pluginInstances?: readonly PluginInstanceDescriptor[];
  readonly instanceParams?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly evaluatedView?: PointInTimeView;
  readonly extraTimeframeBars?: Readonly<Partial<Record<Timeframe, readonly BarRecord[]>>>;
  readonly frozenExtraTimeframes?: readonly Timeframe[];
  readonly pairedSpotInstrumentId?: string;
  readonly pairedSpotBars?: readonly BarRecord[];
}

export interface MarketDataRefreshResult {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly barsIngested: number;
  readonly gapsHealed: number;
  readonly remainingGaps: number;
  readonly reconnectedStream: boolean;
  readonly degraded: boolean;
}

export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener?(
    type: "abort",
    listener: () => void,
    options?: { readonly once?: boolean },
  ): void;
  removeEventListener?(type: "abort", listener: () => void): void;
}

export interface RealtimeSubscriptionOptions {
  readonly persistTarget?: "auto" | "viewing";
  readonly healPreSubscriptionGap?: boolean;
  readonly healDerivatives?: boolean;
  readonly signal?: AbortSignalLike;
  readonly onTickBuffered?: (tick: MarketTickEvent) => void;
  readonly onTickDiscarded?: (tick: MarketTickEvent) => void;
}

export interface DerivativeSubscriptionOptions {
  readonly persistTarget?: "auto" | "viewing";
}

export interface DataFoundationPort {
  readonly instruments: InstrumentCatalog;
  listVenues?(): readonly VenueDescriptor[];
  listVenueCapabilities?(): readonly VenueDataCapability[];
  getVenueCapability?(venue: string): VenueDataCapability | null;
  discoverVenueInstruments?(
    venue: string,
    options?: {
      readonly refreshFromExchange?: boolean;
      readonly search?: string;
      readonly contractType?: ContractType;
    },
  ): Promise<readonly Instrument[]>;
  registerInstrument?(instrument: Instrument): Instrument;
  subscribeRealtime(
    instrumentId: string,
    timeframe: Timeframe,
    options?: RealtimeSubscriptionOptions,
  ): AsyncIterable<MarketTickEvent>;
  subscribeDerivatives?(
    instrumentId: string,
    kinds?: readonly DerivativeKind[],
    signal?: AbortSignalLike,
    options?: DerivativeSubscriptionOptions,
  ): AsyncIterable<DerivativeRecord>;
  subscribeMarketTickers?(
    venues?: readonly string[],
    signal?: { readonly aborted: boolean },
  ): AsyncIterable<readonly MarketTickerSnapshot[]>;
  getLatestMarketTickers?(
    venue?: string,
  ): readonly MarketTickerSnapshot[];
  onMarketTickersUpdated?(
    listener: (snapshots: readonly MarketTickerSnapshot[]) => void,
  ): () => void;
  /**
   * Lightly warms recent bars strictly into `Viewing Cache`.
   * Implementations must NEVER promote the instrument into `Archived Dataset`.
   */
  warmupViewingHistory?(
    instrumentId: string,
    timeframe: Timeframe,
    limitBars?: number,
  ): Promise<number>;
  getLatestDerivatives?(
    instrumentId: string,
  ): Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>;
  getFeedStatuses?(): readonly FeedStreamStatus[];
  getFeedMode?(): "LIVE" | "DEMO";
  onFeedStatus?(listener: (status: FeedStreamStatus) => void): () => void;
  onDerivativeTick?(listener: (record: DerivativeRecord) => void): () => void;
  onBarsBackfilled?(
    listener: (event: {
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly bars: readonly BarRecord[];
      readonly reason: "gap_heal" | "catchup" | "warmup";
    }) => void,
  ): () => void;
  onDerivativesBackfilled?(
    listener: (event: {
      readonly instrumentId: string;
      readonly derivatives: readonly DerivativeRecord[];
      readonly reason: "warmup" | "history";
    }) => void,
  ): () => void;
  enqueueDownloadJob?(input: CreateDownloadJobInput): Promise<DownloadJob>;
  listDownloadJobs?(): readonly DownloadJob[];
  controlDownloadJob?(
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<DownloadJob | null>;
  onDownloadJobUpdated?(listener: (job: DownloadJob) => void): () => void;
  listLocalDatasets?(): Promise<readonly LocalDatasetSummary[]>;
  getLocalTimeframeCoverage?(
    instrumentId: string,
    timeframe: Timeframe,
  ): Promise<LocalTimeframeCoverage>;
  syncLocalDatasets?(input?: SyncLocalDatasetsInput): Promise<IncrementalSyncResult>;
  isArchivedInstrument?(instrumentId: string): boolean;
  promoteToArchivedDataset?(
    instrumentId: string,
    reason: ArchivePromotionReason,
  ): Promise<boolean>;
  getViewingCacheStats?(): ViewingCacheStats;
  clearViewingCache?(instrumentId?: string): Promise<ClearViewingCacheResult>;
  deleteArchivedDataset?(instrumentId: string): Promise<DeleteArchivedDatasetResult>;
  ensureRecentHistory?(
    instrumentId: string,
    timeframe: Timeframe,
    limitBars?: number,
    options?: {
      readonly persistTarget?: "auto" | "viewing";
      readonly includeDerivatives?: boolean;
      readonly signal?: AbortSignalLike;
      readonly shouldContinue?: () => boolean;
    },
  ): Promise<void>;
  refreshMarketData?(
    instrumentId: string,
    timeframe: Timeframe,
    limitBars?: number,
  ): Promise<MarketDataRefreshResult>;
  queryPit(options: PitQueryOptions): Promise<PointInTimeView>;
  queryHistoricalRange?(options: HistoricalRangeQueryOptions): Promise<HistoricalRangeDataset>;
  freezeEvidenceSnapshot(
    options: PitQueryOptions,
    reason: SnapshotReason,
    freezeOptions?: FreezeEvidenceSnapshotOptions,
  ): Promise<EvidenceSnapshot>;
  getEvidenceSnapshot(snapshotId: string): Promise<EvidenceSnapshot | null>;
  listEvidenceSnapshots?(
    filter?: ListEvidenceSnapshotsFilter,
  ): Promise<readonly EvidenceSnapshot[]>;
}

/**
 * Alias matching docs/architecture.md §4.1.
 */
export type DataFoundation = DataFoundationPort;

export type ExecutionRiskResult =
  | { readonly status: "DISABLED_IN_PHASE1" }
  | { readonly status: "IGNORED_ANALYSIS_ONLY" }
  | RiskVerdict;

/**
 * Execution seam contract supporting Phase-1 DisabledExecutionSeam and Phase-2 ExecutionEngine (ADR-0005, ADR-0012).
 */
export interface ExecutionSeam {
  readonly mode: SystemTradingMode;
  evaluateRisk(planCandidate: unknown): Promise<ExecutionRiskResult>;
  submitApprovedPlan(approvedPlan: unknown): Promise<unknown>;
  reconcileWithVenue(subAccountId?: string): Promise<unknown>;
  triggerLatchingStop(reason: string, actorId: string): Promise<void>;
  releaseLatchingStop(actorId: string, principal?: Principal): Promise<void>;
  setMode?(mode: SystemTradingMode, actorId: string, reason: string, principal?: Principal): Promise<SystemTradingMode>;
  previewSizing?(request: SizingPreviewRequest): Promise<SizingDecision>;
  intervene?(
    intervention: ExecutionIntervention,
    options?: { readonly principal?: Principal },
  ): Promise<ExecutionInterventionReceipt>;
  getLatestMarketPrice?(instrumentId: string): DecimalStr | undefined;
  getLatestIndependentQuote?(instrumentId: string): IndependentMarketQuote | undefined;
  getLedgerSeq?(subAccountId?: string): Promise<number>;
  listSubAccounts?(): Promise<readonly SubAccountConfig[]>;
  upsertSubAccount?(config: SubAccountConfig): Promise<SubAccountConfig>;
  getAccountSummary?(subAccountId?: string): Promise<SubAccountSummary | null>;
  listRounds?(filter?: { readonly subAccountId?: string; readonly instrumentId?: string; readonly activeOnly?: boolean }): Promise<readonly PositionRound[]>;
  listOrders?(filter?: { readonly subAccountId?: string; readonly roundId?: string; readonly limit?: number }): Promise<readonly ExecutionOrder[]>;
  listFills?(filter?: { readonly subAccountId?: string; readonly roundId?: string; readonly limit?: number }): Promise<readonly ExecutionFill[]>;
  listLedgerTransfers?(filter?: { readonly subAccountId?: string; readonly roundId?: string; readonly limit?: number }): Promise<readonly LedgerTransfer[]>;
  listJournalEntries?(filter?: { readonly subAccountId?: string; readonly limit?: number }): Promise<readonly TradeJournalEntry[]>;
  getJournalSummary?(subAccountId?: string): Promise<TradeJournalSummary>;
  listReconciliationReports?(subAccountId?: string, limit?: number): Promise<readonly ReconciliationReport[]>;
  onCriticalHealthAnomaly?(anomaly: import("./health.js").SystemAnomalyRecord): Promise<ExecutionRiskResult>;
  getApprovedPlanTypeGuard?(plan: ApprovedExecutionPlan): ApprovedExecutionPlan;
}

export interface DeterministicCorePort {
  readonly eventStream: CoreEventStream;
  readonly executionSeam: ExecutionSeam;
  listPluginConfigs(): Promise<readonly PluginConfig[]>;
  setPluginConfig(config: PluginConfig): Promise<void>;
  listOverlays(instrumentId: string, timeframe?: Timeframe): Promise<readonly ChartOverlay[]>;
  upsertOverlay(overlay: ChartOverlay): Promise<ChartOverlay>;
  listBriefings?(
    instrumentId?: string,
    timeframe?: Timeframe,
    filter?: { readonly outputSources?: readonly OutputSource[]; readonly includeInactive?: boolean },
  ): Promise<readonly MarketBriefing[]>;
  upsertBriefing?(briefing: MarketBriefing): Promise<MarketBriefing>;
  deactivateBriefing?(briefingId: string): Promise<MarketBriefing>;
  listAlertRules(
    instrumentId?: string,
    filter?: {
      readonly outputSources?: readonly OutputSource[];
      readonly statuses?: readonly AlertRuleStatus[];
      readonly includeDeactivated?: boolean;
    },
  ): Promise<readonly AlertRule[]>;
  upsertAlertRule(rule: AlertRule): Promise<AlertRule>;
  setAlertRuleStatus?(
    alertId: string,
    status: AlertRuleStatus,
    allowedSources?: readonly OutputSource[],
  ): Promise<AlertRule>;
  listAlertTriggers(limit?: number): Promise<readonly AlertTriggerEvent[]>;
  listWatchlists?(filter?: {
    readonly outputSources?: readonly OutputSource[];
    readonly includeInactive?: boolean;
  }): Promise<readonly ObservationWatchlist[]>;
  upsertWatchlist?(watchlist: ObservationWatchlist): Promise<ObservationWatchlist>;
  deactivateWatchlist?(
    watchlistId: string,
    allowedSources?: readonly OutputSource[],
  ): Promise<ObservationWatchlist>;
  setFocusedStreams?(
    targets: readonly { readonly instrumentId: string; readonly timeframe: Timeframe }[],
  ): Promise<void>;
  freezeEvidenceSnapshot?(
    options: PitQueryOptions,
    reason: SnapshotReason,
    freezeOptions?: FreezeEvidenceSnapshotOptions,
  ): Promise<EvidenceSnapshot>;
  listPinnedCollectors?(): Promise<readonly string[]>;
  setPinnedCollectors?(instrumentIds: readonly string[]): Promise<readonly string[]>;
  listSystemModeHistory?(filter?: {
    readonly fromTs?: number;
    readonly toTs?: number;
    readonly limit?: number;
  }): Promise<readonly SystemTradingModeTransition[]>;
  getSystemModeIntervals?(
    query: SystemTradingModeIntervalQuery,
  ): Promise<readonly SystemTradingModeInterval[]>;
}

export const MAX_PINNED_COLLECTORS = 10 as const;
