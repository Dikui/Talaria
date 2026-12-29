import { type OverlayView } from "../../chart/overlay-lifecycle.js";
import { createContext, useContext } from "react";
import type {
  AgentReplayDecisionInput,
  AgentReplayRequest,
  AgentReplaySessionRecord,
  AgentReplaySessionSummary,
  AlertRule,
  AlertTriggerEvent,
  AnalysisConclusion,
  AnalysisConclusionExportFormat,
  AnalysisConclusionExportResult,
  AnalysisConclusionListFilter,
  AuditRecord,
  BacktestJobRecord,
  BacktestJobSummary,
  BacktestReport,
  BacktestRequest,
  BarRecord,
  ChartOverlay,
  ChartOverlayGeometry,
  ChartOverlayKind,
  ClearViewingCacheResult,
  ContractType,
  CoreIndicatorPoint,
  CreateDownloadJobInput,
  DecimalStr,
  DeleteArchivedDatasetResult,
  DerivativeKind,
  DerivativeRecord,
  DownloadJob,
  DynamicCandidatePool,
  EvidenceSnapshot,
  ExecutionIntervention,
  ExecutionInterventionReceipt,
  FeedStreamStatus,
  IncrementalSyncResult,
  IndicatorConditionOperator,
  IndicatorOperand,
  Instrument,
  LedgerTransfer,
  LocalDatasetSummary,
  MarketBriefing,
  MarketTickerSnapshot,
  ObservationWatchlist,
  OutputSource,
  PluginInstanceDescriptor,
  PluginSeriesRenderMeta,
  PositionRound,
  ProposalDraft,
  ReconciliationReport,
  ResearchScanJobRecord,
  ResearchScanJobRequest,
  ResearchScanJobSummary,
  ScannerConfig,
  SetWebhookConfigInput,
  SizingDecision,
  SizingPreviewRequest,
  SnapshotReplayParameterSource,
  SubAccountConfig,
  SubAccountSummary,
  SystemAnomalyRecord,
  SystemHealthSummary,
  SystemTradingMode,
  SystemTradingModeInterval,
  Timeframe,
  TradeJournalEntry,
  TradeJournalSummary,
  TradePlanPayload,
  TriggerWakeupInput,
  TriggerWakeupResult,
  UpdateWakeupStatusInput,
  UpdateScannerConfigInput,
  VenueDataCapability,
  VenueDescriptor,
  ViewingCacheStats,
  WakeupEvent,
  WakeupFocusState,
  WatchlistAlertBatchEvent,
  WatchlistAlertRule,
  WatchlistAlertTarget,
  WebhookState,
} from "@talaria/types";
import type {
  DesktopDaemonStatus,
  DesktopNotificationTarget,
} from "../../shared/bridge.js";
import type {
  ExternalAgentActivitySummary,
  HumanOverlayEditInput,
  PatchWatchlistPayload,
  PluginDescriptor,
  ReviewDraftOptions,
  UpsertWatchlistAlertPayload,
  WsConnectionStatus,
} from "../lib/gateway-client.js";
import type { WorkbenchLocale, WorkbenchMessages } from "../lib/i18n.js";
import type { MarketDataSubpaneKey } from "../lib/market-data-subpanes.js";

export type { MarketDataSubpaneKey };

export type WorkbenchTheme = "dark" | "light";

export interface PluginConfigToggleUpdate {
  readonly pluginId: string;
  readonly enabled: boolean;
  readonly params: Record<string, unknown>;
}

export type CreateAlertRuleInput =
  | {
      readonly name: string;
      readonly kind: "price_cross_above" | "price_cross_below" | "overlay_touch";
      readonly value: string;
    }
  | {
      readonly name: string;
      readonly kind: "plugin_signal";
      readonly pluginId: string;
      readonly signalName: string;
    }
  | {
      readonly name: string;
      readonly kind: "indicator_condition";
      readonly lhs: IndicatorOperand;
      readonly op: IndicatorConditionOperator;
      readonly rhs: IndicatorOperand;
      readonly evaluationMode: "on_bar_close";
    };

export interface IndicatorAlertPrefill {
  readonly pluginId: string;
  readonly seriesKey?: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly op?: IndicatorConditionOperator;
  readonly rhs?: IndicatorOperand;
  readonly name?: string;
  readonly displayName?: string;
  readonly nonce?: number;
}

export interface WatchlistAlertPrefill {
  readonly target: WatchlistAlertTarget;
  readonly suggestedName?: string;
  readonly nonce: number;
}

export interface SnapshotReplayTriggerMeta {
  readonly triggerTs?: number;
  readonly triggerPrice?: DecimalStr;
  readonly triggerLabel?: string;
}

export interface ChartPaneReplayBinding {
  readonly snapshot: EvidenceSnapshot;
  readonly parameterSource: SnapshotReplayParameterSource;
  readonly pluginWarnings?: readonly string[];
  readonly triggerMeta?: SnapshotReplayTriggerMeta;
  readonly markerTs: number | null;
  readonly previousInstrumentId: string;
  readonly previousTimeframe: Timeframe;
}

export type OverlayKindFilterGroup =
  | "KEY_LEVEL"
  | "MARKET_STRUCTURE"
  | "TRENDLINE"
  | "CHANNEL"
  | "ANNOTATION"
  | "DRAWING";

export type WorkbenchWorkspaceMode = "trade" | "lab" | "audit";

export type StrategyLabMode = "deterministic" | "agent";

export interface PendingTrajectoryFocus {
  readonly conclusionId: string;
  readonly snapshotId?: string;
  readonly centerTs: number;
  readonly instrumentId?: string;
  readonly timeframe?: Timeframe;
  readonly nonce: number;
}

export const OVERLAY_KIND_GROUP_MAP: Record<OverlayKindFilterGroup, readonly ChartOverlayKind[]> = {
  KEY_LEVEL: ["key_level"],
  MARKET_STRUCTURE: ["zone", "confluence_band"],
  TRENDLINE: ["trendline"],
  CHANNEL: ["channel"],
  ANNOTATION: ["annotation"],
  DRAWING: ["drawing"],
};

export type SystemModeActionResult =
  | {
      readonly ok: true;
      readonly mode: SystemTradingMode;
      readonly auditError?: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly mode?: SystemTradingMode;
    };

export interface WorkbenchContextValue {
  readonly instrumentId: string;
  readonly activeInstrument: Instrument | null;
  readonly activeVenue: string;
  readonly timeframe: Timeframe;
  readonly venues: readonly VenueDescriptor[];
  readonly venueCapabilities: readonly VenueDataCapability[];
  readonly instruments: readonly Instrument[];
  readonly theme: WorkbenchTheme;
  readonly locale: WorkbenchLocale;
  readonly messages: WorkbenchMessages;
  readonly wsStatus: WsConnectionStatus;
  readonly systemMode: SystemTradingMode;
  readonly systemModeIntervals?: readonly SystemTradingModeInterval[];
  readonly systemHealth?: SystemHealthSummary;
  readonly systemAnomalies?: readonly SystemAnomalyRecord[];
  readonly systemHealthPanelOpen?: boolean;
  readonly notificationSettingsOpen?: boolean;
  readonly externalAgentActivity?: ExternalAgentActivitySummary | null;
  readonly externalAiConnectOpen?: boolean;
  readonly aiUnreadCount?: number;
  readonly keepDaemonOnClose: boolean;
  readonly daemonStatus?: DesktopDaemonStatus;
  readonly lastNotificationTarget?: DesktopNotificationTarget | null;
  readonly loading: boolean;
  readonly loadingMoreHistory?: boolean;
  readonly hasMoreHistory?: boolean;
  readonly loadedMarket?: { readonly instrumentId: string; readonly timeframe: Timeframe };
  readonly errorBanner: string | null;
  readonly bars: readonly BarRecord[];
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByPlugin: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly latestDerivatives: Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>;
  readonly derivatives?: readonly DerivativeRecord[];
  readonly pinnedCollectors: readonly string[];
  readonly watchlists?: readonly ObservationWatchlist[];
  readonly scannerConfig?: ScannerConfig | null;
  readonly candidatePool?: DynamicCandidatePool | null;
  readonly marketTickers?: readonly MarketTickerSnapshot[];
  readonly watchlistAlerts?: readonly WatchlistAlertRule[];
  readonly watchlistAlertBatches?: readonly WatchlistAlertBatchEvent[];
  readonly watchlistAlertPrefill?: WatchlistAlertPrefill | null;
  readonly feedStatuses: readonly FeedStreamStatus[];
  readonly downloadJobs: readonly DownloadJob[];
  readonly localDatasets: readonly LocalDatasetSummary[];
  readonly viewingCacheStats: ViewingCacheStats | null;
  readonly overlays: readonly ChartOverlay[];
  readonly filteredOverlays: readonly ChartOverlay[];
  readonly activeSources: readonly OutputSource[];
  readonly overlayView?: OverlayView;
  readonly setOverlayView?: (view: OverlayView) => void;
  readonly activeKindGroups: readonly OverlayKindFilterGroup[];
  readonly plugins: readonly PluginDescriptor[];
  readonly briefings?: readonly MarketBriefing[];
  readonly briefingsIncludeArchived?: boolean;
  readonly conclusions?: readonly AnalysisConclusion[];
  readonly conclusionsTotalCount?: number;
  readonly conclusionsNextCursor?: number | null;
  readonly conclusionsLoading?: boolean;
  readonly drafts: readonly ProposalDraft[];
  readonly alerts: readonly AlertRule[];
  readonly triggers: readonly AlertTriggerEvent[];
  readonly snapshots?: readonly EvidenceSnapshot[];
  readonly freezingSnapshot?: boolean;
  readonly audits: readonly AuditRecord[];
  readonly inspectedSnapshot: EvidenceSnapshot | null;
  readonly focusedReplay?: ChartPaneReplayBinding | null;
  readonly inBarReplay?: boolean;
  readonly isAnyReplayActive?: boolean;
  readonly indicatorAlertPrefill?: IndicatorAlertPrefill | null;
  readonly wakeupFocus?: WakeupFocusState;
  readonly recentWakeups?: readonly WakeupEvent[];
  readonly webhookState?: WebhookState | null;
  readonly subAccounts?: readonly SubAccountConfig[];
  readonly editingDraftId?: string;
  setEditingDraftId?(id: string | undefined): void;
  readonly activeSubAccountId?: string;
  readonly setActiveSubAccountId?: (subAccountId: string) => void;
  readonly accountSummary?: SubAccountSummary | null;
  readonly executionRounds?: readonly PositionRound[];
  readonly ledgerTransfers?: readonly LedgerTransfer[];
  readonly tradeJournalEntries?: readonly TradeJournalEntry[];
  readonly tradeJournalSummary?: TradeJournalSummary | null;
  readonly reconciliationReports?: readonly ReconciliationReport[];
  readonly activeBacktestReplay?: BacktestReport | null;
  readonly activeWorkspaceMode?: WorkbenchWorkspaceMode;
  setActiveWorkspaceMode?(mode: WorkbenchWorkspaceMode): void;
  readonly activeLabMode?: StrategyLabMode;
  setActiveLabMode?(mode: StrategyLabMode): void;
  readonly focusedConclusionId?: string | null;
  setFocusedConclusionId?(id: string | null): void;
  readonly pendingTrajectoryFocus?: PendingTrajectoryFocus | null;
  clearPendingTrajectoryFocus?(): void;
  focusConclusionInTrade?(conclusion: AnalysisConclusion): Promise<void> | void;
  openConclusionInAudit?(conclusionId: string): void;

  setInstrumentId(id: string): void;
  setTimeframe(tf: Timeframe): void;
  discoverVenueInstruments(
    venue: string,
    options?: {
      readonly search?: string;
      readonly refresh?: boolean;
      readonly contractType?: ContractType;
    },
  ): Promise<readonly Instrument[]>;
  selectInstrumentFromVenue(venue: string, instrumentId: string): Promise<string | void>;
  setLocale(locale: WorkbenchLocale): void;
  toggleLocale(): void;
  toggleTheme(): void;
  toggleKeepDaemonOnClose(): Promise<void>;
  recoverDaemon?(): Promise<void>;
  toggleSourceFilter(source: OutputSource): void;
  toggleKindGroupFilter(group: OverlayKindFilterGroup): void;
  togglePlugin(pluginId: string, enabled: boolean, params: Record<string, unknown>): Promise<void>;
  togglePluginsBatch?(updates: readonly PluginConfigToggleUpdate[]): Promise<void>;
  reloadPlugins?(): Promise<void>;
  removeUserPlugin?(pluginId: string): Promise<void>;
  addHumanKeyLevel(title: string, price: DecimalStr): Promise<void>;
  editOverlayAsHuman(
    overlayId: string,
    titleOrPatch: string | HumanOverlayEditInput,
    price?: DecimalStr,
  ): Promise<void>;
  deactivateOverlay?(overlayId: string): Promise<void>;
  deactivateBriefing?(briefingId: string): Promise<void>;
  setBriefingsIncludeArchived?(include: boolean): void;
  refreshConclusions?(filter?: AnalysisConclusionListFilter): Promise<void>;
  loadMoreConclusions?(): Promise<void>;
  queryCounterfactualBars?(input: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly cutoffTs?: number;
    readonly limitBars?: number;
  }): Promise<readonly BarRecord[]>;
  exportConclusions?(
    filter?: AnalysisConclusionListFilter,
    format?: AnalysisConclusionExportFormat,
  ): Promise<AnalysisConclusionExportResult | null>;
  clearAiOutputs?(): Promise<void>;
  reviewDraft(
    draftId: string,
    decision: "APPROVED" | "REJECTED",
    options?: ReviewDraftOptions,
  ): Promise<void>;
  createAlertRule(input: CreateAlertRuleInput): Promise<void>;
  openIndicatorAlertComposer?(prefill: IndicatorAlertPrefill): void;
  clearIndicatorAlertPrefill?(): void;
  pauseAlertRule?(alertId: string): Promise<void>;
  resumeAlertRule?(alertId: string): Promise<void>;
  disableAlertRule(alertId: string): Promise<void>;
  registerChartIndicatorInstancesGetter?(
    getter: () => readonly PluginInstanceDescriptor[],
  ): () => void;
  collectChartPluginInstances?(): readonly PluginInstanceDescriptor[];
  freezeCurrentSnapshot?(paneId?: string): Promise<EvidenceSnapshot | null>;
  inspectSnapshot(snapshotId: string, triggerMeta?: SnapshotReplayTriggerMeta): Promise<void>;
  exitSnapshotReplay?(paneId?: string): void;
  clearInspectedSnapshot(): void;
  triggerLatchingStop(reason: string): Promise<SystemModeActionResult>;
  releaseLatchingStop(): Promise<SystemModeActionResult>;
  requestUnlockConfirm?(): void;
  openDownloadsModal(preselectedInstrument?: Instrument): void;
  enqueueDownloadJob(input: CreateDownloadJobInput): Promise<DownloadJob>;
  controlDownloadJob(
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<void>;
  refreshLocalDatasets(): Promise<void>;
  syncLocalDatasets(instrumentId?: string): Promise<IncrementalSyncResult>;
  refreshViewingCacheStats?(): Promise<void>;
  clearViewingCache?(instrumentId?: string): Promise<ClearViewingCacheResult>;
  deleteArchivedDataset?(instrumentId: string): Promise<DeleteArchivedDatasetResult>;
  togglePinnedCollector(instrumentId: string): Promise<void>;
  toggleWatchInstrument?(instrumentId: string): Promise<void>;
  createHumanWatchlist?(
    name: string,
    instrumentIds?: readonly string[],
  ): Promise<ObservationWatchlist | null>;
  updateHumanWatchlist?(
    watchlistId: string,
    patch: PatchWatchlistPayload,
  ): Promise<ObservationWatchlist | null>;
  deactivateHumanWatchlist?(watchlistId: string): Promise<void>;
  updateScannerConfig?(patch: UpdateScannerConfigInput): Promise<void>;
  refreshMarketScanner?(): Promise<void>;
  createWatchlistAlertRule?(input: UpsertWatchlistAlertPayload): Promise<void>;
  pauseWatchlistAlertRule?(watchlistAlertId: string): Promise<void>;
  resumeWatchlistAlertRule?(watchlistAlertId: string): Promise<void>;
  deactivateWatchlistAlertRule?(watchlistAlertId: string): Promise<void>;
  openWatchlistAlertComposer?(prefill: Omit<WatchlistAlertPrefill, "nonce">): void;
  clearWatchlistAlertPrefill?(): void;
  refreshAll(): Promise<void>;
  loadMoreHistory?(beforeTs?: number): Promise<void>;
  submitResearchJob?(request: ResearchScanJobRequest): Promise<ResearchScanJobRecord>;
  listResearchJobs?(limit?: number): Promise<readonly ResearchScanJobSummary[]>;
  getResearchJob?(jobId: string): Promise<ResearchScanJobRecord>;
  cancelResearchJob?(jobId: string): Promise<ResearchScanJobRecord>;
  navigateToTimestamp?(
    ts: number,
    options?: { readonly instrumentId?: string; readonly timeframe?: Timeframe },
  ): Promise<void>;
  triggerWakeup?(input: TriggerWakeupInput): Promise<TriggerWakeupResult>;
  clearActiveWakeupFocus?(): Promise<void>;
  updateWakeupStatus?(wakeupId: string, input: UpdateWakeupStatusInput): Promise<WakeupEvent>;
  setWebhookConfig?(input: SetWebhookConfigInput): Promise<WebhookState>;
  refreshWakeupState?(): Promise<void>;
  setSystemHealthPanelOpen?(open: boolean): void;
  toggleSystemHealthPanel?(): void;
  setNotificationSettingsOpen?(open: boolean): void;
  toggleNotificationSettings?(): void;
  openExternalAiConnect?(): void;
  refreshSystemHealth?(): Promise<boolean | void>;
  clearAiUnreadCount?(): void;
  refreshExecutionState?(): Promise<void>;
  setTradingMode?(mode: SystemTradingMode, reason: string): Promise<SystemModeActionResult>;
  upsertSubAccount?(config: SubAccountConfig): Promise<SubAccountConfig | null>;
  previewPositionSizing?(request: SizingPreviewRequest): Promise<SizingDecision | null>;
  submitTradePlanDraft?(input: {
    readonly instrumentId: string;
    readonly title: string;
    readonly rationale: string;
    readonly payload: TradePlanPayload;
  }): Promise<ProposalDraft | null>;
  interveneExecution?(
    intervention: ExecutionIntervention,
  ): Promise<ExecutionInterventionReceipt | null>;
  reconcileExecutionVenue?(subAccountId?: string): Promise<void>;
  submitBacktestJob?(request: BacktestRequest): Promise<BacktestJobRecord>;
  listBacktestJobs?(limit?: number): Promise<readonly BacktestJobSummary[]>;
  getBacktestJob?(jobId: string): Promise<BacktestJobRecord>;
  cancelBacktestJob?(jobId: string): Promise<BacktestJobRecord>;
  createAgentReplaySession?(request: AgentReplayRequest): Promise<AgentReplaySessionRecord>;
  listAgentReplaySessions?(limit?: number): Promise<readonly AgentReplaySessionSummary[]>;
  getAgentReplaySession?(sessionId: string): Promise<AgentReplaySessionRecord>;
  submitAgentReplayDecision?(
    sessionId: string,
    decision: AgentReplayDecisionInput,
  ): Promise<AgentReplaySessionRecord>;
  cancelAgentReplaySession?(sessionId: string): Promise<AgentReplaySessionRecord>;
  enterBacktestTradeReplay?(report: BacktestReport): Promise<void> | void;
  exitBacktestTradeReplay?(): void;
}

export const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) {
    throw new Error("useWorkbench must be used inside WorkbenchContext.Provider");
  }
  return ctx;
}
