import type { AlertRule, AlertRuleStatus, AlertTriggerEvent } from "./alert.js";
import type { CoreEventStream } from "./events.js";
import type { SystemTradingMode } from "./gateway.js";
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
  IncrementalSyncResult,
  Instrument,
  InstrumentCatalog,
  LiquidationRecord,
  LocalDatasetSummary,
  LocalTimeframeCoverage,
  MarketTickEvent,
  MicrostructureCoverageNotice,
  OrderBookSummaryRecord,
  SyncLocalDatasetsInput,
  Timeframe,
  VenueDataCapability,
  VenueDescriptor,
  ViewingCacheStats,
} from "./market.js";
import type { ChartOverlay, MarketBriefing, OutputSource, PluginConfig } from "./overlay.js";
import type { ObservationWatchlist } from "./watchlist.js";
import type {
  EvidenceSnapshot,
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
  subscribeRealtime(instrumentId: string, timeframe: Timeframe): AsyncIterable<MarketTickEvent>;
  subscribeDerivatives?(
    instrumentId: string,
    kinds?: readonly DerivativeKind[],
    signal?: { readonly aborted: boolean },
  ): AsyncIterable<DerivativeRecord>;
  getLatestDerivatives?(
    instrumentId: string,
  ): Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>;
  getFeedStatuses?(): readonly FeedStreamStatus[];
  onFeedStatus?(listener: (status: FeedStreamStatus) => void): () => void;
  onDerivativeTick?(listener: (record: DerivativeRecord) => void): () => void;
  onBarsBackfilled?(
    listener: (event: {
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly bars: readonly BarRecord[];
      readonly reason: "gap_heal" | "catchup";
    }) => void,
  ): () => void;
  onDerivativesBackfilled?(
    listener: (event: {
      readonly instrumentId: string;
      readonly derivatives: readonly DerivativeRecord[];
      readonly reason: "warmup" | "history";
    }) => void,
  ): () => void;
  subscribeLiquidations?(
    instrumentId: string,
    signal?: { readonly aborted: boolean },
  ): AsyncIterable<LiquidationRecord>;
  subscribeOrderBookSummaries?(
    instrumentId: string,
    signal?: { readonly aborted: boolean },
  ): AsyncIterable<OrderBookSummaryRecord>;
  getLatestOrderBookSummary?(instrumentId: string): OrderBookSummaryRecord | null;
  getRecentLiquidations?(instrumentId: string, limit?: number): readonly LiquidationRecord[];
  getMicrostructureCoverage?(instrumentId: string): MicrostructureCoverageNotice;
  onLiquidationTick?(listener: (record: LiquidationRecord) => void): () => void;
  onOrderBookSummaryTick?(listener: (record: OrderBookSummaryRecord) => void): () => void;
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
  ensureRecentHistory?(instrumentId: string, timeframe: Timeframe, limitBars?: number): Promise<void>;
  refreshMarketData?(
    instrumentId: string,
    timeframe: Timeframe,
    limitBars?: number,
  ): Promise<MarketDataRefreshResult>;
  queryPit(options: PitQueryOptions): Promise<PointInTimeView>;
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

export interface ExecutionRiskResult {
  readonly status: "DISABLED_IN_PHASE1";
}

/**
 * Phase-1 execution seam placeholder (ADR-0005).
 */
export interface ExecutionSeam {
  readonly mode: SystemTradingMode;
  evaluateRisk(planCandidate: unknown): Promise<ExecutionRiskResult>;
  submitApprovedPlan(approvedPlan: unknown): Promise<void>;
  reconcileWithVenue(): Promise<void>;
  triggerLatchingStop(reason: string, actorId: string): Promise<void>;
  releaseLatchingStop(actorId: string): Promise<void>;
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
  listPinnedCollectors?(): Promise<readonly string[]>;
  setPinnedCollectors?(instrumentIds: readonly string[]): Promise<readonly string[]>;
}

export const MAX_PINNED_COLLECTORS = 10 as const;
