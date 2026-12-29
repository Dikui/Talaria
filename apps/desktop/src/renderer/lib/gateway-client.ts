import { assertDecimalStr } from "@talaria/types";
import type {
  AggregatedSignalCluster,
  AgentReplayDecisionInput,
  AgentReplayRequest,
  AgentReplaySessionRecord,
  AgentReplaySessionSummary,
  AlertCondition,
  AlertRule,
  AlertRuleStatus,
  AlertTriggerEvent,
  AnalysisConclusion,
  AnalysisConclusionExportFormat,
  AnalysisConclusionExportResult,
  AnalysisConclusionListFilter,
  AnalysisConclusionPage,
  AnomalyListFilter,
  AuditDecision,
  AuditPrincipal,
  AuditRecord,
  BacktestJobRecord,
  BacktestJobSummary,
  BacktestRequest,
  ChartOverlay,
  ChartOverlayGeometry,
  ChartOverlayKind,
  ClearViewingCacheResult,
  ClimateSummaryProjection,
  ContractType,
  CoreEvent,
  CoreIndicatorPoint,
  CreateDownloadJobInput,
  DeleteArchivedDatasetResult,
  DerivativeKind,
  DerivativeRecord,
  DownloadJob,
  DynamicCandidatePool,
  EvidenceSnapshot,
  ExecutionFill,
  ExecutionIntervention,
  ExecutionInterventionReceipt,
  ExecutionOrder,
  ExecutionRiskResult,
  FeedStreamStatus,
  IncrementalSyncResult,
  InstanceParamsMap,
  Instrument,
  LedgerTransfer,
  ListEvidenceSnapshotsFilter,
  LocalDatasetSummary,
  MarketBriefing,
  MarketDataRefreshResult,
  MarketDataSeriesProjection,
  MarketTickerSnapshot,
  NotificationRoutingState,
  ObservationWatchlist,
  OutputSource,
  PluginConfig,
  PluginInstanceDescriptor,
  PluginOrigin,
  PluginSeriesRenderMeta,
  PluginSignalSpec,
  PluginValidationReport,
  PointInTimeView,
  PositionRound,
  Principal,
  ProposalDraft,
  ProposalDraftKind,
  RecordAnalysisConclusionInput,
  ReconciliationReport,
  ResearchScanJobRecord,
  ResearchScanJobRequest,
  ResearchScanJobSummary,
  ScannerConfig,
  SetWebhookConfigInput,
  SizingDecision,
  SizingPreviewRequest,
  SnapshotPluginContextEntry,
  SnapshotReason,
  SnapshotReplayPayload,
  SubAccountConfig,
  SubAccountSummary,
  SyncLocalDatasetsInput,
  SystemAnomalyRecord,
  SystemHealthSummary,
  SystemTradingMode,
  SystemTradingModeInterval,
  TestNotificationReceiverInput,
  TestNotificationReceiverResult,
  Timeframe,
  TradeJournalEntry,
  TradeJournalSummary,
  TriggerWakeupInput,
  TriggerWakeupResult,
  UpdateDesktopNotificationConfigInput,
  UpdateScannerConfigInput,
  UpdateWakeupStatusInput,
  UpsertNotificationReceiverInput,
  VenueDataCapability,
  VenueDescriptor,
  ViewingCacheStats,
  WakeupEvent,
  WakeupFocusState,
  WakeupSource,
  WakeupStatus,
  WatchlistAlertBatchEvent,
  WatchlistAlertCondition,
  WatchlistAlertRule,
  WatchlistAlertTarget,
  WatchlistAlertTargetKind,
  WebhookState,
} from "@talaria/types";
import type { TalariaConnectionConfig } from "../../shared/bridge.js";

export type PluginParamField =
  | {
      readonly type: "integer";
      readonly label?: string;
      readonly description?: string;
      readonly defaultValue?: number;
      readonly min?: number;
      readonly max?: number;
    }
  | {
      readonly type: "decimal";
      readonly label?: string;
      readonly description?: string;
      readonly defaultValue?: string;
      readonly min?: string;
      readonly max?: string;
    }
  | {
      readonly type: "boolean";
      readonly label?: string;
      readonly description?: string;
      readonly defaultValue?: boolean;
    }
  | {
      readonly type: "string";
      readonly label?: string;
      readonly description?: string;
      readonly defaultValue?: string;
    }
  | {
      readonly type: "enum";
      readonly label?: string;
      readonly description?: string;
      readonly defaultValue?: string;
      readonly options: readonly string[];
    };

export interface PluginDescriptor {
  readonly manifest: {
    readonly id: string;
    readonly version: string;
    readonly kind: string;
    readonly displayName: string;
    readonly description?: string;
    readonly classic?: boolean;
    readonly paramsSchema: Record<string, PluginParamField>;
    readonly seriesSchema?: Readonly<Record<string, PluginSeriesRenderMeta>>;
    readonly signalsSchema?: Readonly<Record<string, PluginSignalSpec>>;
  };
  readonly config: PluginConfig | null;
  readonly origin?: PluginOrigin;
  readonly removable?: boolean;
  readonly classic?: boolean;
}

export function isClassicPluginDescriptor(plugin: PluginDescriptor): boolean {
  return (
    plugin.classic === true ||
    plugin.manifest.classic === true ||
    plugin.manifest.id.startsWith("classic.")
  );
}

export function isPluginDescriptorEnabled(plugin: PluginDescriptor): boolean {
  return plugin.config?.enabled === true;
}

export function getSeriesCapablePlugins(
  plugins: readonly PluginDescriptor[],
): readonly PluginDescriptor[] {
  return plugins.filter(
    (plugin) =>
      plugin.manifest.seriesSchema !== undefined &&
      Object.keys(plugin.manifest.seriesSchema).length > 0,
  );
}

export function buildPluginParamDraft(
  plugin: PluginDescriptor,
  overrideParams?: Readonly<Record<string, unknown>>,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const [key, spec] of Object.entries(plugin.manifest.paramsSchema ?? {})) {
    const raw = overrideParams?.[key] ?? plugin.config?.params?.[key] ?? spec.defaultValue;
    if (spec.type === "boolean") {
      out[key] = Boolean(raw);
    } else if (raw !== undefined && raw !== null) {
      out[key] = String(raw);
    } else {
      out[key] = "";
    }
  }
  return out;
}

export function coercePluginParamDraft(
  plugin: PluginDescriptor,
  draftValues: Readonly<Record<string, string | boolean>>,
  options?: {
    readonly extraParams?: Readonly<Record<string, unknown>>;
    readonly formatIntegerError?: (key: string, spec: PluginParamField) => string;
  },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const schema = plugin.manifest.paramsSchema ?? {};
  if (options?.extraParams) {
    for (const [key, val] of Object.entries(options.extraParams)) {
      if (!(key in schema) && val !== undefined) {
        out[key] = val;
      }
    }
  }
  for (const [key, spec] of Object.entries(schema)) {
    const rawVal = draftValues[key];
    const fallback = options?.extraParams?.[key] ?? plugin.config?.params?.[key] ?? spec.defaultValue;
    if (spec.type === "boolean") {
      out[key] = typeof rawVal === "boolean" ? rawVal : Boolean(fallback);
    } else if (spec.type === "integer") {
      const text = typeof rawVal === "string" ? rawVal.trim() : "";
      if (text === "") {
        if (fallback !== undefined) {
          out[key] = fallback;
        }
        continue;
      }
      const parsed = Number(text);
      if (!Number.isSafeInteger(parsed)) {
        const isZh = (() => {
          try {
            return globalThis.window?.localStorage?.getItem("talaria.locale") !== "en";
          } catch {
            return false;
          }
        })();
        throw new TypeError(
          options?.formatIntegerError
            ? options.formatIntegerError(key, spec)
            : isZh
              ? `${spec.label ?? key} 必须为整数`
              : `${spec.label ?? key} must be an integer`,
        );
      }
      out[key] = parsed;
    } else if (spec.type === "decimal") {
      const text =
        typeof rawVal === "string"
          ? rawVal.trim()
          : fallback !== undefined
            ? String(fallback)
            : "";
      if (text !== "") {
        out[key] = assertDecimalStr(text);
      }
    } else {
      const text =
        typeof rawVal === "string"
          ? rawVal.trim()
          : fallback !== undefined
            ? String(fallback)
            : "";
      if (text !== "") {
        out[key] = text;
      }
    }
  }
  return out;
}

export interface PluginReloadSummaryResponse {
  readonly loaded: readonly string[];
  readonly removed: readonly string[];
  readonly builtinCount: number;
  readonly userCount: number;
}

export interface SaveUserPluginResponse {
  readonly saved: true;
  readonly pluginId: string;
  readonly origin: "HUMAN" | "AI";
  readonly entryPath: string;
  readonly validation: PluginValidationReport;
  readonly reload: PluginReloadSummaryResponse | null;
}

export interface RemoveUserPluginResponse {
  readonly removed: true;
  readonly pluginId: string;
  readonly previousOrigin: PluginOrigin;
  readonly reload: PluginReloadSummaryResponse;
}

export interface ChartStateRequestOptions {
  readonly strictCutoff?: boolean;
  readonly includeClimate?: boolean;
}

export interface ImpactedOverlayAlertInfo {
  readonly alertId: string;
  readonly name?: string;
  readonly title?: string;
  readonly source?: OutputSource;
  readonly instrumentId?: string;
  readonly timeframe?: Timeframe;
}

export type DeactivateOverlayResponse = ChartOverlay & {
  readonly impactedAlertRules?: readonly ImpactedOverlayAlertInfo[];
  readonly impactedAlerts?: readonly ImpactedOverlayAlertInfo[];
  readonly impactedAlertIds?: readonly string[];
};

export interface ChartStateResponse {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly cutoffTs: number;
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByPlugin?: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly overlays: readonly ChartOverlay[];
  readonly signals: ReadonlyArray<{
    readonly pluginId: string;
    readonly signal: unknown;
  }>;
  readonly climateSummary?: ClimateSummaryProjection;
  readonly aggregatedSignals?: readonly AggregatedSignalCluster[];
  readonly marketDataSeries?: MarketDataSeriesProjection;
  readonly activePlugins: readonly PluginDescriptor[];
}

export interface OverlayFilterInput {
  readonly outputSources?: readonly OutputSource[];
  readonly kinds?: readonly ChartOverlayKind[];
  readonly includeInactive?: boolean;
}

export interface BriefingFilterInput {
  readonly instrumentId?: string;
  readonly timeframe?: Timeframe;
  readonly outputSources?: readonly OutputSource[];
  readonly includeInactive?: boolean;
  readonly limit?: number;
}

export interface AlertRuleFilterInput {
  readonly outputSources?: readonly OutputSource[];
  readonly statuses?: readonly AlertRuleStatus[];
  readonly includeDeactivated?: boolean;
}

export interface AlertRulePatchInput {
  readonly name?: string;
  readonly timeframe?: Timeframe;
  readonly condition?: AlertCondition;
  readonly cooldownMs?: number;
  readonly triggerOnce?: boolean;
  readonly status?: "active" | "paused";
  readonly snapshotId?: string;
  readonly traceRef?: string;
}

export interface WatchlistFilterInput {
  readonly outputSources?: readonly OutputSource[];
  readonly includeInactive?: boolean;
}

export interface UpsertWatchlistPayload {
  readonly watchlistId?: string;
  readonly name: string;
  readonly instrumentIds: readonly string[];
  readonly description?: string;
  readonly snapshotId?: string;
}

export interface PatchWatchlistPayload {
  readonly name?: string;
  readonly description?: string;
  readonly instrumentIds?: readonly string[];
  readonly addInstrumentIds?: readonly string[];
  readonly removeInstrumentIds?: readonly string[];
  readonly snapshotId?: string;
}

export interface WatchlistAlertFilterInput {
  readonly outputSources?: readonly OutputSource[];
  readonly statuses?: readonly AlertRuleStatus[];
  readonly includeDeactivated?: boolean;
  readonly targetKind?: WatchlistAlertTargetKind;
  readonly watchlistId?: string;
}

export interface UpsertWatchlistAlertPayload {
  readonly watchlistAlertId?: string;
  readonly name: string;
  readonly target: WatchlistAlertTarget;
  readonly timeframe: Timeframe;
  readonly condition: WatchlistAlertCondition;
  readonly perInstrumentCooldownMs?: number;
  readonly batchWindowMs?: number;
  readonly rateLimitWindowMs?: number;
  readonly maxTriggersPerWindow?: number;
  readonly status?: "active" | "paused";
}

export interface CleanupAiOutputsResponse {
  readonly overlays: readonly ChartOverlay[];
  readonly briefings: readonly MarketBriefing[];
  readonly impactedAlertRules?: readonly ImpactedOverlayAlertInfo[];
}

export interface HumanOverlayEditInput {
  readonly title?: string;
  readonly geometry?: ChartOverlayGeometry;
  readonly lifecycle?: ChartOverlay["lifecycle"];
}

export interface FreezeSnapshotInput {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly cutoffTs?: number;
  readonly limitBars?: number;
  readonly includeDerivatives?: boolean;
  readonly reason?: SnapshotReason;
  readonly pluginContext?: readonly SnapshotPluginContextEntry[];
  readonly pluginInstances?: readonly PluginInstanceDescriptor[];
  readonly instanceParams?: InstanceParamsMap;
}

export interface ReviewDraftOptions {
  readonly fromCanvas?: boolean;
  readonly reviewNote?: string;
  readonly expectedVersion?: number;
  readonly editedTradePlan?: import("@talaria/types").TradePlanPayload;
  readonly expectedContentHash?: string;
  readonly acknowledgeStale?: boolean;
  readonly deliberationMs?: number;
}

export interface SubmitDraftClientInput {
  readonly instrumentId: string;
  readonly snapshotId: string;
  readonly kind: ProposalDraftKind;
  readonly title: string;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
  readonly payload: unknown;
  readonly source?: OutputSource;
}

export interface ReviewDraftResponse {
  readonly draft: ProposalDraft;
  readonly promotedOverlay?: ChartOverlay;
  readonly riskVerdict?: ExecutionRiskResult;
  readonly executionResult?: unknown;
}

export interface PinnedCollectorsResponse {
  readonly instrumentIds: readonly string[];
}

export interface ExternalAgentClientSummary {
  readonly kind: "mcp" | "ws";
  readonly sessionId: string;
  readonly actorId: string;
  readonly reportedActor?: string;
  readonly connectedTs: number;
  readonly lastActiveTs: number;
}

export interface ExternalAgentActivitySummary {
  readonly status: "online" | "idle";
  readonly activeMcpClients: number;
  readonly activeWsClients: number;
  readonly activeClientCount: number;
  readonly latestActiveTs: number | null;
  readonly latestActor: string | null;
  readonly clients: readonly ExternalAgentClientSummary[];
}

export interface ExternalAgentConnectionInfo {
  readonly daemonStatus: "running";
  readonly mode: "live" | "demo";
  readonly tradingMode: string;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly mcpUrl: string;
  readonly externalAgentToken: string;
  readonly rotatedTs: number;
  readonly persistedCredential: boolean;
  readonly activity: ExternalAgentActivitySummary;
}

export type WsConnectionStatus = "connected" | "connecting" | "disconnected";

export interface TalariaGatewayClient {
  getConnectionInfo(): TalariaConnectionConfig;
  listVenues(): Promise<readonly VenueDescriptor[]>;
  listVenueCapabilities?(): Promise<readonly VenueDataCapability[]>;
  discoverVenueInstruments(
    venue: string,
    options?: {
      readonly search?: string;
      readonly refresh?: boolean;
      readonly contractType?: ContractType;
    },
  ): Promise<readonly Instrument[]>;
  selectVenueInstrument(venue: string, instrumentId: string): Promise<Instrument>;
  listInstruments(): Promise<readonly Instrument[]>;
  queryBars(
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs?: number,
    limitBars?: number,
    includeDerivatives?: boolean,
    beforeTs?: number,
    signal?: AbortSignal,
    localOnly?: boolean,
    options?: {
      readonly awaitTailCatchup?: boolean;
      readonly includeForming?: boolean;
    },
  ): Promise<PointInTimeView>;
  computeChartState(
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs?: number,
    limitBars?: number,
    signal?: AbortSignal,
    options?: ChartStateRequestOptions,
  ): Promise<ChartStateResponse>;
  listPlugins(): Promise<readonly PluginDescriptor[]>;
  setPluginConfig(
    pluginId: string,
    input: { readonly enabled: boolean; readonly params: Record<string, unknown> },
  ): Promise<PluginConfig>;
  validateUserPlugin?(input: {
    readonly code: string;
    readonly timeoutMs?: number;
  }): Promise<PluginValidationReport>;
  saveUserPlugin?(input: {
    readonly code: string;
    readonly enabled?: boolean;
    readonly hotReload?: boolean;
    readonly timeoutMs?: number;
  }): Promise<SaveUserPluginResponse>;
  reloadPlugins?(): Promise<PluginReloadSummaryResponse>;
  removeUserPlugin?(pluginId: string): Promise<RemoveUserPluginResponse>;
  listOverlays(
    instrumentId: string,
    timeframe?: Timeframe,
    filter?: OverlayFilterInput,
  ): Promise<readonly ChartOverlay[]>;
  upsertOverlay(overlay: ChartOverlay): Promise<ChartOverlay>;
  editOverlayAsHuman(overlayId: string, patch: HumanOverlayEditInput): Promise<ChartOverlay>;
  deactivateOverlay?(overlayId: string): Promise<DeactivateOverlayResponse>;
  listBriefings?(filter?: BriefingFilterInput): Promise<readonly MarketBriefing[]>;
  deactivateBriefing?(briefingId: string): Promise<MarketBriefing>;
  listConclusions?(filter?: AnalysisConclusionListFilter): Promise<AnalysisConclusionPage>;
  recordConclusion?(input: RecordAnalysisConclusionInput): Promise<AnalysisConclusion>;
  exportConclusions?(
    filter: AnalysisConclusionListFilter,
    format: AnalysisConclusionExportFormat,
  ): Promise<AnalysisConclusionExportResult>;
  clearAiOutputs?(instrumentId?: string): Promise<CleanupAiOutputsResponse>;
  listDrafts(instrumentId?: string, status?: string): Promise<readonly ProposalDraft[]>;
  submitDraft?(input: SubmitDraftClientInput): Promise<ProposalDraft>;
  reviewDraft(
    draftId: string,
    decision: "APPROVED" | "REJECTED",
    reviewNoteOrOptions?: string | ReviewDraftOptions,
  ): Promise<ReviewDraftResponse>;
  listAlertRules(instrumentId?: string, filter?: AlertRuleFilterInput): Promise<readonly AlertRule[]>;
  upsertAlertRule(rule: AlertRule): Promise<AlertRule>;
  patchAlertRule?(alertId: string, patch: AlertRulePatchInput): Promise<AlertRule>;
  pauseAlertRule?(alertId: string): Promise<AlertRule>;
  resumeAlertRule?(alertId: string): Promise<AlertRule>;
  disableAlertRule(alertId: string): Promise<{ readonly deleted: boolean; readonly alert: AlertRule }>;
  listAlertTriggers(limit?: number): Promise<readonly AlertTriggerEvent[]>;
  freezeSnapshot?(input: FreezeSnapshotInput): Promise<EvidenceSnapshot>;
  listSnapshots?(filter?: ListEvidenceSnapshotsFilter): Promise<readonly EvidenceSnapshot[]>;
  getSnapshot(snapshotId: string): Promise<EvidenceSnapshot | null>;
  replaySnapshot?(snapshotId: string): Promise<SnapshotReplayPayload>;
  listAuditRecords(
    limit?: number,
    filter?: {
      readonly decision?: AuditDecision;
      readonly principal?: AuditPrincipal;
    },
  ): Promise<readonly AuditRecord[]>;
  getSystemState(): Promise<{ readonly mode: SystemTradingMode; readonly tsUtc: number }>;
  getSystemModeIntervals?(query?: {
    readonly fromTs?: number;
    readonly toTs?: number;
  }): Promise<readonly SystemTradingModeInterval[]>;
  getSystemHealth?(): Promise<SystemHealthSummary>;
  listSystemAnomalies?(filter?: AnomalyListFilter): Promise<readonly SystemAnomalyRecord[]>;
  triggerLatchingStop(reason: string): Promise<{ readonly mode: SystemTradingMode }>;
  releaseLatchingStop(): Promise<{ readonly mode: SystemTradingMode }>;
  getLatestDerivatives?(
    instrumentId: string,
  ): Promise<Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>>;
  getFeedStatuses?(): Promise<readonly FeedStreamStatus[]>;
  setFocusedStreams?(
    targets: readonly { readonly instrumentId: string; readonly timeframe: Timeframe }[],
  ): Promise<{ readonly targets: readonly { readonly instrumentId: string; readonly timeframe: Timeframe }[] }>;
  refreshMarketData?(input: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly limitBars?: number;
  }): Promise<MarketDataRefreshResult>;
  listDownloadJobs?(): Promise<readonly DownloadJob[]>;
  enqueueDownloadJob?(input: CreateDownloadJobInput): Promise<DownloadJob>;
  controlDownloadJob?(
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<DownloadJob>;
  listLocalDatasets?(): Promise<readonly LocalDatasetSummary[]>;
  syncLocalDatasets?(input?: SyncLocalDatasetsInput): Promise<IncrementalSyncResult>;
  getViewingCacheStats?(): Promise<ViewingCacheStats>;
  clearViewingCache?(instrumentId?: string): Promise<ClearViewingCacheResult>;
  deleteArchivedDataset?(instrumentId: string): Promise<DeleteArchivedDatasetResult>;
  listPinnedCollectors?(): Promise<PinnedCollectorsResponse>;
  setPinnedCollectors?(instrumentIds: readonly string[]): Promise<PinnedCollectorsResponse>;
  addPinnedCollectors?(instrumentIds: readonly string[]): Promise<PinnedCollectorsResponse>;
  removePinnedCollectors?(instrumentIds: readonly string[]): Promise<PinnedCollectorsResponse>;
  listWatchlists?(filter?: WatchlistFilterInput): Promise<readonly ObservationWatchlist[]>;
  upsertWatchlist?(input: UpsertWatchlistPayload): Promise<ObservationWatchlist>;
  patchWatchlist?(watchlistId: string, patch: PatchWatchlistPayload): Promise<ObservationWatchlist>;
  deactivateWatchlist?(watchlistId: string): Promise<ObservationWatchlist>;
  getMarketScanner?(): Promise<{
    readonly config: ScannerConfig;
    readonly pool: DynamicCandidatePool;
  }>;
  updateScannerConfig?(patch: UpdateScannerConfigInput): Promise<{
    readonly config: ScannerConfig;
    readonly pool: DynamicCandidatePool;
  }>;
  refreshMarketScanner?(): Promise<DynamicCandidatePool>;
  getMarketTickers?(
    venue?: string,
    limit?: number,
  ): Promise<readonly MarketTickerSnapshot[]>;
  listWatchlistAlertRules?(
    filter?: WatchlistAlertFilterInput,
  ): Promise<readonly WatchlistAlertRule[]>;
  listWatchlistAlertBatches?(
    limit?: number,
    watchlistAlertId?: string,
  ): Promise<readonly WatchlistAlertBatchEvent[]>;
  upsertWatchlistAlertRule?(input: UpsertWatchlistAlertPayload): Promise<WatchlistAlertRule>;
  pauseWatchlistAlertRule?(watchlistAlertId: string): Promise<WatchlistAlertRule>;
  resumeWatchlistAlertRule?(watchlistAlertId: string): Promise<WatchlistAlertRule>;
  deactivateWatchlistAlertRule?(watchlistAlertId: string): Promise<{
    readonly deleted: boolean;
    readonly watchlistAlert: WatchlistAlertRule;
  }>;
  submitResearchJob?(request: ResearchScanJobRequest): Promise<ResearchScanJobRecord>;
  listResearchJobs?(limit?: number): Promise<readonly ResearchScanJobSummary[]>;
  getResearchJob?(jobId: string): Promise<ResearchScanJobRecord>;
  cancelResearchJob?(jobId: string): Promise<ResearchScanJobRecord>;
  previewSizing?(request: SizingPreviewRequest): Promise<SizingDecision>;
  listSubAccounts?(): Promise<readonly SubAccountConfig[]>;
  upsertSubAccount?(config: SubAccountConfig): Promise<SubAccountConfig>;
  getAccountSummary?(subAccountId?: string): Promise<SubAccountSummary>;
  listExecutionRounds?(filter?: {
    readonly subAccountId?: string;
    readonly instrumentId?: string;
    readonly activeOnly?: boolean;
  }): Promise<readonly PositionRound[]>;
  listExecutionOrders?(filter?: {
    readonly subAccountId?: string;
    readonly roundId?: string;
    readonly limit?: number;
  }): Promise<readonly ExecutionOrder[]>;
  listExecutionFills?(filter?: {
    readonly subAccountId?: string;
    readonly roundId?: string;
    readonly limit?: number;
  }): Promise<readonly ExecutionFill[]>;
  listLedgerTransfers?(filter?: {
    readonly subAccountId?: string;
    readonly roundId?: string;
    readonly limit?: number;
  }): Promise<readonly LedgerTransfer[]>;
  listTradeJournal?(filter?: {
    readonly subAccountId?: string;
    readonly limit?: number;
  }): Promise<readonly TradeJournalEntry[]>;
  getTradeJournalSummary?(subAccountId?: string): Promise<TradeJournalSummary>;
  interveneExecution?(intervention: ExecutionIntervention): Promise<ExecutionInterventionReceipt>;
  reconcileExecutionVenue?(subAccountId?: string): Promise<unknown>;
  listReconciliationReports?(
    subAccountId?: string,
    limit?: number,
  ): Promise<readonly ReconciliationReport[]>;
  setTradingMode?(
    mode: SystemTradingMode,
    reason: string,
  ): Promise<{ readonly mode: SystemTradingMode }>;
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
  getExternalAgentActivity?(): Promise<ExternalAgentActivitySummary>;
  getExternalAgentConnectInfo?(): Promise<ExternalAgentConnectionInfo>;
  rotateExternalAgentToken?(): Promise<ExternalAgentConnectionInfo>;
  triggerWakeup?(input: TriggerWakeupInput): Promise<TriggerWakeupResult>;
  getActiveWakeupFocus?(markRead?: boolean): Promise<WakeupFocusState>;
  clearActiveWakeupFocus?(): Promise<WakeupFocusState>;
  listWakeupEvents?(filter?: {
    readonly limit?: number;
    readonly status?: WakeupStatus;
    readonly source?: WakeupSource;
    readonly instrumentId?: string;
  }): Promise<readonly WakeupEvent[]>;
  updateWakeupStatus?(wakeupId: string, input: UpdateWakeupStatusInput): Promise<WakeupEvent>;
  getWebhookState?(limit?: number): Promise<WebhookState>;
  setWebhookConfig?(input: SetWebhookConfigInput): Promise<WebhookState>;
  getNotificationConfig?(deliveryLimit?: number): Promise<NotificationRoutingState>;
  updateDesktopNotificationConfig?(
    input: UpdateDesktopNotificationConfigInput,
  ): Promise<NotificationRoutingState>;
  createNotificationReceiver?(
    input: UpsertNotificationReceiverInput,
  ): Promise<NotificationRoutingState>;
  updateNotificationReceiver?(
    receiverId: string,
    input: UpsertNotificationReceiverInput,
  ): Promise<NotificationRoutingState>;
  deleteNotificationReceiver?(receiverId: string): Promise<NotificationRoutingState>;
  testNotificationReceiver?(
    receiverId: string,
    input?: TestNotificationReceiverInput,
  ): Promise<TestNotificationReceiverResult>;
  updateConfig?(config: TalariaConnectionConfig): void;
  subscribeEvents(
    onEvent: (event: CoreEvent) => void,
    onStatus?: (status: WsConnectionStatus) => void,
  ): () => void;
}

export class GatewayHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "GatewayHttpError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class HttpGatewayClient implements TalariaGatewayClient {
  private config: TalariaConnectionConfig;
  private readonly eventReconnectors = new Set<() => void>();

  constructor(config: TalariaConnectionConfig) {
    this.config = config;
  }

  getConnectionInfo(): TalariaConnectionConfig {
    return this.config;
  }

  updateConfig(config: TalariaConnectionConfig): void {
    const prev = this.config;
    this.config = config;
    if (prev.wsUrl !== config.wsUrl || prev.humanToken !== config.humanToken) {
      for (const restart of this.eventReconnectors) {
        restart();
      }
    }
  }

  private async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.config.humanToken || this.config.humanToken.trim().length === 0) {
      throw new GatewayHttpError(
        401,
        "MISSING_AUTH_TOKEN",
        (() => {
          try {
            return globalThis.window?.localStorage?.getItem("talaria.locale") !== "en"
              ? "网关访问令牌尚未初始化"
              : "Gateway bearer token is not initialized";
          } catch {
            return "Gateway bearer token is not initialized";
          }
        })(),
      );
    }
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.config.humanToken}`);
    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    const res = await fetch(`${this.config.baseUrl}${path}`, {
      ...init,
      headers,
    });

    if (!res.ok) {
      let code = "HTTP_ERROR";
      let message = `${res.status} ${res.statusText}`;
      try {
        const body = (await res.json()) as { error?: string; code?: string };
        if (body.code) code = body.code;
        if (body.error) message = body.error;
      } catch {
        // Keep status fallback
      }
      throw new GatewayHttpError(res.status, code, message);
    }

    return (await res.json()) as T;
  }

  listVenues(): Promise<readonly VenueDescriptor[]> {
    return this.requestJson("/api/venues");
  }

  listVenueCapabilities(): Promise<readonly VenueDataCapability[]> {
    return this.requestJson("/api/venues/capabilities");
  }

  discoverVenueInstruments(
    venue: string,
    options: {
      readonly search?: string;
      readonly refresh?: boolean;
      readonly contractType?: ContractType;
    } = {},
  ): Promise<readonly Instrument[]> {
    const params = new URLSearchParams();
    if (options.search?.trim()) {
      params.set("search", options.search.trim());
    }
    if (options.refresh) {
      params.set("refresh", "true");
    }
    if (options.contractType) {
      params.set("contractType", options.contractType);
    }
    const qs = params.toString();
    return this.requestJson(
      `/api/venues/${encodeURIComponent(venue)}/markets${qs ? `?${qs}` : ""}`,
    );
  }

  selectVenueInstrument(venue: string, instrumentId: string): Promise<Instrument> {
    return this.requestJson("/api/instruments/select", {
      method: "POST",
      body: JSON.stringify({ venue, instrumentId }),
    });
  }

  listInstruments(): Promise<readonly Instrument[]> {
    return this.requestJson("/api/instruments?activeOnly=true");
  }

  queryBars(
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs?: number,
    limitBars = 200,
    includeDerivatives = true,
    beforeTs?: number,
    signal?: AbortSignal,
    localOnly?: boolean,
    options?: {
      readonly awaitTailCatchup?: boolean;
      readonly includeForming?: boolean;
    },
  ): Promise<PointInTimeView> {
    const params = new URLSearchParams({
      instrumentId,
      timeframe,
      limitBars: String(limitBars),
      includeDerivatives: includeDerivatives ? "true" : "false",
    });
    if (cutoffTs !== undefined) {
      params.set("cutoffTs", String(cutoffTs));
    }
    if (beforeTs !== undefined) {
      params.set("beforeTs", String(beforeTs));
    }
    if (localOnly) {
      params.set("localOnly", "true");
    }
    if (options?.awaitTailCatchup) {
      params.set("awaitTailCatchup", "true");
    }
    if (options?.includeForming) {
      params.set("includeForming", "true");
    }
    return this.requestJson(
      `/api/bars?${params.toString()}`,
      signal ? { signal } : {},
    );
  }

  computeChartState(
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs?: number,
    limitBars = 200,
    signal?: AbortSignal,
    options?: ChartStateRequestOptions,
  ): Promise<ChartStateResponse> {
    const params = new URLSearchParams({
      instrumentId,
      timeframe,
      limitBars: String(limitBars),
      includeDerivatives: "true",
    });
    if (cutoffTs !== undefined) {
      params.set("cutoffTs", String(cutoffTs));
    }
    if (options?.strictCutoff) {
      params.set("strictCutoff", "true");
    }
    if (options?.includeClimate !== undefined) {
      params.set("includeClimate", options.includeClimate ? "true" : "false");
    }
    return this.requestJson(
      `/api/chart-state?${params.toString()}`,
      signal ? { signal } : {},
    );
  }

  listPlugins(): Promise<readonly PluginDescriptor[]> {
    return this.requestJson("/api/plugins");
  }

  setPluginConfig(
    pluginId: string,
    input: { readonly enabled: boolean; readonly params: Record<string, unknown> },
  ): Promise<PluginConfig> {
    return this.requestJson(`/api/plugins/${encodeURIComponent(pluginId)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    });
  }

  validateUserPlugin(input: {
    readonly code: string;
    readonly timeoutMs?: number;
  }): Promise<PluginValidationReport> {
    return this.requestJson("/api/plugins/validate", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  saveUserPlugin(input: {
    readonly code: string;
    readonly enabled?: boolean;
    readonly hotReload?: boolean;
    readonly timeoutMs?: number;
  }): Promise<SaveUserPluginResponse> {
    return this.requestJson("/api/plugins/user", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  reloadPlugins(): Promise<PluginReloadSummaryResponse> {
    return this.requestJson("/api/plugins/reload", {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  removeUserPlugin(pluginId: string): Promise<RemoveUserPluginResponse> {
    return this.requestJson(`/api/plugins/user/${encodeURIComponent(pluginId)}`, {
      method: "DELETE",
    });
  }

  listOverlays(
    instrumentId: string,
    timeframe?: Timeframe,
    filter?: OverlayFilterInput,
  ): Promise<readonly ChartOverlay[]> {
    const params = new URLSearchParams({ instrumentId });
    if (timeframe) params.set("timeframe", timeframe);
    if (filter?.outputSources && filter.outputSources.length > 0) {
      params.set("outputSources", filter.outputSources.join(","));
    }
    if (filter?.kinds && filter.kinds.length > 0) {
      params.set("kinds", filter.kinds.join(","));
    }
    if (filter?.includeInactive) {
      params.set("includeInactive", "true");
    }
    return this.requestJson(`/api/overlays?${params.toString()}`);
  }

  upsertOverlay(overlay: ChartOverlay): Promise<ChartOverlay> {
    return this.requestJson("/api/overlays", {
      method: "POST",
      body: JSON.stringify(overlay),
    });
  }

  editOverlayAsHuman(overlayId: string, patch: HumanOverlayEditInput): Promise<ChartOverlay> {
    return this.requestJson(`/api/overlays/${encodeURIComponent(overlayId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  deactivateOverlay(overlayId: string): Promise<DeactivateOverlayResponse> {
    return this.requestJson(`/api/overlays/${encodeURIComponent(overlayId)}`, {
      method: "DELETE",
    });
  }

  listBriefings(filter?: BriefingFilterInput): Promise<readonly MarketBriefing[]> {
    const params = new URLSearchParams();
    if (filter?.instrumentId) params.set("instrumentId", filter.instrumentId);
    if (filter?.timeframe) params.set("timeframe", filter.timeframe);
    if (filter?.outputSources && filter.outputSources.length > 0) {
      params.set("outputSources", filter.outputSources.join(","));
    }
    if (filter?.includeInactive) params.set("includeInactive", "true");
    if (filter?.limit !== undefined) params.set("limit", String(filter.limit));
    const qs = params.toString();
    return this.requestJson(`/api/briefings${qs ? `?${qs}` : ""}`);
  }

  deactivateBriefing(briefingId: string): Promise<MarketBriefing> {
    return this.requestJson(`/api/briefings/${encodeURIComponent(briefingId)}`, {
      method: "DELETE",
    });
  }

  private buildConclusionsQueryParams(filter?: AnalysisConclusionListFilter): URLSearchParams {
    const params = new URLSearchParams();
    if (filter?.instrumentId) params.set("instrumentId", filter.instrumentId);
    if (filter?.source) params.set("source", filter.source);
    if (filter?.principal) params.set("principal", filter.principal);
    if (filter?.scopeKind) params.set("scopeKind", filter.scopeKind);
    if (filter?.verdict) params.set("verdict", filter.verdict);
    if (filter?.analysisMode) params.set("analysisMode", filter.analysisMode);
    if (filter?.wakeupId) params.set("wakeupId", filter.wakeupId);
    if (filter?.snapshotId) params.set("snapshotId", filter.snapshotId);
    if (filter?.draftId) params.set("draftId", filter.draftId);
    if (filter?.roundId) params.set("roundId", filter.roundId);
    if (filter?.replaySessionId) params.set("replaySessionId", filter.replaySessionId);
    if (filter?.fromTs !== undefined) params.set("fromTs", String(filter.fromTs));
    if (filter?.toTs !== undefined) params.set("toTs", String(filter.toTs));
    if (filter?.maxCutoffTs !== undefined) params.set("maxCutoffTs", String(filter.maxCutoffTs));
    if (filter?.search?.trim()) params.set("search", filter.search.trim());
    if (filter?.beforeSeq !== undefined) params.set("beforeSeq", String(filter.beforeSeq));
    if (filter?.limit !== undefined) params.set("limit", String(filter.limit));
    return params;
  }

  listConclusions(filter?: AnalysisConclusionListFilter): Promise<AnalysisConclusionPage> {
    const qs = this.buildConclusionsQueryParams(filter).toString();
    return this.requestJson(`/api/conclusions${qs ? `?${qs}` : ""}`);
  }

  recordConclusion(input: RecordAnalysisConclusionInput): Promise<AnalysisConclusion> {
    return this.requestJson("/api/conclusions", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  async exportConclusions(
    filter: AnalysisConclusionListFilter,
    format: AnalysisConclusionExportFormat,
  ): Promise<AnalysisConclusionExportResult> {
    if (!this.config.humanToken || this.config.humanToken.trim().length === 0) {
      throw new GatewayHttpError(
        401,
        "MISSING_AUTH_TOKEN",
        (() => {
          try {
            return globalThis.window?.localStorage?.getItem("talaria.locale") !== "en"
              ? "网关访问令牌尚未初始化"
              : "Gateway bearer token is not initialized";
          } catch {
            return "Gateway bearer token is not initialized";
          }
        })(),
      );
    }
    const params = this.buildConclusionsQueryParams(filter);
    params.set("format", format);
    const headers = new Headers();
    headers.set("authorization", `Bearer ${this.config.humanToken}`);
    const res = await fetch(`${this.config.baseUrl}/api/conclusions/export?${params.toString()}`, {
      headers,
    });
    if (!res.ok) {
      let code = "HTTP_ERROR";
      let message = `${res.status} ${res.statusText}`;
      try {
        const body = (await res.json()) as { error?: string; code?: string };
        if (body.code) code = body.code;
        if (body.error) message = body.error;
      } catch {
        // Keep status fallback
      }
      throw new GatewayHttpError(res.status, code, message);
    }
    const content = await res.text();
    const disposition = res.headers.get("content-disposition") ?? "";
    const match = /filename="([^"]+)"/.exec(disposition);
    const ext = format === "json" ? "json" : "md";
    const filename = match?.[1] ?? `talaria-conclusions.${ext}`;
    const mimeType =
      res.headers.get("content-type") ??
      (format === "json" ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8");
    return {
      format,
      filename,
      mimeType,
      content,
      count: 0,
    };
  }

  clearAiOutputs(instrumentId?: string): Promise<CleanupAiOutputsResponse> {
    return this.requestJson("/api/ai/cleanup", {
      method: "POST",
      body: JSON.stringify(instrumentId ? { instrumentId } : {}),
    });
  }

  listDrafts(instrumentId?: string, status?: string): Promise<readonly ProposalDraft[]> {
    const params = new URLSearchParams();
    if (instrumentId) params.set("instrumentId", instrumentId);
    if (status) params.set("status", status);
    const qs = params.toString();
    return this.requestJson(`/api/drafts${qs ? `?${qs}` : ""}`);
  }

  submitDraft(input: SubmitDraftClientInput): Promise<ProposalDraft> {
    return this.requestJson("/api/drafts", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  reviewDraft(
    draftId: string,
    decision: "APPROVED" | "REJECTED",
    reviewNoteOrOptions?: string | ReviewDraftOptions,
  ): Promise<ReviewDraftResponse> {
    const opts: ReviewDraftOptions =
      typeof reviewNoteOrOptions === "string"
        ? { reviewNote: reviewNoteOrOptions }
        : (reviewNoteOrOptions ?? {});
    return this.requestJson(`/api/drafts/${encodeURIComponent(draftId)}/review`, {
      method: "POST",
      body: JSON.stringify({
        decision,
        ...(opts.reviewNote ? { reviewNote: opts.reviewNote } : {}),
        ...(opts.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
        ...(opts.editedTradePlan ? { editedTradePlan: opts.editedTradePlan } : {}),
        ...(opts.expectedContentHash !== undefined
          ? { expectedContentHash: opts.expectedContentHash }
          : {}),
        ...(opts.acknowledgeStale !== undefined
          ? { acknowledgeStale: opts.acknowledgeStale }
          : {}),
        ...(opts.deliberationMs !== undefined ? { deliberationMs: opts.deliberationMs } : {}),
      }),
    });
  }

  listAlertRules(
    instrumentId?: string,
    filter?: AlertRuleFilterInput,
  ): Promise<readonly AlertRule[]> {
    const params = new URLSearchParams();
    if (instrumentId) params.set("instrumentId", instrumentId);
    if (filter?.outputSources && filter.outputSources.length > 0) {
      params.set("outputSources", filter.outputSources.join(","));
    }
    if (filter?.statuses && filter.statuses.length > 0) {
      params.set("statuses", filter.statuses.join(","));
    }
    if (filter?.includeDeactivated) {
      params.set("includeDeactivated", "true");
    }
    const qs = params.toString();
    return this.requestJson(`/api/alerts${qs ? `?${qs}` : ""}`);
  }

  upsertAlertRule(rule: AlertRule): Promise<AlertRule> {
    return this.requestJson("/api/alerts", {
      method: "POST",
      body: JSON.stringify(rule),
    });
  }

  patchAlertRule(alertId: string, patch: AlertRulePatchInput): Promise<AlertRule> {
    return this.requestJson(`/api/alerts/${encodeURIComponent(alertId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  pauseAlertRule(alertId: string): Promise<AlertRule> {
    return this.requestJson(`/api/alerts/${encodeURIComponent(alertId)}/pause`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  resumeAlertRule(alertId: string): Promise<AlertRule> {
    return this.requestJson(`/api/alerts/${encodeURIComponent(alertId)}/resume`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  disableAlertRule(
    alertId: string,
  ): Promise<{ readonly deleted: boolean; readonly alert: AlertRule }> {
    return this.requestJson(`/api/alerts/${encodeURIComponent(alertId)}`, {
      method: "DELETE",
    });
  }

  listAlertTriggers(limit = 50): Promise<readonly AlertTriggerEvent[]> {
    return this.requestJson(`/api/alert-triggers?limit=${limit}`);
  }

  freezeSnapshot(input: FreezeSnapshotInput): Promise<EvidenceSnapshot> {
    return this.requestJson("/api/snapshots", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  listSnapshots(filter?: ListEvidenceSnapshotsFilter): Promise<readonly EvidenceSnapshot[]> {
    const params = new URLSearchParams();
    if (filter?.instrumentId) params.set("instrumentId", filter.instrumentId);
    if (filter?.timeframe) params.set("timeframe", filter.timeframe);
    if (filter?.reason) params.set("reason", filter.reason);
    if (filter?.limit !== undefined) params.set("limit", String(filter.limit));
    const query = params.toString();
    return this.requestJson(`/api/snapshots${query ? `?${query}` : ""}`);
  }

  async getSnapshot(snapshotId: string): Promise<EvidenceSnapshot | null> {
    try {
      return await this.requestJson(`/api/snapshots/${encodeURIComponent(snapshotId)}`);
    } catch (error) {
      if (error instanceof GatewayHttpError && error.statusCode === 404) {
        return null;
      }
      throw error;
    }
  }

  replaySnapshot(snapshotId: string): Promise<SnapshotReplayPayload> {
    return this.requestJson(`/api/snapshots/${encodeURIComponent(snapshotId)}/replay`);
  }

  listAuditRecords(
    limit = 20,
    filter?: {
      readonly decision?: AuditDecision;
      readonly principal?: AuditPrincipal;
    },
  ): Promise<readonly AuditRecord[]> {
    const params = new URLSearchParams();
    params.set("limit", String(limit));
    if (filter?.decision) params.set("decision", filter.decision);
    if (filter?.principal) params.set("principal", filter.principal);
    return this.requestJson(`/api/audit?${params.toString()}`);
  }

  getSystemState(): Promise<{ readonly mode: SystemTradingMode; readonly tsUtc: number }> {
    return this.requestJson("/api/system/state");
  }

  getSystemModeIntervals(
    query: { readonly fromTs?: number; readonly toTs?: number } = {},
  ): Promise<readonly SystemTradingModeInterval[]> {
    const params = new URLSearchParams();
    if (query.fromTs !== undefined) params.set("fromTs", String(query.fromTs));
    if (query.toTs !== undefined) params.set("toTs", String(query.toTs));
    const qs = params.toString();
    return this.requestJson(`/api/system/mode-history${qs ? `?${qs}` : ""}`);
  }

  getSystemHealth(): Promise<SystemHealthSummary> {
    return this.requestJson("/api/system/health");
  }

  listSystemAnomalies(filter?: AnomalyListFilter): Promise<readonly SystemAnomalyRecord[]> {
    const params = new URLSearchParams();
    if (filter?.status !== undefined) params.set("status", filter.status);
    if (filter?.category !== undefined) params.set("category", filter.category);
    if (filter?.severity !== undefined) params.set("severity", filter.severity);
    if (filter?.sourceLayer !== undefined) params.set("sourceLayer", filter.sourceLayer);
    if (filter?.venue !== undefined) params.set("venue", filter.venue);
    if (filter?.instrumentId !== undefined) params.set("instrumentId", filter.instrumentId);
    if (filter?.code !== undefined) params.set("code", filter.code);
    if (filter?.limit !== undefined) params.set("limit", String(filter.limit));
    const qs = params.toString();
    return this.requestJson(`/api/system/anomalies${qs ? `?${qs}` : ""}`);
  }

  triggerLatchingStop(reason: string): Promise<{ readonly mode: SystemTradingMode }> {
    return this.requestJson("/api/system/latching-stop", {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
  }

  releaseLatchingStop(): Promise<{ readonly mode: SystemTradingMode }> {
    return this.requestJson("/api/system/release-stop", {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  async getLatestDerivatives(
    instrumentId: string,
  ): Promise<Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>> {
    const res = await this.requestJson<{
      readonly instrumentId?: string;
      readonly latest?: Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>;
    }>(`/api/derivatives/latest?instrumentId=${encodeURIComponent(instrumentId)}`);
    return res.latest ?? {};
  }

  async getFeedStatuses(): Promise<readonly FeedStreamStatus[]> {
    const res = await this.requestJson<{
      readonly statuses?: readonly FeedStreamStatus[];
    }>("/api/feed/status");
    return res.statuses ?? [];
  }

  setFocusedStreams(
    targets: readonly { readonly instrumentId: string; readonly timeframe: Timeframe }[],
  ): Promise<{ readonly targets: readonly { readonly instrumentId: string; readonly timeframe: Timeframe }[] }> {
    return this.requestJson("/api/streams/focus", {
      method: "POST",
      body: JSON.stringify({ targets }),
    });
  }

  refreshMarketData(input: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly limitBars?: number;
  }): Promise<MarketDataRefreshResult> {
    return this.requestJson("/api/market/refresh", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  listDownloadJobs(): Promise<readonly DownloadJob[]> {
    return this.requestJson("/api/downloads");
  }

  enqueueDownloadJob(input: CreateDownloadJobInput): Promise<DownloadJob> {
    return this.requestJson("/api/downloads", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  controlDownloadJob(
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<DownloadJob> {
    return this.requestJson(`/api/downloads/${encodeURIComponent(jobId)}/control`, {
      method: "POST",
      body: JSON.stringify({ action }),
    });
  }

  async listLocalDatasets(): Promise<readonly LocalDatasetSummary[]> {
    const res = await this.requestJson<{
      readonly datasets?: readonly LocalDatasetSummary[];
    }>("/api/downloads/datasets");
    return res.datasets ?? [];
  }

  syncLocalDatasets(input?: SyncLocalDatasetsInput): Promise<IncrementalSyncResult> {
    return this.requestJson("/api/downloads/sync", {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    });
  }

  getViewingCacheStats(): Promise<ViewingCacheStats> {
    return this.requestJson("/api/viewing-cache/stats");
  }

  clearViewingCache(instrumentId?: string): Promise<ClearViewingCacheResult> {
    return this.requestJson("/api/viewing-cache/clear", {
      method: "POST",
      body: JSON.stringify(instrumentId !== undefined ? { instrumentId } : {}),
    });
  }

  deleteArchivedDataset(instrumentId: string): Promise<DeleteArchivedDatasetResult> {
    return this.requestJson(
      `/api/downloads/datasets/${encodeURIComponent(instrumentId)}`,
      { method: "DELETE" },
    );
  }

  listPinnedCollectors(): Promise<PinnedCollectorsResponse> {
    return this.requestJson("/api/streams/pinned");
  }

  setPinnedCollectors(instrumentIds: readonly string[]): Promise<PinnedCollectorsResponse> {
    return this.requestJson("/api/streams/pinned", {
      method: "POST",
      body: JSON.stringify({ instrumentIds }),
    });
  }

  addPinnedCollectors(instrumentIds: readonly string[]): Promise<PinnedCollectorsResponse> {
    return this.requestJson("/api/streams/pinned/add", {
      method: "POST",
      body: JSON.stringify({ instrumentIds }),
    });
  }

  removePinnedCollectors(instrumentIds: readonly string[]): Promise<PinnedCollectorsResponse> {
    return this.requestJson("/api/streams/pinned/remove", {
      method: "POST",
      body: JSON.stringify({ instrumentIds }),
    });
  }

  listWatchlists(filter?: WatchlistFilterInput): Promise<readonly ObservationWatchlist[]> {
    const params = new URLSearchParams();
    if (filter?.outputSources && filter.outputSources.length > 0) {
      params.set("outputSources", filter.outputSources.join(","));
    }
    if (filter?.includeInactive) {
      params.set("includeInactive", "true");
    }
    const qs = params.toString();
    return this.requestJson(`/api/watchlists${qs ? `?${qs}` : ""}`);
  }

  upsertWatchlist(input: UpsertWatchlistPayload): Promise<ObservationWatchlist> {
    return this.requestJson("/api/watchlists", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  patchWatchlist(
    watchlistId: string,
    patch: PatchWatchlistPayload,
  ): Promise<ObservationWatchlist> {
    return this.requestJson(`/api/watchlists/${encodeURIComponent(watchlistId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  deactivateWatchlist(watchlistId: string): Promise<ObservationWatchlist> {
    return this.requestJson(`/api/watchlists/${encodeURIComponent(watchlistId)}`, {
      method: "DELETE",
    });
  }

  getMarketScanner(): Promise<{
    readonly config: ScannerConfig;
    readonly pool: DynamicCandidatePool;
  }> {
    return this.requestJson("/api/scanner");
  }

  updateScannerConfig(patch: UpdateScannerConfigInput): Promise<{
    readonly config: ScannerConfig;
    readonly pool: DynamicCandidatePool;
  }> {
    return this.requestJson("/api/scanner/config", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  refreshMarketScanner(): Promise<DynamicCandidatePool> {
    return this.requestJson("/api/scanner/refresh", {
      method: "POST",
    });
  }

  getMarketTickers(venue?: string, limit?: number): Promise<readonly MarketTickerSnapshot[]> {
    const params = new URLSearchParams();
    if (venue) params.set("venue", venue);
    if (limit !== undefined) params.set("limit", String(limit));
    const qs = params.toString();
    return this.requestJson(`/api/scanner/tickers${qs ? `?${qs}` : ""}`);
  }

  listWatchlistAlertRules(
    filter?: WatchlistAlertFilterInput,
  ): Promise<readonly WatchlistAlertRule[]> {
    const params = new URLSearchParams();
    if (filter?.outputSources && filter.outputSources.length > 0) {
      params.set("outputSources", filter.outputSources.join(","));
    }
    if (filter?.statuses && filter.statuses.length > 0) {
      params.set("statuses", filter.statuses.join(","));
    }
    if (filter?.includeDeactivated) {
      params.set("includeDeactivated", "true");
    }
    if (filter?.targetKind) {
      params.set("targetKind", filter.targetKind);
    }
    if (filter?.watchlistId) {
      params.set("watchlistId", filter.watchlistId);
    }
    const qs = params.toString();
    return this.requestJson(`/api/watchlist-alerts${qs ? `?${qs}` : ""}`);
  }

  listWatchlistAlertBatches(
    limit = 50,
    watchlistAlertId?: string,
  ): Promise<readonly WatchlistAlertBatchEvent[]> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (watchlistAlertId) {
      params.set("watchlistAlertId", watchlistAlertId);
    }
    return this.requestJson(`/api/watchlist-alerts/batches?${params.toString()}`);
  }

  upsertWatchlistAlertRule(input: UpsertWatchlistAlertPayload): Promise<WatchlistAlertRule> {
    return this.requestJson("/api/watchlist-alerts", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  pauseWatchlistAlertRule(watchlistAlertId: string): Promise<WatchlistAlertRule> {
    return this.requestJson(
      `/api/watchlist-alerts/${encodeURIComponent(watchlistAlertId)}/pause`,
      { method: "POST" },
    );
  }

  resumeWatchlistAlertRule(watchlistAlertId: string): Promise<WatchlistAlertRule> {
    return this.requestJson(
      `/api/watchlist-alerts/${encodeURIComponent(watchlistAlertId)}/resume`,
      { method: "POST" },
    );
  }

  deactivateWatchlistAlertRule(watchlistAlertId: string): Promise<{
    readonly deleted: boolean;
    readonly watchlistAlert: WatchlistAlertRule;
  }> {
    return this.requestJson(
      `/api/watchlist-alerts/${encodeURIComponent(watchlistAlertId)}`,
      { method: "DELETE" },
    );
  }

  submitResearchJob(request: ResearchScanJobRequest): Promise<ResearchScanJobRecord> {
    return this.requestJson("/api/research/jobs", {
      method: "POST",
      body: JSON.stringify(request),
    });
  }

  listResearchJobs(limit?: number): Promise<readonly ResearchScanJobSummary[]> {
    const query = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
    return this.requestJson(`/api/research/jobs${query}`);
  }

  getResearchJob(jobId: string): Promise<ResearchScanJobRecord> {
    return this.requestJson(`/api/research/jobs/${encodeURIComponent(jobId)}`);
  }

  cancelResearchJob(jobId: string): Promise<ResearchScanJobRecord> {
    return this.requestJson(`/api/research/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  previewSizing(request: SizingPreviewRequest): Promise<SizingDecision> {
    return this.requestJson("/api/execution/sizing-preview", {
      method: "POST",
      body: JSON.stringify(request),
    });
  }

  listSubAccounts(): Promise<readonly SubAccountConfig[]> {
    return this.requestJson("/api/execution/accounts");
  }

  upsertSubAccount(config: SubAccountConfig): Promise<SubAccountConfig> {
    return this.requestJson("/api/execution/accounts", {
      method: "PUT",
      body: JSON.stringify(config),
    });
  }

  getAccountSummary(subAccountId = "paper-default"): Promise<SubAccountSummary> {
    return this.requestJson(`/api/execution/accounts/${encodeURIComponent(subAccountId)}/summary`);
  }

  listExecutionRounds(filter?: {
    readonly subAccountId?: string;
    readonly instrumentId?: string;
    readonly activeOnly?: boolean;
  }): Promise<readonly PositionRound[]> {
    const params = new URLSearchParams();
    if (filter?.subAccountId) params.set("subAccountId", filter.subAccountId);
    if (filter?.instrumentId) params.set("instrumentId", filter.instrumentId);
    if (filter?.activeOnly !== undefined) params.set("activeOnly", String(filter.activeOnly));
    const qs = params.toString();
    return this.requestJson(`/api/execution/rounds${qs ? `?${qs}` : ""}`);
  }

  listExecutionOrders(filter?: {
    readonly subAccountId?: string;
    readonly roundId?: string;
    readonly limit?: number;
  }): Promise<readonly ExecutionOrder[]> {
    const params = new URLSearchParams();
    if (filter?.subAccountId) params.set("subAccountId", filter.subAccountId);
    if (filter?.roundId) params.set("roundId", filter.roundId);
    if (filter?.limit !== undefined) params.set("limit", String(filter.limit));
    const qs = params.toString();
    return this.requestJson(`/api/execution/orders${qs ? `?${qs}` : ""}`);
  }

  listExecutionFills(filter?: {
    readonly subAccountId?: string;
    readonly roundId?: string;
    readonly limit?: number;
  }): Promise<readonly ExecutionFill[]> {
    const params = new URLSearchParams();
    if (filter?.subAccountId) params.set("subAccountId", filter.subAccountId);
    if (filter?.roundId) params.set("roundId", filter.roundId);
    if (filter?.limit !== undefined) params.set("limit", String(filter.limit));
    const qs = params.toString();
    return this.requestJson(`/api/execution/fills${qs ? `?${qs}` : ""}`);
  }

  listLedgerTransfers(filter?: {
    readonly subAccountId?: string;
    readonly roundId?: string;
    readonly limit?: number;
  }): Promise<readonly LedgerTransfer[]> {
    const params = new URLSearchParams();
    if (filter?.subAccountId) params.set("subAccountId", filter.subAccountId);
    if (filter?.roundId) params.set("roundId", filter.roundId);
    if (filter?.limit !== undefined) params.set("limit", String(filter.limit));
    const qs = params.toString();
    return this.requestJson(`/api/execution/ledger${qs ? `?${qs}` : ""}`);
  }

  listTradeJournal(filter?: {
    readonly subAccountId?: string;
    readonly limit?: number;
  }): Promise<readonly TradeJournalEntry[]> {
    const params = new URLSearchParams();
    if (filter?.subAccountId) params.set("subAccountId", filter.subAccountId);
    if (filter?.limit !== undefined) params.set("limit", String(filter.limit));
    const qs = params.toString();
    return this.requestJson(`/api/execution/journal${qs ? `?${qs}` : ""}`);
  }

  getTradeJournalSummary(subAccountId?: string): Promise<TradeJournalSummary> {
    const qs = subAccountId ? `?subAccountId=${encodeURIComponent(subAccountId)}` : "";
    return this.requestJson(`/api/execution/journal/summary${qs}`);
  }

  interveneExecution(intervention: ExecutionIntervention): Promise<ExecutionInterventionReceipt> {
    return this.requestJson("/api/execution/intervene", {
      method: "POST",
      body: JSON.stringify(intervention),
    });
  }

  reconcileExecutionVenue(subAccountId?: string): Promise<unknown> {
    return this.requestJson("/api/execution/reconcile", {
      method: "POST",
      body: JSON.stringify(subAccountId ? { subAccountId } : {}),
    });
  }

  listReconciliationReports(
    subAccountId?: string,
    limit?: number,
  ): Promise<readonly ReconciliationReport[]> {
    const params = new URLSearchParams();
    if (subAccountId) params.set("subAccountId", subAccountId);
    if (limit !== undefined) params.set("limit", String(limit));
    const qs = params.toString();
    return this.requestJson(`/api/execution/reconciliation-reports${qs ? `?${qs}` : ""}`);
  }

  setTradingMode(
    mode: SystemTradingMode,
    reason: string,
  ): Promise<{ readonly mode: SystemTradingMode }> {
    return this.requestJson("/api/system/mode", {
      method: "POST",
      body: JSON.stringify({ mode, reason }),
    });
  }

  submitBacktestJob(request: BacktestRequest): Promise<BacktestJobRecord> {
    return this.requestJson("/api/research/backtests", {
      method: "POST",
      body: JSON.stringify(request),
    });
  }

  listBacktestJobs(limit?: number): Promise<readonly BacktestJobSummary[]> {
    const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
    return this.requestJson(`/api/research/backtests${qs}`);
  }

  getBacktestJob(jobId: string): Promise<BacktestJobRecord> {
    return this.requestJson(`/api/research/backtests/${encodeURIComponent(jobId)}`);
  }

  cancelBacktestJob(jobId: string): Promise<BacktestJobRecord> {
    return this.requestJson(`/api/research/backtests/${encodeURIComponent(jobId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  createAgentReplaySession(request: AgentReplayRequest): Promise<AgentReplaySessionRecord> {
    return this.requestJson("/api/research/agent-replays", {
      method: "POST",
      body: JSON.stringify(request),
    });
  }

  listAgentReplaySessions(limit?: number): Promise<readonly AgentReplaySessionSummary[]> {
    const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
    return this.requestJson(`/api/research/agent-replays${qs}`);
  }

  getAgentReplaySession(sessionId: string): Promise<AgentReplaySessionRecord> {
    return this.requestJson(`/api/research/agent-replays/${encodeURIComponent(sessionId)}`);
  }

  submitAgentReplayDecision(
    sessionId: string,
    decision: AgentReplayDecisionInput,
  ): Promise<AgentReplaySessionRecord> {
    return this.requestJson(
      `/api/research/agent-replays/${encodeURIComponent(sessionId)}/decision`,
      {
        method: "POST",
        body: JSON.stringify(decision),
      },
    );
  }

  cancelAgentReplaySession(sessionId: string): Promise<AgentReplaySessionRecord> {
    return this.requestJson(
      `/api/research/agent-replays/${encodeURIComponent(sessionId)}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  }

  getExternalAgentActivity(): Promise<ExternalAgentActivitySummary> {
    return this.requestJson("/api/external-agent/activity");
  }

  getExternalAgentConnectInfo(): Promise<ExternalAgentConnectionInfo> {
    return this.requestJson("/api/external-agent/connect");
  }

  rotateExternalAgentToken(): Promise<ExternalAgentConnectionInfo> {
    return this.requestJson("/api/external-agent/rotate", {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  triggerWakeup(input: TriggerWakeupInput): Promise<TriggerWakeupResult> {
    return this.requestJson("/api/wakeups", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  getActiveWakeupFocus(markRead?: boolean): Promise<WakeupFocusState> {
    const query =
      markRead !== undefined ? `?markRead=${markRead ? "true" : "false"}` : "";
    return this.requestJson(`/api/wakeups/focus${query}`);
  }

  clearActiveWakeupFocus(): Promise<WakeupFocusState> {
    return this.requestJson("/api/wakeups/focus", {
      method: "DELETE",
    });
  }

  listWakeupEvents(filter?: {
    readonly limit?: number;
    readonly status?: WakeupStatus;
    readonly source?: WakeupSource;
    readonly instrumentId?: string;
  }): Promise<readonly WakeupEvent[]> {
    const params = new URLSearchParams();
    if (filter?.limit !== undefined) params.set("limit", String(filter.limit));
    if (filter?.status !== undefined) params.set("status", filter.status);
    if (filter?.source !== undefined) params.set("source", filter.source);
    if (filter?.instrumentId !== undefined) params.set("instrumentId", filter.instrumentId);
    const qs = params.toString();
    return this.requestJson(qs ? `/api/wakeups?${qs}` : "/api/wakeups");
  }

  updateWakeupStatus(wakeupId: string, input: UpdateWakeupStatusInput): Promise<WakeupEvent> {
    return this.requestJson(`/api/wakeups/${encodeURIComponent(wakeupId)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  }

  getWebhookState(limit?: number): Promise<WebhookState> {
    const query = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
    return this.requestJson(`/api/wakeups/webhook${query}`);
  }

  setWebhookConfig(input: SetWebhookConfigInput): Promise<WebhookState> {
    return this.requestJson("/api/wakeups/webhook", {
      method: "PUT",
      body: JSON.stringify(input),
    });
  }

  getNotificationConfig(deliveryLimit?: number): Promise<NotificationRoutingState> {
    const query =
      deliveryLimit !== undefined
        ? `?deliveryLimit=${encodeURIComponent(String(deliveryLimit))}`
        : "";
    return this.requestJson(`/api/notifications/config${query}`);
  }

  updateDesktopNotificationConfig(
    input: UpdateDesktopNotificationConfigInput,
  ): Promise<NotificationRoutingState> {
    return this.requestJson("/api/notifications/desktop", {
      method: "PUT",
      body: JSON.stringify(input),
    });
  }

  createNotificationReceiver(
    input: UpsertNotificationReceiverInput,
  ): Promise<NotificationRoutingState> {
    return this.requestJson("/api/notifications/receivers", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  updateNotificationReceiver(
    receiverId: string,
    input: UpsertNotificationReceiverInput,
  ): Promise<NotificationRoutingState> {
    return this.requestJson(
      `/api/notifications/receivers/${encodeURIComponent(receiverId)}`,
      {
        method: "PUT",
        body: JSON.stringify(input),
      },
    );
  }

  deleteNotificationReceiver(receiverId: string): Promise<NotificationRoutingState> {
    return this.requestJson(
      `/api/notifications/receivers/${encodeURIComponent(receiverId)}`,
      {
        method: "DELETE",
      },
    );
  }

  testNotificationReceiver(
    receiverId: string,
    input: TestNotificationReceiverInput = {},
  ): Promise<TestNotificationReceiverResult> {
    return this.requestJson(
      `/api/notifications/receivers/${encodeURIComponent(receiverId)}/test`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  }

  subscribeEvents(
    onEvent: (event: CoreEvent) => void,
    onStatus?: (status: WsConnectionStatus) => void,
  ): () => void {
    if (typeof WebSocket === "undefined") {
      onStatus?.("disconnected");
      return () => {};
    }

    let closed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = (): void => {
      if (closed) return;
      if (!this.config.humanToken || this.config.humanToken.trim().length === 0) {
        onStatus?.("disconnected");
        return;
      }
      onStatus?.("connecting");
      const url = new URL(this.config.wsUrl);
      url.searchParams.set("token", this.config.humanToken);
      const activeWs = new WebSocket(url.toString());
      ws = activeWs;

      activeWs.addEventListener("open", () => {
        if (!closed && ws === activeWs) {
          onStatus?.("connected");
        }
      });

      activeWs.addEventListener("message", (msg) => {
        if (closed || ws !== activeWs || typeof msg.data !== "string") return;
        try {
          const parsed = JSON.parse(msg.data) as CoreEvent;
          onEvent(parsed);
        } catch {
          // Ignore malformed event payloads
        }
      });

      activeWs.addEventListener("close", () => {
        if (closed || ws !== activeWs) return;
        onStatus?.("disconnected");
        reconnectTimer = setTimeout(connect, 2_000);
      });

      activeWs.addEventListener("error", () => {
        if (!closed && ws === activeWs) {
          onStatus?.("disconnected");
        }
      });
    };

    const restart = (): void => {
      if (closed) return;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        const old = ws;
        ws = null;
        old.close();
      }
      connect();
    };
    this.eventReconnectors.add(restart);

    connect();

    return () => {
      closed = true;
      this.eventReconnectors.delete(restart);
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        const old = ws;
        ws = null;
        old.close();
      }
      onStatus?.("disconnected");
    };
  }
}
