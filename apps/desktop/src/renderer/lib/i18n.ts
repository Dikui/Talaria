import type {
  AgentReplayActionType,
  AgentReplayDriverMode,
  AgentReplayExecutionOutcome,
  AgentReplayKeyLevelRole,
  AgentReplayRegimeLabel,
  AgentReplaySessionStatus,
  AlertRuleStatus,
  AnalysisConclusionScopeKind,
  AnalysisConclusionVerdict,
  AnalysisMode,
  AnomalyCategory,
  AnomalySeverity,
  AnomalySourceLayer,
  AuditDecision,
  AuditPrincipal,
  ChartOverlayKind,
  ComponentCheckStatus,
  ContractType,
  DerivativeCapabilityTier,
  DerivativeKind,
  DownloadRangePreset,
  EntryOrderType,
  FeedConnectionMode,
  HealthState,
  IndicatorAlertCondition,
  IndicatorConditionOperator,
  IndicatorOperand,
  IndicatorPriceField,
  LedgerAccountCode,
  LedgerTransferStatus,
  NotificationDomain,
  OrderPurpose,
  OutputSource,
  PluginSignalDirection,
  Principal,
  ProposalDraft,
  ProposalDraftKind,
  ReconciliationDiscrepancy,
  ReconciliationReport,
  SystemTradingMode,
  Timeframe,
  TradeDirection,
  TradeJournalComplianceStatus,
  WakeupSource,
  WakeupStatus,
  WebhookReceiverFormat,
} from "@talaria/types";
import enVelaLocale from "@talaria/vela/locales/en";
import zhHansVelaLocale from "@talaria/vela/locales/zh-Hans";
import type { PersistentDrawingTool } from "../../chart/overlay-drawing-codec.js";
export {
  formatSubAccountModeLabel,
  formatSubAccountOptionLabel,
  localizeSubAccountDisplayName,
  localizeAgentReplayOutcomeDetail,
  localizeAgentReplayRationale,
  localizeAlertTriggerMessage,
  localizeAnalysisMode,
  localizeAuditAction,
  localizeAuditReason,
  localizeCoverageWarning,
  localizeDownloadStep,
  localizeHealthAnomalyMessage,
  localizeHealthResolutionReason,
  localizeHealthSummaryNotice,
  localizeInterventionSummary,
  localizeOverlayKind,
  localizePluginOverlayTitle,
  localizeReconciliationDiscrepancyMessage,
  localizeSystemTradingMode,
  localizeWakeupMessage,
} from "../../shared/localize-runtime.js";
import type { PluginDescriptor } from "./gateway-client.js";
import type { DesktopDaemonState } from "../../shared/bridge.js";
import {
  RAW_MARKET_DATA_PLUGIN_IDS,
  type MarketDataSubpaneKey,
} from "./market-data-subpanes.js";
import type {
  UpstreamFeedHealthState,
  UpstreamFeedHealthSummary,
} from "./chart-telemetry.js";

export type WorkbenchLocale = "zh-CN" | "en";

export const LOCALE_STORAGE_KEY = "talaria.locale" as const;

export type OverlayKindGroupKey =
  | "KEY_LEVEL"
  | "MARKET_STRUCTURE"
  | "TRENDLINE"
  | "CHANNEL"
  | "ANNOTATION"
  | "DRAWING";

export type DrawingToolGroupKey =
  | "levels"
  | "lines"
  | "channels"
  | "fibonacci"
  | "shapes"
  | "forecast"
  | "annotations";

export interface WorkbenchMessages {
  readonly documentTitle: string;
  readonly connectingDaemon: string;
  readonly unableToConnectTitle: string;

  readonly brandSub: string;
  readonly instrumentLabel: string;
  readonly instrumentAria: string;
  readonly venuePickerAria: string;
  readonly pickerDialogTitle: string;
  readonly pickerExchangeHeading: string;
  readonly pickerMarketsHeading: string;
  readonly venueActiveBadge: string;
  readonly venueReservedBadge: string;
  readonly searchMarketsPlaceholder: string;
  readonly syncMarketsBtn: string;
  readonly syncingMarketsBtn: string;
  filterAllMarkets(count: number): string;
  filterCatalogOnly(count: number): string;
  contractFilterAll(count: number): string;
  contractFilterPerpetual(count: number): string;
  contractFilterSpot(count: number): string;
  readonly contractTypes: Readonly<Record<ContractType, string>>;
  readonly inCatalogBadge: string;
  readonly currentInstrumentBadge: string;
  readonly selectInstrumentBtn: string;
  reservedVenueNotice(venueName: string): string;
  readonly switchToOkxBtn: string;
  readonly switchToBinanceBtn: string;
  readonly emptyMarketsMatch: string;
  tickAndStepMeta(priceTick: string, qtyStep: string): string;
  readonly openDownloadsBtn: string;
  readonly quickDownloadBtn: string;
  readonly downloadsDialogTitle: string;
  readonly downloadVenueLabel: string;
  readonly downloadInstrumentLabel: string;
  downloadInstrumentTruncatedHint(shown: number, total: number): string;
  readonly downloadRangeLabel: string;
  readonly downloadRangePresets: Readonly<Record<DownloadRangePreset, string>>;
  readonly downloadTimeframesLabel: string;
  readonly downloadTimeframesCommonBtn: string;
  readonly downloadTimeframesAllBtn: string;
  readonly downloadIncludeDerivativesLabel: string;
  readonly downloadDerivGranularitiesLabel: string;
  readonly downloadDerivMatchBarsBtn: string;
  readonly downloadDerivAllBtn: string;
  readonly downloadDerivGranularitiesHint: string;
  readonly okxOiLsCoverageHint: string;
  readonly venueCapabilityHeading: string;
  readonly venueCapabilityBarsLabel: string;
  readonly venueCapabilityDerivativesLabel: string;
  readonly venueCapabilityDerivativesSkippedNote: string;
  readonly venueCapabilityTakerBuyYes: string;
  readonly venueCapabilityTakerBuyNo: string;
  readonly venueCapabilitySpotOnlyNote: string;
  readonly venueCapabilityTiers: Readonly<Record<DerivativeCapabilityTier, string>>;
  venueCapabilityGranularityLabel(granularity: string, fundingIntervalHours?: number): string;
  venueCapabilitySince(dateStr: string): string;
  venueCapabilityLookbackDays(days: number): string;
  venueCapabilityMaxPoints(pts: number): string;
  readonly derivativeKindLabels: Readonly<Record<DerivativeKind, string>>;
  readonly startDownloadBtn: string;
  readonly startingDownloadBtn: string;
  readonly newDownloadHeading: string;
  downloadsHeaderArchiveSummary(datasetCount: number, totalSizeLabel: string): string;
  readonly localDatasetsHeading: string;
  readonly emptyLocalDatasets: string;
  readonly syncAllDatasetsBtn: string;
  readonly syncingDatasetsBtn: string;
  readonly syncDatasetBtn: string;
  readonly datasetGapBadge: string;
  readonly datasetGapBadgeTooltip: string;
  readonly datasetCompleteBadge: string;
  readonly datasetCompleteBadgeTooltip: string;
  readonly datasetPendingSyncBadge: string;
  datasetPendingSyncTooltip(laggingTimeframes: number, totalTimeframes: number): string;
  readonly datasetTfPendingSyncTag: string;
  datasetTfBehindCount(missingBars: number): string;
  readonly expandDetailsBtn: string;
  readonly collapseDetailsBtn: string;
  readonly datasetDetailTabAll: string;
  datasetDetailTabBars(count: number): string;
  datasetDetailTabDerivs(covered: number, total: number): string;
  readonly datasetTimeframesSubheading: string;
  readonly datasetDerivsSubheading: string;
  datasetDerivAllGransSummary(first: string, last: string, count: number): string;
  readonly viewingCacheHeading: string;
  readonly viewingCachePolicyBadge: string;
  readonly viewingCacheEmpty: string;
  viewingCacheSummary(instruments: number, bars: number, totalRows: number, sizeLabel: string): string;
  readonly clearViewingCacheBtn: string;
  readonly clearingViewingCacheBtn: string;
  readonly confirmClearViewingCachePrompt: string;
  readonly confirmClearViewingCacheBtn: string;
  readonly cancelBtn: string;
  viewingCacheClearedBanner(rows: number, instruments: number): string;
  readonly deleteDatasetBtn: string;
  readonly deletingDatasetBtn: string;
  deleteDatasetConfirmPrompt(instrumentId: string): string;
  readonly confirmDeleteDatasetBtn: string;
  datasetDeletedBanner(instrumentId: string, freedSizeLabel: string): string;
  syncFeedbackBanner(enqueuedCount: number, upToDateIds: readonly string[]): string;
  datasetMetaSummary(
    barsCount: number,
    sizeLabel: string,
    derivCoveredCount?: number,
    derivTotalCount?: number,
    legacyHasDerivatives?: boolean,
  ): string;
  readonly datasetCoverageMissingBadge: string;
  readonly datasetCoverageUnavailableBadge: string;
  readonly datasetCoverageSpotNote: string;
  datasetCoverageLegacyRange(startYmd: string, endYmd: string): string;
  datasetBarsChipCount(count: number): string;
  datasetDerivRowCount(count: number): string;
  readonly chartGapSyncingBadge: string;
  readonly chartGapDetectedBadge: string;
  chartGapTooltip(gapCount: number): string;
  readonly chartViewingGapDetectedBadge: string;
  chartViewingGapTooltip(gapCount: number): string;
  chartStaleBarsBadge(missingClosedCount: number): string;
  chartStaleBarsTooltip(latestLabel: string, missingClosedCount: number): string;
  readonly downloadJobsHeading: string;
  downloadActiveJobsBadge(activeCount: number): string;
  readonly emptyDownloadJobs: string;
  readonly downloadStateLabels: Readonly<
    Record<"QUEUED" | "RUNNING" | "PAUSED" | "COMPLETED" | "FAILED" | "CANCELLED", string>
  >;
  readonly downloadSourceLabels: Readonly<Record<"HUMAN" | "SCRIPT" | "AI", string>>;
  readonly pauseJobBtn: string;
  readonly resumeJobBtn: string;
  readonly cancelJobBtn: string;
  downloadStatsSummary(bars: number, derivs: number, sizeLabel: string): string;
  readonly downloadCoveragePrefix: string;
  readonly feedStatus: Readonly<Record<FeedConnectionMode, string>>;
  feedStatusTooltip(mode: FeedConnectionMode, detail?: string): string;
  readonly derivMark: string;
  readonly derivIndex: string;
  readonly derivBasis: string;
  readonly derivFunding: string;
  readonly derivOi: string;
  readonly derivTopLs: string;
  pinCollectorBtn(pinned: boolean, count: number, max: number): string;
  readonly pinCollectorTitle: string;
  pinnedListToggleTitle: string;
  pinnedListHeading: string;
  unpinInstrumentAria(instrumentId: string): string;
  coveragePerpBadge(count: number): string;
  readonly coveragePerpBadgeTooltip: string;
  readonly coverageBarsTitle: string;
  coverageBarsRangeText(earliestLabel: string, latestLabel: string, count: number): string;
  readonly coverageBarsEmpty: string;
  readonly coverageDerivativesTitle: string;
  coverageDerivativesArchivedText(
    earliestLabel: string,
    latestLabel: string,
    coveredCount: number,
    totalCount: number,
  ): string;
  coverageDerivativesArchivedLegacyText(earliestLabel: string, latestLabel: string): string;
  coverageDerivativesViewingCacheText(windowSummary: string): string;
  coverageDerivativesVenueWindow(venueLabel: string, detail: string): string;
  readonly coverageDerivativesGenericWindow: string;
  readonly coverageDerivativesGapNote: string;
  readonly coverageDownloadHistoryBtn: string;
  coverageSpotBadge(count: number): string;
  readonly coverageSpotBadgeTooltip: string;
  readonly storageTierArchivedBadge: string;
  readonly storageTierArchivedTooltip: string;
  readonly storageTierViewingCacheBadge: string;
  readonly storageTierViewingCacheTooltip: string;
  readonly timeframeAria: string;
  readonly timeframeSelectAria: string;
  readonly chartTimeframesAria: string;
  timeframeTooltip(tf: Timeframe): string;
  readonly wsLive: string;
  readonly wsConnecting: string;
  readonly wsHttp: string;
  readonly localConnLive: string;
  readonly localConnConnecting: string;
  readonly localConnOffline: string;
  localConnTooltip(status: "connected" | "connecting" | "disconnected"): string;
  readonly upstreamLabels: Readonly<Record<UpstreamFeedHealthState, string>>;
  upstreamTooltip(summary: UpstreamFeedHealthSummary): string;
  gapHudBadge(gapCount: number, missingBars: number): string;
  gapHudTooltip(lines: readonly string[]): string;
  tailLagBadge(durationLabel: string, latestLabel: string): string;
  tailLagTooltip(latestLabel: string, expectedLabel: string, missingClosedBars: number): string;
  readonly statusbarRefreshBtn: string;
  readonly statusbarRefreshing: string;
  readonly statusbarRefreshTooltip: string;
  readonly systemMode: Readonly<Record<SystemTradingMode, string>>;
  readonly keepDaemon: string;
  readonly newChartBtn: string;
  readonly newChartTitle: string;
  readonly resetLayoutBtn: string;
  readonly resetLayoutTitle: string;
  readonly chartWorkspaceAria: string;
  readonly paneMaximizeAria: string;
  readonly paneRestoreAria: string;
  readonly linkMenuLabel: string;
  readonly linkMenuAria: string;
  readonly linkMenuTitle: string;
  readonly linkageItems: Readonly<
    Record<
      "symbol" | "timeframe" | "crosshair" | "viewport" | "drawings",
      { readonly label: string; readonly title: string }
    >
  >;
  readonly paneFocusedBadge: string;
  readonly paneSwitchSymbolAria: string;
  readonly paneCloseAria: string;
  readonly lightMode: string;
  readonly darkMode: string;
  readonly localeButtonText: string;
  readonly localeButtonAria: string;
  readonly triggerLatchingStop: string;
  readonly manualStopReason: string;
  readonly emergencyStopBtn: string;
  readonly emergencyStopPendingBtn: string;
  readonly emergencyStopUnconfirmedBtn: string;
  readonly emergencyStopLockedBtn: string;
  readonly emergencyStopTooltip: string;
  readonly emergencyStopUnconfirmedTooltip: string;
  readonly emergencyStopLockedTooltip: string;
  readonly stopModePending: string;
  readonly stopModeUnconfirmed: string;
  readonly stopModeLocked: string;
  readonly latchedStopTitle: string;
  readonly latchedStopBody: string;
  readonly unlockSystem: string;
  readonly unlockConfirmTitle: string;
  readonly unlockConfirmBody: string;
  readonly unlockConfirmAuditNote: string;
  readonly unlockConfirmBtn: string;
  readonly unlockConfirmPendingBtn: string;
  stopUnconfirmedError(actualMode?: string): string;
  readonly unlockStillLockedError: string;
  readonly auditRefreshFailedPrefix: string;
  readonly gatewayModeApiUnavailable: string;
  modeSwitchMismatchError(expected: string, actual: string): string;
  readonly gatewayErrorPrefix: string;
  readonly dismissErrorAria: string;
  readonly retry: string;

  readonly panelChart: string;
  panelChartExtra(seq: number): string;
  readonly panelPluginsOverlays: string;
  readonly panelAlertsAudit: string;
  readonly panelDraftInbox: string;
  readonly mobileTabsAria: string;
  readonly mobileChart: string;
  readonly mobilePlugins: string;
  mobileDrafts(count: number): string;
  readonly mobileAlerts: string;

  readonly loadingBars: string;
  readonly noBars: string;
  readonly loadMoreHistoryBtn: string;
  readonly loadingMoreHistoryBtn: string;
  readonly historyEarliestBtn: string;
  readonly loadMoreHistoryTitle: string;
  readonly historyEarliestTitle: string;
  readonly switchingTimeframeBadge: string;
  readonly priceScaleLogBtn: string;
  readonly priceScaleLogAria: string;
  readonly priceScaleLinearAria: string;
  readonly priceScaleSwitchToLogTooltip: string;
  readonly priceScaleSwitchToLinearTooltip: string;
  readonly chartVolumeBtn: string;
  readonly chartVolumeOnAria: string;
  readonly chartVolumeOffAria: string;
  readonly chartVolumeHideTooltip: string;
  readonly chartVolumeShowTooltip: string;
  readonly marketDataPopoverTitle: string;
  readonly marketDataClearBtn: string;
  readonly marketDataPerpOnlyTooltip: string;
  readonly marketDataOptions: Readonly<Record<MarketDataSubpaneKey, string>>;
  readonly marketDataOptionTooltips: Readonly<Record<MarketDataSubpaneKey, string>>;
  readonly ohlc: {
    readonly open: string;
    readonly high: string;
    readonly low: string;
    readonly close: string;
  };
  readonly chartEnginePrefix: string;
  chartMetaSummary(
    instrumentId: string,
    timeframe: string,
    barCount: number,
    overlayCount: number,
  ): string;

  readonly pluginsTitle: string;
  pluginsLoadedCount(count: number): string;
  readonly pluginOn: string;
  readonly pluginOff: string;
  pluginToggleAria(pluginId: string): string;
  readonly pluginGroupIndicators: string;
  readonly pluginGroupStructures: string;
  readonly pluginGroupSignals: string;
  readonly pluginKindSignalMonitor: string;
  readonly pluginMarketDataSeparationNote: string;
  readonly applyBtn: string;
  mustBeInteger(label: string): string;
  readonly overlaysTitle: string;
  overlaysShownCount(shown: number, total: number): string;
  readonly sourceFilterLabel: string;
  readonly kindFilterLabel: string;
  readonly outputSources: Readonly<Record<OutputSource, string>>;
  readonly kindGroups: Readonly<Record<OverlayKindGroupKey, string>>;
  readonly overlayKinds: Readonly<Record<ChartOverlayKind, string>>;
  readonly keyLevelTitlePlaceholder: string;
  readonly keyLevelTitleAria: string;
  readonly keyLevelPricePlaceholder: string;
  readonly keyLevelPriceAria: string;
  readonly addHumanLevelBtn: string;
  readonly keyLevelTitleRequired: string;
  readonly emptyOverlays: string;
  lineageSummary(prevSourceLabel: string, curSourceLabel: string, parentId: string): string;
  lineageRootTitle(rootId: string): string;
  readonly humanSuffix: string;
  editTitleAria(overlayId: string): string;
  editPriceAria(overlayId: string): string;
  readonly editAsHumanBtn: string;
  readonly briefingsTitle: string;
  briefingsCount(count: number): string;
  readonly briefingsShowArchivedBtn: string;
  readonly briefingsHideArchivedBtn: string;
  readonly briefingArchivedBadge: string;
  readonly briefingRationaleLabel: string;
  readonly briefingCreatedAtLabel: string;
  readonly briefingAuthorLabel: string;
  readonly briefingEvidenceLabel: string;
  readonly emptyBriefings: string;
  readonly clearAiOutputsBtn: string;
  readonly clearingAiOutputsBtn: string;
  readonly deactivateBtn: string;
  readonly scriptProtectedBadge: string;
  sourceToggleAria(label: string, active: boolean): string;

  readonly draftInboxTitle: string;
  pendingDraftsCount(count: number): string;
  readonly emptyDrafts: string;
  readonly draftKinds: Readonly<Record<ProposalDraftKind, string>>;
  snapshotBtn(snapshotId: string): string;
  readonly confirmPromoteBtn: string;
  readonly discardBtn: string;
  snapshotInspectorTitle(snapshotId: string): string;
  readonly closeBtn: string;
  snapshotStats(bars: number, derivatives: number, cutoffIso: string): string;
  localizeSnapshotReason(reason: string): string;
  readonly snapshotReplayReadonlyBadge: string;
  readonly snapshotReplayCutoffLabel: string;
  readonly snapshotReplayReasonLabel: string;
  readonly snapshotReplayParamRecorded: string;
  readonly snapshotReplayParamFallback: string;
  snapshotReplayPluginWarnings(count: number): string;
  readonly snapshotReplayExitBtn: string;
  readonly snapshotReplayReadonlyTooltip: string;
  readonly freezeSnapshotBtn: string;
  readonly freezingSnapshotBtn: string;
  readonly freezeSnapshotTooltip: string;
  readonly snapshotsTitle: string;
  snapshotsCount(count: number): string;
  readonly emptySnapshots: string;
  readonly snapshotReasonFilterAria: string;
  readonly snapshotReasonFilterAll: string;
  readonly snapshotReplayBtn: string;
  readonly snapshotFreezeCurrentBtn: string;

  readonly alertsTitle: string;
  activeAlertsCount(count: number): string;
  readonly alertNamePlaceholder: string;
  readonly alertNameAria: string;
  readonly alertKindAria: string;
  readonly alertConditions: {
    readonly price_cross_above: string;
    readonly price_cross_below: string;
    readonly overlay_touch: string;
    readonly plugin_signal: string;
    readonly indicator_condition: string;
  };
  readonly indicatorAlert: {
    readonly lhsLabel: string;
    readonly rhsLabel: string;
    readonly opLabel: string;
    readonly operandKindLabel: string;
    readonly indicatorLabel: string;
    readonly seriesLabel: string;
    readonly priceFieldLabel: string;
    readonly constantPlaceholder: string;
    readonly paramsHint: string;
    readonly evaluationModeNote: string;
    readonly onBarCloseBadge: string;
    readonly emptyIndicators: string;
    readonly requiredError: string;
    readonly invalidConstantError: string;
    readonly prefillActiveBadge: string;
    readonly clearPrefillBtn: string;
    readonly classicBadge: string;
    readonly customBadge: string;
    readonly noSeriesParams: string;
    readonly operators: Readonly<Record<IndicatorConditionOperator, string>>;
    readonly operandKinds: Readonly<Record<"series" | "price" | "constant", string>>;
    readonly priceFields: Readonly<Record<IndicatorPriceField, string>>;
  };
  readonly alertTargetOverlayPlaceholder: string;
  readonly alertTargetPricePlaceholder: string;
  readonly alertTargetAria: string;
  readonly alertPluginAria: string;
  readonly alertSignalAria: string;
  readonly alertSignalAllOption: string;
  readonly emptySignalPlugins: string;
  readonly alertPluginDisabledWarning: string;
  readonly alertPluginDisabledBadge: string;
  readonly alertPluginDisabledShort: string;
  readonly signalDirections: Readonly<Record<PluginSignalDirection, string>>;
  readonly createAlertBtn: string;
  readonly alertRequiredError: string;
  readonly alertSignalRequiredError: string;
  readonly emptyAlerts: string;
  readonly alertStatuses: Readonly<Record<AlertRuleStatus, string>>;
  readonly alertTriggerOnceBadge: string;
  readonly alertsHealthPausedBanner: (instrumentId: string) => string;
  readonly alertsHealthPausedAction: string;
  readonly alertHealthPausedBadge: string;
  readonly pauseBtn: string;
  readonly resumeBtn: string;
  readonly disableBtn: string;
  alertSourceScopeHint(sourceLabel: string): string;
  readonly alertSourceFilterAll: string;
  readonly triggersTitle: string;
  readonly emptyTriggers: string;
  readonly auditTitle: string;
  recentAuditsCount(count: number): string;
  readonly emptyAudits: string;
  readonly auditDecisions: Readonly<Record<AuditDecision, string>>;
  localizeAuditPrincipal(principal: AuditPrincipal): string;

  readonly railChart: string;
  readonly railPlugins: string;
  readonly railOverlays: string;
  readonly railDrafts: string;
  readonly railAlerts: string;
  readonly railAudit: string;
  readonly railData: string;
  readonly railDaemon: string;

  readonly inspectorPluginsTab: string;
  readonly inspectorOverlaysTab: string;
  readonly inspectorDraftsTab: string;
  readonly inspectorResearchTab: string;
  readonly researchTitle: string;
  readonly researchPanel: {
    readonly instrumentLabel: string;
    readonly timeframeLabel: string;
    readonly rangeLabel: string;
    readonly preset7d: string;
    readonly preset30d: string;
    readonly preset90d: string;
    readonly startDateLabel: string;
    readonly endDateLabel: string;
    readonly horizonBarsLabel: string;
    readonly pluginsLabel: string;
    readonly pluginsSearchPlaceholder: string;
    readonly classicGroupLabel: string;
    readonly customGroupLabel: string;
    showAllPluginsBtn(count: number): string;
    selectedCountBadge(count: number): string;
    readonly conditionsTitle: string;
    readonly addConditionBtn: string;
    readonly removeConditionAria: string;
    readonly emptyConditionsHint: string;
    readonly conditionSelectError: string;
    readonly parameterSetsTitle: string;
    readonly addSetBtn: string;
    readonly removeSetAria: string;
    readonly setLabelPlaceholder: string;
    defaultSetLabel(index: number): string;
    readonly noParamsLabel: string;
    readonly runScanBtn: string;
    readonly submittingBtn: string;
    readonly cancelScanBtn: string;
    readonly cancellingBtn: string;
    estimatedDurationHint(estimatedBars: number, setsCount: number): string;
    readonly jobStatus: Readonly<
      Record<"queued" | "running" | "completed" | "cancelled" | "failed", string>
    >;
    progressSummary(
      completedSets: number,
      totalSets: number,
      barsProcessed: number,
      totalBars: number,
    ): string;
    readonly recentJobsTitle: string;
    readonly warningsHeading: string;
    warningsShowAllBtn(count: number): string;
    readonly warningsCollapseBtn: string;
    warningsMoreCount(count: number): string;
    readonly summaryTitle: string;
    readonly metricTriggers: string;
    readonly metricEvaluated: string;
    readonly metricTouchRate: string;
    readonly metricBounceRate: string;
    readonly metricBreakRate: string;
    readonly metricMeanMfe: string;
    readonly metricMedianMfe: string;
    readonly metricMeanMae: string;
    readonly metricMedianMae: string;
    readonly distributionTitle: string;
    readonly mfeLegend: string;
    readonly maeLegend: string;
    readonly comparisonTitle: string;
    readonly colSet: string;
    readonly colTriggers: string;
    readonly colTouchRate: string;
    readonly colBounceRate: string;
    readonly colBreakRate: string;
    readonly colMeanMfe: string;
    readonly colMeanMae: string;
    hitsTitle(count: number): string;
    readonly emptyHitsTitle: string;
    readonly emptyHitsBody: string;
    readonly selectPluginError: string;
    readonly invalidRangeError: string;
    readonly apiUnavailableError: string;
    readonly hitOutcomeTouched: string;
    readonly hitOutcomeBounced: string;
    readonly hitOutcomeBroken: string;
    readonly hitOutcomeUntouched: string;
    readonly jumpToChartHint: string;
    readonly directions: Readonly<Record<"bullish" | "bearish" | "neutral", string>>;
    readonly hitKinds: Readonly<Record<"structure" | "signal", string>>;
  };
  readonly closeInspectorAria: string;
  pluginConfigBtnAria(pluginId: string): string;

  bottomAlertsTab(count: number): string;
  bottomTriggersTab(count: number): string;
  bottomSnapshotsTab(count: number): string;
  bottomAuditTab(count: number): string;
  readonly toggleBottomConsoleAria: string;

  readonly toolbarIndicatorsBtn: string;
  readonly toolbarOverlaysBtn: string;
  readonly quickPluginsLabel: string;
  readonly quickSourcesLabel: string;
  readonly settingsBtnAria: string;
  readonly settingsThemeLabel: string;
  readonly settingsLocaleLabel: string;
  readonly settingsNotificationsLabel: string;
  readonly chartEngineAttributionPrefix: string;
  readonly gatewayFallbackVenue: string;
  readonly externalAiBtnAria: (status: "online" | "idle" | "disconnected", count: number) => string;
  readonly statusbarHealthHealthyLabel: string;
  readonly statusbarHealthDegradedLabel: string;
  readonly statusbarHealthUnhealthyLabel: string;
  readonly statusbarReconnectShort: (count: number) => string;
  readonly daemonStatusBannerHint: (state: Exclude<DesktopDaemonState, "running">) => string;
  daemonStatusLabel(on: boolean): string;
  readonly backgroundModeOnBadge: string;
  readonly backgroundModeOffBadge: string;
  readonly backgroundModeHint: string;
  readonly daemonStateLabels: Readonly<Record<DesktopDaemonState, string>>;
  readonly recoverDaemonBtn: string;
  readonly recoveringDaemonBtn: string;
  readonly spotDepthEmpty: string;
  readonly orderBookDepthTitle: string;

  readonly drawingToolbarAria: string;
  readonly drawingToolSelect: string;
  readonly drawingToolHline: string;
  readonly drawingToolTrendline: string;
  readonly drawingToolBox: string;
  readonly drawingToolChannel: string;
  readonly drawingToolText: string;
  readonly drawingToolGroups: Readonly<Record<DrawingToolGroupKey, string>>;
  readonly drawingTools: Readonly<Record<PersistentDrawingTool, string>>;
  drawingGroupMoreAria(groupLabel: string): string;
  readonly drawingToolMeasure: string;
  readonly drawingToolEraser: string;
  drawingToolMagnet(mode: "off" | "weak" | "strong"): string;
  drawingToolStayMode(on: boolean): string;
  readonly drawingToolUndo: string;
  readonly drawingToolRedo: string;
  readonly scriptOverlayProtectedNotice: string;
  readonly externalAiConnect: {
    readonly triggerLabel: string;
    readonly modalTitle: string;
    readonly closeBtn: string;
    readonly refreshBtn: string;
    readonly retryBtn: string;
    readonly daemonStatusLabel: string;
    readonly daemonRunning: string;
    readonly daemonDisconnected: string;
    readonly daemonConnecting: string;
    readonly activityHeading: string;
    readonly statusOnline: (count: number) => string;
    readonly statusIdle: string;
    readonly statusDisconnected: string;
    readonly mcpClientsLabel: string;
    readonly wsClientsLabel: string;
    readonly latestActivityLabel: string;
    readonly noActivityYet: string;
    readonly endpointHeading: string;
    readonly mcpUrlLabel: string;
    readonly copyUrlBtn: string;
    readonly credentialLabel: string;
    readonly showTokenBtn: string;
    readonly hideTokenBtn: string;
    readonly copyTokenBtn: string;
    readonly rotateTokenBtn: string;
    readonly rotatingTokenBtn: string;
    readonly rotatedAtLabel: (timeStr: string) => string;
    readonly rotateHint: string;
    readonly rotateSuccess: string;
    readonly snippetsHeading: string;
    readonly configPathLabel: string;
    readonly copySnippetBtn: string;
    readonly copiedBadge: string;
    readonly disconnectedNotice: string;
    readonly unavailableNotice: string;
    readonly activeClientsTitle: string;
  };
  readonly wakeup: {
    readonly barLabel: string;
    readonly triggerBtn: string;
    readonly triggerAria: string;
    readonly triggerDisabledTooltip: string;
    readonly composerTitle: string;
    readonly targetLabel: string;
    readonly targetCurrentChartHint: string;
    readonly anchorLabel: string;
    readonly scopeLabel: string;
    readonly intentLabel: string;
    readonly pickOnChartBtn: string;
    readonly repickBtn: string;
    readonly rightClickHint: string;
    readonly sendBtn: string;
    readonly cancelBtn: string;
    readonly closeBtnAria: string;
    readonly dismissFeedbackBtn: string;
    readonly sendDisabledNoAnchor: string;
    readonly sendDisabledMismatch: string;
    readonly accountModeIndependent: (modeLabel: string) => string;
    readonly accountModeLabels: Readonly<Record<"backtest" | "paper" | "live", string>>;
    readonly mismatchBanner: (origin: string) => string;
    readonly keepOriginalChartBtn: string;
    readonly originalChartBoundNotice: (origin: string) => string;
    readonly pickBannerBadge: string;
    readonly pickBannerHintSingle: string;
    readonly pickBannerHintRange: string;
    readonly pickBannerEmpty: string;
    readonly pickDoneBtn: string;
    readonly activeBannerBadge: string;
    readonly activeBannerNoConclusion: string;
    readonly recentTitle: string;
    readonly selectHint: string;
    readonly selectHintSingle: string;
    readonly selectHintRange: string;
    readonly pickModeLabel: string;
    readonly pickModeOff: string;
    readonly pickModeSingle: string;
    readonly pickModeRange: string;
    readonly pickModeOffHint: string;
    readonly pickModeSingleHint: string;
    readonly pickModeRangeHint: string;
    readonly clearSelectionBtn: string;
    readonly modeLive: string;
    readonly modeBacktest: string;
    readonly modeLiveHint: string;
    readonly modeBacktestHint: string;
    readonly notePlaceholder: string;
    readonly wakeAiBtn: string;
    readonly wakingBtn: string;
    readonly focusLabel: string;
    readonly focusIdle: string;
    readonly statusLabels: Readonly<Record<WakeupStatus, string>>;
    readonly sourceLabels: Readonly<Record<WakeupSource, string>>;
    readonly offlineGuidance: string;
    readonly onlineSuccess: (wakeupId: string, webhookQueued: boolean) => string;
    readonly clipboardCopiedSuffix: string;
    readonly clipboardFallbackNotice: string;
    readonly openConnectBtn: string;
    readonly webhookBtn: string;
    readonly webhookOn: string;
    readonly webhookOff: string;
    readonly webhookTitle: string;
    readonly webhookEnabledLabel: string;
    readonly webhookUrlLabel: string;
    readonly webhookUrlPlaceholder: string;
    readonly webhookSaveBtn: string;
    readonly webhookSavingBtn: string;
    readonly webhookSavedNotice: string;
    readonly webhookDeliveriesTitle: string;
    readonly webhookNoDeliveries: string;
    readonly historyToggle: (count: number) => string;
    readonly historyTitle: string;
    readonly resultSummaryLabel: string;
    readonly closedWithoutConclusionBadge: string;
    readonly emptyWakeups: string;
    readonly clearFocusBtn: string;
    readonly markCompletedBtn: string;
    readonly inspectSnapshotBtn: string;
    readonly singleBarTag: string;
    readonly barRangeTag: (count: number) => string;
    readonly overlayTag: string;
    readonly cutoffLabel: string;
    readonly batchWakeupBadge: (count: number) => string;
    readonly suppressedWakeupBadge: (count: number) => string;
    readonly openCollabRecordsBtn: (count: number) => string;
    readonly openCollabWebhookBtn: string;
  };
  readonly systemHealthUi: {
    readonly pillLabels: Readonly<Record<HealthState, string>>;
    readonly pillAria: (state: HealthState, activeCount: number) => string;
    readonly tooltipHealthy: string;
    readonly tooltipAffectedInstruments: (instruments: readonly string[]) => string;
    readonly tooltipAffectedFeeds: (feeds: readonly string[]) => string;
    readonly panelTitle: string;
    readonly panelSubtitle: string;
    readonly refreshBtn: string;
    readonly refreshingBtn: string;
    readonly refreshedBtn: string;
    readonly refreshFailedBtn: string;
    readonly testNotificationBtn: string;
    readonly testNotificationSendingBtn: string;
    readonly testNotificationSentBtn: string;
    readonly testNotificationFailedBtn: string;
    readonly testNotificationFailedHint: (detail?: string) => string;
    readonly closeBtnAria: string;
    readonly updatedLabel: (timeStr: string) => string;
    readonly affectedInstrumentsHeading: string;
    readonly checksHeading: (count: number) => string;
    readonly checksEmpty: string;
    readonly checkStatusLabels: Readonly<Record<ComponentCheckStatus, string>>;
    readonly layerLabels: Readonly<Record<AnomalySourceLayer, string>>;
    readonly anomaliesHeading: string;
    readonly statusActiveTab: (count: number) => string;
    readonly statusResolvedTab: (count: number) => string;
    readonly categoryAll: string;
    readonly categoryLabels: Readonly<Record<AnomalyCategory, string>>;
    readonly instrumentAll: string;
    readonly severityLabels: Readonly<Record<AnomalySeverity, string>>;
    readonly emptyHealthyTitle: string;
    readonly emptyHealthyBody: string;
    readonly emptyFilteredBody: string;
    readonly emptyResolvedBody: string;
    readonly occurrencesLabel: (count: number) => string;
    readonly firstSeenLabel: string;
    readonly lastSeenLabel: string;
    readonly resolvedAtLabel: string;
    readonly reasonLabel: string;
    readonly focusInstrumentBtn: string;
    readonly openDownloadsBtn: string;
    readonly groupToggleAria: (categoryLabel: string, expanded: boolean) => string;
    readonly openNotificationSettingsBtn: string;
  };
  readonly notificationsUi: {
    readonly triggerLabel: string;
    readonly triggerTooltip: string;
    readonly modalTitle: string;
    readonly closeBtn: string;
    readonly desktopSectionTitle: string;
    readonly desktopEnabledLabel: string;
    readonly desktopDistinctSoundsLabel: string;
    readonly minHealthSeverityLabel: string;
    readonly healthSeverityOptions: Readonly<Record<"warn" | "error" | "critical", string>>;
    readonly domainLabels: Readonly<Record<"trading_alerts" | "ai_updates" | "system_health", string>>;
    readonly domainDescriptions: Readonly<
      Record<"trading_alerts" | "ai_updates" | "system_health", string>
    >;
    readonly domainSounds: Readonly<Record<"trading_alerts" | "ai_updates" | "system_health", string>>;
    readonly modeLabels: Readonly<Record<"on" | "silent" | "off", string>>;
    readonly testDomainBtn: string;
    readonly testDomainSending: string;
    readonly testDomainSent: string;
    readonly testDomainForcedHint: string;
    readonly testDomainFailed: (detail?: string) => string;
    readonly receiversSectionTitle: string;
    readonly separationNote: string;
    readonly addReceiverBtn: string;
    readonly editReceiverBtn: string;
    readonly deleteReceiverBtn: string;
    readonly testReceiverBtn: string;
    readonly testingReceiverBtn: string;
    readonly saveReceiverBtn: string;
    readonly savingReceiverBtn: string;
    readonly cancelBtn: string;
    readonly receiverNameLabel: string;
    readonly receiverNamePlaceholder: string;
    readonly receiverFormatLabel: string;
    readonly receiverFormatLabels: Readonly<Record<WebhookReceiverFormat, string>>;
    readonly receiverFormatPlaceholders: Readonly<Record<WebhookReceiverFormat, string>>;
    readonly receiverUrlLabel: string;
    readonly receiverUrlPlaceholder: string;
    readonly receiverChatIdLabel: string;
    readonly receiverChatIdPlaceholder: string;
    readonly receiverValidationTelegramChatId: string;
    readonly receiverEnabledLabel: string;
    readonly receiverNotifyOnResolvedLabel: string;
    readonly receiverNotifyOnResolvedBadge: string;
    readonly receiverDomainsLabel: string;
    readonly receiverEmpty: string;
    readonly receiverValidationName: string;
    readonly receiverValidationUrl: string;
    readonly receiverValidationDomains: string;
    readonly receiverTestSuccess: (domainLabel: string, statusCode?: number) => string;
    readonly receiverTestFailed: (detail?: string) => string;
    readonly deliveriesHeading: string;
    readonly deliveriesEmpty: string;
    readonly deliveryDelivered: string;
    readonly deliveryFailed: string;
    readonly enabledBadge: string;
    readonly disabledBadge: string;
    readonly toastCloseAria: string;
    readonly toastDomainTags: Readonly<Record<NotificationDomain, string>>;
  };
  readonly executionPanel: {
    readonly panelTitle: string;
    readonly tabs: {
      readonly positions: string;
      readonly ledger: string;
      readonly journal: string;
    };
    readonly modeLabel: string;
    readonly releaseStopBtn: string;
    readonly subAccountLabel: string;
    readonly autonomyLabel: string;
    readonly autonomyDraftOnly: string;
    readonly autonomyEnabled: string;
    readonly autonomyEnableBtn: string;
    readonly autonomyDisableBtn: string;
    readonly autonomyLiveLocked: string;
    readonly reconcileBtn: string;
    readonly reconcilingBtn: string;
    readonly equityLabel: string;
    readonly availableLabel: string;
    readonly pendingReserveLabel: string;
    readonly lockedMarginLabel: string;
    readonly compositeLeverageLabel: string;
    readonly lossStreakLabel: string;
    readonly activeRoundsTitle: string;
    readonly emptyRounds: string;
    readonly tightenStopBtn: string;
    readonly newStopPlaceholder: string;
    readonly moveToBreakevenBtn: string;
    readonly reduceHalfBtn: string;
    readonly closeAllBtn: string;
    readonly cancelEntryBtn: string;
    readonly widenConfirmPrompt: string;
    readonly confirmWidenBtn: string;
    readonly cancelWidenBtn: string;
    readonly ledgerTransfersTitle: string;
    readonly emptyLedger: string;
    readonly journalSummaryTitle: string;
    readonly compliantLabel: string;
    readonly violationLabel: string;
    readonly rLeakageLabel: string;
    readonly pendingEvaluation: string;
    readonly pendingViolations: (count: number) => string;
    readonly compliantPnlLabel: string;
    readonly violationPnlLabel: string;
    readonly emptyJournal: string;
    readonly draftStaleTitle: string;
    readonly draftStaleAckBtn: string;
    readonly scanTab: string;
    readonly backtestTab: string;
    readonly backtestRunBtn: string;
    readonly backtestRunningBtn: string;
    readonly backtestReplayBtn: string;
    readonly backtestStopReplayBtn: string;
    readonly waterfallTitle: string;
    readonly equityCurveTitle: string;
    readonly residualZeroLabel: string;
    readonly entryTypeLabel: string;
    readonly rUnitPctLabel: string;
    readonly stopLossPctLabel: string;
    readonly takeProfitRRLabel: string;
    readonly slippageBpsLabel: string;
    readonly enableValidationLabel: string;
    readonly availabilityModeLabel: string;
    readonly availabilityAssumptionLabel: string;
    readonly availabilityModes: {
      readonly event_clock: string;
      readonly strict_pit: string;
    };
  };
  readonly benchmarkUi: {
    readonly workspaces: {
      readonly trade: string;
      readonly lab: string;
      readonly audit: string;
    };
    readonly dock: {
      readonly positionsTab: string;
      readonly ordersTab: string;
      readonly draftsTab: string;
      readonly historyTab: string;
      readonly collapseBtn: string;
      readonly expandBtn: string;
      readonly beAllBtn: string;
      readonly openAuditBtn: string;
      readonly zeroSumOk: string;
      readonly unrealizedLabel: string;
      readonly compliantLabel: string;
      readonly complianceAlertLabel: (count: number) => string;
      readonly emptyPositions: string;
      readonly emptyOrders: string;
      readonly emptyDrafts: string;
      readonly emptyHistory: string;
    };
    readonly ticket: {
      readonly tabLabel: string;
      readonly title: string;
      readonly previewBtn: string;
      readonly riskPctLabel: string;
      readonly entryLabel: string;
      readonly stopLossLabel: string;
      readonly takeProfitLabel: string;
      readonly leverageLabel: string;
      readonly qtyLabel: string;
      readonly marginLabel: string;
      readonly liqLabel: string;
      readonly netRrLabel: string;
      readonly createDraftBtn: string;
      readonly draftCreatedMsg: string;
    };
    readonly lab: {
      readonly title: string;
      readonly deterministicModeBtn: string;
      readonly agentReplayModeBtn: string;
      readonly startDateLabel: string;
      readonly endDateLabel: string;
      readonly rangePresetAll: string;
      readonly overviewTab: string;
      readonly tradesTab: string;
      readonly validationTab: string;
      readonly runBacktestBtn: string;
      readonly cancelBtn: string;
      readonly replayOnChartBtn: string;
      readonly noReportHint: string;
      readonly waterfallFormulaLabel: string;
      readonly splitsTitle: string;
      readonly sensitivityTitle: string;
      readonly lookAheadLabel: string;
      readonly warmupDriftLabel: string;
      readonly flatnessLabel: string;
    };
    readonly agentReplay: {
      readonly title: string;
      readonly driverLabel: string;
      readonly driverStochastic: string;
      readonly driverExternalMcp: string;
      readonly driverLlmEndpoint: string;
      readonly driverHintStochastic: string;
      readonly driverHintExternalMcp: string;
      readonly driverHintLlmEndpoint: string;
      readonly triggerModeLabel: string;
      readonly triggerHybrid: string;
      readonly triggerKeyLevelAndSignal: string;
      readonly triggerSignalAndPosition: string;
      readonly triggerBarClose: string;
      readonly triggerSignalPlugin: string;
      readonly strideBarsLabel: string;
      readonly runsLabel: string;
      readonly temperatureLabel: string;
      readonly thinkingLatencyLabel: string;
      readonly anonymizeLabel: string;
      readonly baselineLabel: string;
      readonly llmBaseUrlLabel: string;
      readonly llmModelLabel: string;
      readonly llmApiKeyLabel: string;
      readonly llmApiKeyNote: string;
      readonly llmPromptLabel: string;
      readonly startReplayBtn: string;
      readonly startingBtn: string;
      readonly cancelReplayBtn: string;
      readonly sessionsHistoryLabel: string;
      readonly emptyHint: string;
      readonly driverKpiLabel: string;
      readonly medianP10P90Label: string;
      readonly abAlphaLabel: string;
      readonly medianWorstDdLabel: string;
      readonly agreementLatencyLabel: string;
      readonly sandboxResidualLabel: string;
      readonly sandboxOn: string;
      readonly sandboxOff: string;
      readonly overviewTab: string;
      readonly distributionTab: string;
      readonly tracesTab: string;
      readonly tradesTab: string;
      readonly wakeupConsoleTitle: string;
      readonly mcpHintLabel: string;
      readonly sandboxMcpHint: string;
      readonly stepActionLabel: string;
      readonly stepDirectionLabel: string;
      readonly stepRationaleLabel: string;
      readonly stepLatencyLabel: string;
      readonly stepSubmitBtn: string;
      readonly abComparisonTitle: string;
      readonly distributionTitle: string;
      readonly runsTableTitle: string;
      readonly tracesTitle: string;
      readonly exportMarkdownBtn: string;
      readonly exportJsonBtn: string;
      readonly fallbackBadge: string;
      readonly jumpToChartBtn: string;
      readonly selectRunLabel: string;
      readonly distBaseline: string;
      readonly distMin: string;
      readonly distMed: string;
      readonly distMax: string;
      readonly defaultStepRationale: string;
      readonly manualStepFallback: (actionLabel: string) => string;
      readonly errApiUnavailable: string;
      readonly errInvalidDate: string;
      readonly errDateOrder: string;
      readonly residualShort: string;
      readonly defaultPluginOption: string;
      readonly autoPlaceholder: string;
      readonly reducePctLabel: string;
      readonly wakeupMeta: {
        readonly session: string;
        readonly cutoff: string;
        readonly price: string;
        readonly atr14: string;
        readonly equity: string;
        readonly regime: string;
        readonly clean: string;
        readonly htf: string;
      };
      readonly sessionMeta: {
        readonly session: string;
        readonly instrument: string;
        readonly testedAt: string;
        readonly replayWindow: string;
      };
      readonly driverModeShort: Record<AgentReplayDriverMode, string>;
      readonly sessionStatuses: Record<AgentReplaySessionStatus, string>;
      readonly entryTypes: Record<EntryOrderType, string>;
      readonly actionTypes: Record<AgentReplayActionType, string>;
      readonly directions: Record<TradeDirection, string>;
      readonly outcomes: Record<AgentReplayExecutionOutcome, string>;
      readonly regimeLabels: Record<AgentReplayRegimeLabel, string>;
      readonly keyLevelRoles: Record<AgentReplayKeyLevelRole, string>;
      readonly exitReasons: Record<OrderPurpose | "END_OF_BACKTEST", string>;
      readonly runOptionLabel: (runNumber: number, seed: number, retPct: string) => string;
      readonly waitingStepsLabel: (count: number) => string;
      readonly winVsBaselineBadge: (wins: number, total: number) => string;
      readonly abRowAgent: string;
      readonly abRowBaseline: string;
      readonly abRowAlpha: string;
      readonly recentBarsCols: {
        readonly displayTs: string;
        readonly open: string;
        readonly high: string;
        readonly low: string;
        readonly close: string;
        readonly vol: string;
      };
      readonly abCols: {
        readonly cohort: string;
        readonly netReturnPct: string;
        readonly netPnl: string;
        readonly maxDdPct: string;
        readonly sharpe: string;
        readonly trades: string;
        readonly latencyCost: string;
      };
      readonly runsCols: {
        readonly run: string;
        readonly seed: string;
        readonly returnPct: string;
        readonly netPnl: string;
        readonly maxDdPct: string;
        readonly sharpe: string;
        readonly trades: string;
        readonly wakeups: string;
        readonly meanLatency: string;
        readonly residual: string;
      };
      readonly tracesCols: {
        readonly index: string;
        readonly trigger: string;
        readonly price: string;
        readonly action: string;
        readonly conf: string;
        readonly latency: string;
        readonly outcome: string;
        readonly rationale: string;
        readonly chart: string;
      };
      readonly tradesCols: {
        readonly round: string;
        readonly side: string;
        readonly qty: string;
        readonly entryExit: string;
        readonly reason: string;
        readonly feesSlipLat: string;
        readonly netPnlR: string;
        readonly chart: string;
      };
      readonly exportMdTitle: (sessionId: string) => string;
      readonly exportMdInstrument: string;
      readonly exportMdDriver: string;
      readonly exportMdStatus: string;
      readonly exportMdMedianReturn: string;
      readonly exportMdMedianMaxDd: string;
      readonly exportMdTrigger: string;
      readonly exportMdOutcome: string;
      readonly exportMdRationale: string;
      readonly triggerReasonLabels: {
        readonly barClose: string;
        readonly barCloseStride: (stride: string) => string;
        readonly positionCheckpointStride: (stride: string) => string;
        readonly signalPrefix: (directionLabel: string, detail: string) => string;
        readonly keyLevelTouch: (detail: string) => string;
        readonly paSignalPrefix: (directionLabel: string, detail: string) => string;
        readonly paBarPrefix: (directionLabel: string, detail: string) => string;
        readonly positionRejection: (directionLabel: string) => string;
      };
    };
    readonly audit: {
      readonly title: string;
      readonly journalTab: string;
      readonly ledgerTab: string;
      readonly securityTab: string;
      readonly conclusionsTab: string;
      readonly filterAll: string;
      readonly filterViolation: string;
      readonly filterCompliant: string;
      readonly filterDenyOnly: string;
      readonly filterAllowOnly: string;
      readonly principalAll: string;
      readonly ledgerSectionTitle: string;
      readonly journalSectionTitle: string;
      readonly auditSectionTitle: string;
      readonly conclusionsSectionTitle: string;
      readonly conclusionsCountLabel: (shown: number, total: number) => string;
      readonly conclusionsSearchPlaceholder: string;
      readonly conclusionsModeAll: string;
      readonly conclusionsVerdictAll: string;
      readonly conclusionsRefreshBtn: string;
      readonly conclusionsExportMdBtn: string;
      readonly conclusionsExportJsonBtn: string;
      readonly conclusionsLoadMoreBtn: string;
      readonly conclusionsLoading: string;
      readonly emptyConclusions: string;
      readonly reconcileSectionTitle: string;
      readonly emptyReconcile: string;
      readonly emptyDenyHint: string;
      readonly showAllAuditsBtn: string;
      readonly zeroSumBadge: string;
      readonly blockedAttemptsLabel: string;
      readonly triggerReconcileBtn: string;
      readonly emptyAudit: string;
      readonly zeroSumSummary: (unbalanced: number, total: number) => string;
      readonly denyTabBadge: (count: number) => string;
      readonly unbalancedErrBadge: string;
      readonly zeroDiscrepancies: string;
      readonly marketWideAccount: string;
      readonly directions: Record<TradeDirection, string>;
      readonly complianceStatuses: Record<TradeJournalComplianceStatus, string>;
      readonly ledgerStatuses: Record<LedgerTransferStatus, string>;
      readonly ledgerPurposes: Record<string, string>;
      readonly ledgerAccountCodes: Record<LedgerAccountCode, string>;
      readonly reconcileStatuses: Record<ReconciliationReport["status"], string>;
      readonly reconcileTriggers: Record<ReconciliationReport["trigger"], string>;
      readonly discrepancyKinds: Record<ReconciliationDiscrepancy["kind"], string>;
      readonly conclusionScopeKinds: Record<AnalysisConclusionScopeKind, string>;
      readonly conclusionVerdicts: Record<AnalysisConclusionVerdict, string>;
      readonly analysisModes: Record<AnalysisMode, string>;
      readonly linkPrefixWakeup: string;
      readonly linkPrefixBriefing: string;
      readonly linkPrefixDraft: string;
      readonly linkPrefixRound: string;
      readonly linkPrefixReplay: string;
      readonly exportMdTitle: (dateSlug: string) => string;
      readonly exportMdIdLabel: string;
      readonly exportMdMarketsLabel: string;
      readonly journalCols: {
        readonly instrumentSide: string;
        readonly source: string;
        readonly compliance: string;
        readonly plannedR: string;
        readonly actualR: string;
        readonly rLeakage: string;
        readonly realizedNet: string;
        readonly interventions: string;
      };
      readonly ledgerCols: {
        readonly seq: string;
        readonly purpose: string;
        readonly status: string;
        readonly amount: string;
        readonly postings: string;
        readonly check: string;
        readonly timestamp: string;
      };
      readonly securityCols: {
        readonly timestamp: string;
        readonly principal: string;
        readonly action: string;
        readonly decision: string;
        readonly reason: string;
      };
      readonly reconcileCols: {
        readonly timestamp: string;
        readonly subAccount: string;
        readonly venueTrigger: string;
        readonly status: string;
        readonly modeRec: string;
        readonly discrepancies: string;
      };
      readonly auditTrajectory: {
        readonly viewTrajectoryBtn: string;
        readonly viewCardsBtn: string;
        readonly blockedStageAll: string;
        readonly blockedStagePrefix: string;
        readonly pipelineTitle: string;
        readonly pipelineModeSingle: string;
        readonly pipelineModeFunnel: string;
        readonly singleLegacyNotice: string;
        readonly singleMissingStage: string;
        readonly funnelSummary: (traced: number, legacy: number, total: number) => string;
        readonly funnelSurvivalLabel: (survived: number, traced: number, pct: string) => string;
        readonly funnelStagePassLabel: (pct: string) => string;
        readonly funnelBlockedFilterBtn: (count: number) => string;
        readonly funnelBlockedFilterActive: string;
        readonly funnelEmptyNotice: string;
        readonly conflictsTitle: (count: number) => string;
        readonly conflictsAlignedNotice: string;
        readonly conflictSeverityWarn: string;
        readonly conflictSeverityDanger: string;
        readonly conflictAffectedCount: (count: number) => string;
        readonly conflictMessages: {
          readonly MAX_COMPOSITE_LEVERAGE_EXCEEDED: (actual: string, expected: string) => string;
          readonly DEFAULT_R_UNIT_EXCEEDED: (actual: string, expected: string) => string;
          readonly MAX_SINGLE_R_EXCEEDED: (actual: string, expected: string) => string;
          readonly MIN_NET_RR_BELOW_BASELINE: (actual: string, expected: string) => string;
          readonly DAILY_LOSS_LIMIT_EXCEEDED: (actual: string, expected: string) => string;
          readonly PEAK_DRAWDOWN_HARD_EXCEEDED: (actual: string, expected: string) => string;
          readonly LIQ_SAFETY_BUFFER_BELOW_BASELINE: (actual: string, expected: string) => string;
          readonly RECORDED_MIN_RR_MISMATCH: (actual: string, expected: string, count: number) => string;
        };
        readonly ruleContracts: {
          readonly trigger: string;
          readonly systemHealth: (modeLabel: string, dailyLoss: string, peakDd: string) => string;
          readonly systemHealthNoAccount: (modeLabel: string, dailyLoss: string, peakDd: string) => string;
          readonly regime: (highVolPct: string, riskScale: string) => string;
          readonly structure: (minRr: string) => string;
          readonly sizing: (maxLev: string, defaultR: string, maxSingleR: string, liqBuffer: string) => string;
          readonly output: string;
        };
        readonly matrixTitle: string;
        readonly matrixCols: {
          readonly timeMarket: string;
          readonly conclusion: string;
          readonly gates: string;
          readonly artifacts: string;
        };
        readonly legacyGateBadge: string;
        readonly legacyGateTooltip: (stageLabel: string) => string;
        readonly artifactsOverlayCount: (count: number) => string;
        readonly artifactsAlertCount: (count: number) => string;
        readonly artifactsGhostSetup: string;
        readonly artifactsNone: string;
        readonly detailTitle: string;
        readonly detailEmpty: string;
        readonly jumpToTradeBtn: string;
        readonly consideredSetupTitle: string;
        readonly opsSummaryTitle: string;
        readonly counterfactualTitle: string;
        readonly counterfactualNote: string;
        readonly counterfactualLoading: string;
        readonly counterfactualDirectionLong: string;
        readonly counterfactualDirectionShort: string;
        readonly counterfactualHorizonLabel: (hours: number) => string;
        readonly counterfactualInsufficient: string;
        readonly counterfactualInsufficientHint: string;
        readonly counterfactualEntryLabel: string;
        readonly counterfactualCloseLabel: string;
        readonly counterfactualReturnLabel: string;
        readonly counterfactualMfeLabel: string;
        readonly counterfactualMaeLabel: string;
        readonly counterfactualBarsLabel: (count: number) => string;
        readonly legendLabel: string;
      };
    };
  };
  readonly decisionTrace: {
    readonly gateStages: {
      readonly TRIGGER: string;
      readonly SYSTEM_HEALTH: string;
      readonly REGIME: string;
      readonly STRUCTURE: string;
      readonly SIZING: string;
      readonly OUTPUT: string;
    };
    readonly gateStatuses: {
      readonly PASS: string;
      readonly WARN: string;
      readonly BLOCK: string;
      readonly SKIP: string;
    };
    readonly actionTags: {
      readonly HOLD: string;
      readonly ENTER_LONG: string;
      readonly ENTER_SHORT: string;
      readonly REDUCE: string;
      readonly TIGHTEN_STOP: string;
      readonly MOVE_TO_BREAKEVEN: string;
      readonly CLOSE_ALL: string;
      readonly ONBOARDED: string;
      readonly SKIPPED: string;
      readonly ERROR: string;
    };
    readonly markGroups: {
      readonly agent_trajectory: string;
      readonly trade: string;
      readonly gate: string;
      readonly setup: string;
      readonly noise: string;
    };
    readonly systemModes: Record<SystemTradingMode, string>;
  };
  readonly annotationLabels: {
    readonly clusterToggleTitle: (count: number) => string;
    readonly clusterMenuTitle: (count: number) => string;
    readonly closeLabel: string;
    readonly clampedVolumeHint: string;
    readonly sourceLabels: Readonly<Record<OutputSource, string>>;
  };
  readonly toolbarMenus: {
    readonly layersLabel: string;
    readonly layersTitle: string;
    readonly layersDisplayOnlyNote: string;
    readonly layersMenuAria: string;
    readonly layersHiddenAria: (active: number, total: number) => string;
    readonly indicatorsShortLabel: string;
    readonly indicatorsTooltipCount: (enabled: number, total: number) => string;
    readonly replayLabel: string;
    readonly replayMenuTitle: string;
    readonly replayMenuAria: string;
    readonly replayStartLabel: string;
    readonly replayStopLabel: string;
    readonly replayBarBannerBadge: string;
    readonly replaySnapshotsLabel: string;
    readonly replaySnapshotsHint: (count: number) => string;
    readonly wakeupSummaryCaretAria: string;
    readonly wakeupSummaryTitle: string;
    readonly wakeupSummaryEmpty: string;
    readonly wakeupSummaryOpenComposer: string;
    readonly wakeupSummaryWebhookLabel: string;
    readonly wakeupSummaryWebhookOn: string;
    readonly wakeupSummaryWebhookOff: string;
    readonly wakeupSummaryCountHint: (count: number) => string;
    readonly moreMenuAria: string;
    readonly moreMenuTitle: string;
    readonly moreObjectTree: string;
    readonly moreDataWindow: string;
    readonly moreChartSettings: string;
    readonly moreTimezone: string;
    readonly moreExportPng: string;
    readonly moreExportPngShortcut: string;
    readonly moreManageAiOutputs: string;
    readonly moreManageAiDisabledTooltip: string;
    readonly manageAiDialogTitle: string;
    readonly manageAiScopeText: (instrumentId: string) => string;
    readonly manageAiSoftDeactivateNote: string;
    readonly manageAiLoadingCounts: string;
    readonly manageAiCountsLabel: (overlays: number, briefings: number, capped: boolean) => string;
    readonly manageAiCountsUnavailable: string;
    readonly manageAiEmptyNote: string;
    readonly manageAiReplayBlocked: string;
    readonly manageAiConfirmBtn: string;
    readonly manageAiConfirmingBtn: string;
    readonly manageAiCancelBtn: string;
    readonly manageAiCloseAria: string;
    readonly freezeSnapshotLabel: string;
    readonly freezeSnapshotDisabledTooltip: string;
    readonly wakeupSummaryOpenCollab: (count: number) => string;
    readonly moreDownloads: string;
    readonly moreFullscreen: string;
    readonly moreExitFullscreen: string;
    readonly moreWatch: string;
    readonly moreUnwatch: string;
    readonly moreFreezeSnapshot: string;
  };
  readonly floatingMiniBar: {
    readonly ariaLabel: string;
    readonly wakeupBtn: string;
    readonly wakeupAria: string;
    readonly wakeupDisabledTooltip: string;
    readonly alertsAria: (count: number) => string;
    readonly exitFullscreenBtn: string;
    readonly exitFullscreenAria: string;
  };
  readonly collabPanel: {
    readonly panelTitle: string;
    readonly tabsAria: string;
    readonly tabWakeups: string;
    readonly tabExternalAi: string;
    readonly tabWebhook: string;
    readonly viewConclusionBtn: string;
    readonly inspectSnapshotBtn: string;
    readonly archiveBtn: string;
    readonly externalAiHeading: string;
    readonly externalAiStatusOnline: string;
    readonly externalAiStatusIdle: string;
    readonly externalAiTotalLabel: string;
    readonly externalAiMcpLabel: string;
    readonly externalAiWsLabel: string;
    readonly externalAiLatestActivity: string;
    readonly externalAiNoActivity: string;
    readonly externalAiOpenModalBtn: string;
    readonly summaryFooterExternalAi: (total: number, mcp: number, ws: number) => string;
    readonly summaryFooterWebhook: (status: string) => string;
  };
  readonly taskBanners: {
    readonly moreCount: (count: number) => string;
    readonly switcherAria: string;
    readonly viewingLabel: string;
    readonly returnToTop: (badge: string) => string;
  };
  readonly trajectoryUi: {
    readonly splitLabel: string;
    readonly masterToggleOnTitle: string;
    readonly masterToggleOffTitle: string;
    readonly menuButtonAria: string;
    readonly menuTitle: string;
    readonly groupsSectionTitle: string;
    readonly subLayersSectionTitle: string;
    readonly subLayers: {
      readonly ghostSetup: string;
      readonly runAlerts: string;
      readonly floatingInspector: string;
      readonly modeBands: string;
    };
    readonly independentNote: string;
    readonly prevKeyEvent: string;
    readonly nextKeyEvent: string;
    readonly noKeyEvents: string;
    readonly clusterPickerTitle: (count: number) => string;
    readonly closeLabel: string;
    readonly inspector: {
      readonly tabJudgment: string;
      readonly tabOps: string;
      readonly tabJson: string;
      readonly snapshotReplayBtn: string;
      readonly snapshotReplayUnavailable: string;
      readonly openInAuditBtn: string;
      readonly legacyNotice: string;
      readonly noOpsNotice: string;
      readonly noJsonNotice: string;
      readonly keyFindingsLabel: string;
      readonly zeroCotNote: string;
      readonly opsLabels: {
        readonly readCalls: string;
        readonly snapshotFrozen: string;
        readonly overlaysUpserted: string;
        readonly overlaysDeactivated: string;
        readonly alertsUpserted: string;
        readonly alertsControlled: string;
        readonly previewSizingCalled: string;
        readonly ordersSubmitted: string;
        readonly toolErrors: string;
      };
      readonly boolYes: string;
      readonly boolNo: string;
    };
    readonly ghostSetup: {
      readonly longLabel: string;
      readonly shortLabel: string;
      readonly rrLabel: (rr: string, minRr?: string) => string;
      readonly entryLabel: (price: string) => string;
      readonly targetLabel: (price: string) => string;
      readonly stopLabel: (price: string) => string;
      readonly rejectedPrefix: string;
      readonly readonlyHint: string;
    };
    readonly gateShield: {
      readonly badgeLabel: string;
      readonly fallbackReason: string;
    };
    readonly modeBand: {
      readonly reasonPrefix: string;
      readonly actorPrefix: string;
    };
  };
  readonly watchlist: {
    readonly panelTitle: string;
    readonly currentSymbolLabel: string;
    readonly watchCurrentBtn: string;
    readonly unwatchCurrentBtn: string;
    readonly sourceFilterAll: string;
    readonly sourceReadOnlyBadge: string;
    readonly createListBtn: string;
    readonly newListPlaceholder: string;
    readonly createSubmitBtn: string;
    readonly cancelBtn: string;
    readonly deactivateListBtn: string;
    readonly searchAddPlaceholder: string;
    readonly openPositionBadge: string;
    readonly pinToggleTitle: string;
    readonly pinnedBadge: string;
    readonly unpinnedBadge: string;
    readonly removeInstrumentTitle: string;
    readonly emptyWatchlist: string;
    readonly pinnedSectionTitle: (count: number, max: number) => string;
    readonly pinnedEmpty: string;
    readonly viewOpportunities: string;
    readonly viewMyWatchlist: string;
    readonly viewPermanentArchive: string;
    readonly viewingCacheBadge: string;
    readonly viewingCacheHint: string;
    readonly permanentArchiveBadge: string;
    readonly permanentArchiveHint: string;
    readonly pinActionBtn: string;
    readonly unpinActionBtn: string;
    readonly archiveCurrentBtn: string;
    readonly archiveOpenPosHint: string;
    readonly scannerNextRefreshLabel: (seconds: number) => string;
    readonly scannerPausedLabel: string;
    readonly scannerRefreshNowBtn: string;
    readonly scannerConfigToggleBtn: string;
    readonly scannerUniverseSummary: (poolCount: number, totalCount: number) => string;
    readonly scannerSilentNote: string;
    readonly scannerDisabledEmpty: string;
    readonly scannerQuickEnableBtn: string;
    readonly scannerEmptyPool: string;
    readonly attachPoolAlertBtn: string;
    readonly attachWatchlistAlertBtn: string;
    readonly defaultWatchlistName: string;
    readonly defaultPoolAlertName: string;
    readonly defaultWatchlistAlertSuffix: string;
    readonly addToWatchlistBtn: string;
    readonly inWatchlistBadge: string;
    readonly reasonLabels: Readonly<Record<string, string>>;
    readonly venueLabels: Readonly<Record<string, string>>;
    readonly cfgEnabled: string;
    readonly cfgVenues: string;
    readonly cfgRefreshIntervalMin: string;
    readonly cfgTopVolumeCount: string;
    readonly cfgAnomalyCount: string;
    readonly cfgMaxPoolSize: string;
    readonly cfgMinQuoteVolM: string;
    readonly cfgMinPriceChangePct: string;
    readonly cfgMinFundingPct: string;
    readonly cfgSaveBtn: string;
    readonly cfgSavingBtn: string;
    readonly cfgSavedHint: string;
    readonly cfgVenuesRequiredError: string;
    readonly cfgInvalidNumberError: string;
  };
  readonly watchlistAlerts: {
    readonly singleSymbolTab: string;
    readonly watchlistAlertsTab: string;
    readonly storageBoundaryBadge: string;
    readonly storageBoundaryHint: string;
    readonly namePlaceholder: string;
    readonly targetLabel: string;
    readonly targetDynamicPool: string;
    readonly targetWatchlistPrefix: string;
    readonly timeframeLabel: string;
    readonly conditionLabel: string;
    readonly cooldownMinLabel: string;
    readonly batchWindowSecLabel: string;
    readonly rateLimitMaxLabel: string;
    readonly createBtn: string;
    readonly emptyRules: string;
    readonly cooldownChip: (min: number) => string;
    readonly batchWindowChip: (sec: number) => string;
    readonly rateCapChip: (max: number, min: number) => string;
    readonly targetPoolBadge: string;
    readonly targetWatchlistBadge: (name: string) => string;
    readonly batchTriggersTitle: string;
    readonly singleHitBadge: string;
    readonly multiHitBadge: (count: number) => string;
    readonly suppressedBadge: (count: number) => string;
    readonly replaySnapshotBtn: string;
    readonly emptyBatchTriggers: string;
    readonly noWatchlistsForTargetHint: string;
    readonly prefillBadge: string;
    readonly clearPrefillBtn: string;
    readonly requiredError: string;
  };
  readonly fundingRateShortLabel: string;
  readonly nextFundingShortLabel: string;
  readonly fundingOverlayAria: string;
  readonly priceTickLabel: string;
  readonly workspaceModesAria: string;
  readonly fundingIntervalLabel: (hours: number) => string;
  readonly apiUnavailableError: (name?: string) => string;
  readonly invalidStopPriceError: (raw: string) => string;
  readonly snapshotReplayContextCount: (count: number) => string;
  readonly snapshotReplayWarningsFallback: (count: number) => string;
  readonly passLabel: string;
  readonly failLabel: string;
  readonly booleanLabels: {
    readonly yes: string;
    readonly no: string;
  };
  readonly tradeDirections: {
    readonly long: string;
    readonly short: string;
  };
  readonly marginModes: Readonly<Record<string, string>>;
  readonly sizingModes: Readonly<Record<string, string>>;
  readonly positionRoundStatuses: Readonly<Record<string, string>>;
  readonly webhookDeliveryStatuses: Readonly<Record<string, string>>;
  readonly externalAiModes: Readonly<Record<string, string>>;
  readonly externalAgentFallbackLabel: string;
  readonly bridgeUnavailableError: string;
  readonly waterfallStepLabels: readonly [string, string, string, string, string, string, string];
  readonly executionDock: {
    readonly accountTooltip: (equity: string, avail: string, locked: string, lev: string) => string;
    readonly pnlFeeTooltip: (unrealized: string, fees: string) => string;
    readonly feeLabel: string;
    readonly positionsCols: {
      readonly instrument: string;
      readonly sideMargin: string;
      readonly qtyPeak: string;
      readonly entry: string;
      readonly hardSl: string;
      readonly pnlFees: string;
      readonly compliance: string;
      readonly actions: string;
    };
    readonly ordersCols: {
      readonly instrument: string;
      readonly custody: string;
      readonly type: string;
      readonly triggerPrice: string;
      readonly qtyRatio: string;
      readonly round: string;
    };
    readonly draftsCols: {
      readonly title: string;
      readonly instrument: string;
      readonly plan: string;
      readonly sizing: string;
      readonly action: string;
    };
    readonly historyCols: {
      readonly instrument: string;
      readonly sideStatus: string;
      readonly entry: string;
      readonly finalSl: string;
      readonly realizedPnl: string;
      readonly feesFunding: string;
      readonly compliance: string;
      readonly closed: string;
    };
    readonly custodyAlgoPlusCore: string;
    readonly custodyCoreDual: string;
    readonly custodyCoreTarget: (index: number) => string;
    readonly orderTypeHardStop: string;
    readonly orderTypeTakeProfit: string;
    readonly reduceOnlySuffix: string;
  };
  readonly executionRoundUi: {
    readonly qtyLabel: string;
    readonly peakLabel: string;
    readonly entryLabel: string;
    readonly slLabel: string;
    readonly realizedLabel: string;
    readonly unrealizedLabel: string;
    readonly feesLabel: string;
    readonly fundingLabel: string;
    readonly postingsCount: (count: number) => string;
    readonly plannedLabel: string;
    readonly actualLabel: string;
    readonly leakageLabel: string;
    readonly netLabel: string;
    readonly ticketDraftTitle: (dirLabel: string, instrumentId: string, rUnit: string) => string;
    readonly ticketDraftRationale: string;
  };
  readonly tradePlanPreview: {
    readonly marketPrice: string;
    readonly slLabel: string;
    readonly tpLabel: string;
    readonly noTp: string;
    readonly sizingLabel: string;
  };
  readonly strategyLabUi: {
    readonly errApiUnavailable: string;
    readonly errInvalidDate: string;
    readonly errDateOrder: string;
    readonly equityPnlLabel: string;
    readonly winRateMaxDdLabel: string;
    readonly winLossShort: (wins: number, losses: number) => string;
    readonly ddShortLabel: string;
    readonly expRPfLabel: string;
    readonly pfShortLabel: string;
    readonly residualShortLabel: string;
    readonly defaultPluginOption: string;
    readonly waterfallBreakdown: {
      readonly gross: string;
      readonly latency: string;
      readonly slippage: string;
      readonly fees: string;
      readonly funding: string;
      readonly liq: string;
      readonly net: string;
      readonly residual: string;
    };
    readonly tradesCols: {
      readonly round: string;
      readonly side: string;
      readonly qty: string;
      readonly entryExit: string;
      readonly reason: string;
      readonly mfeMae: string;
      readonly feesSlip: string;
      readonly netPnlR: string;
      readonly chart: string;
    };
    readonly splitsCols: {
      readonly split: string;
      readonly window: string;
      readonly returnPct: string;
      readonly sharpe: string;
      readonly rounds: string;
    };
    readonly splitNames: Readonly<Record<string, string>>;
    readonly sensitivityCols: {
      readonly neighbor: string;
      readonly perturbPct: string;
      readonly netReturnPct: string;
      readonly sharpe: string;
    };
    readonly flatnessBadge: (score: string) => string;
  };
  readonly researchBacktestMetrics: {
    readonly cagr: string;
    readonly maxDd: string;
    readonly sharpe: string;
    readonly sortino: string;
    readonly calmar: string;
    readonly pf: string;
    readonly expR: string;
    readonly win: string;
    readonly flatness: string;
    readonly lookAhead: string;
  };
}

const ZH_CN_MESSAGES: WorkbenchMessages = {
  documentTitle: "Talaria 确定性交易研究工作台",
  connectingDaemon: "正在连接 Talaria 守护进程...",
  unableToConnectTitle: "无法连接到 Talaria 权限与接口层",

  brandSub: "确定性交易研究工作台",
  instrumentLabel: "交易标的",
  instrumentAria: "切换交易标的",
  venuePickerAria: "选择交易所与交易标的",
  pickerDialogTitle: "选择交易所与交易标的",
  pickerExchangeHeading: "交易场所",
  pickerMarketsHeading: "合约与标的列表",
  venueActiveBadge: "已接入",
  venueReservedBadge: "预留槽位",
  searchMarketsPlaceholder: "搜索币种或合约代码（如 SOL、BNB、DOGE）...",
  syncMarketsBtn: "从交易所同步",
  syncingMarketsBtn: "同步中...",
  filterAllMarkets: (count) => `交易所全部 (${count})`,
  filterCatalogOnly: (count) => `已选入本地目录 (${count})`,
  contractFilterAll: (count) => `全部 (${count})`,
  contractFilterPerpetual: (count) => `永续合约 (${count})`,
  contractFilterSpot: (count) => `现货 (${count})`,
  contractTypes: {
    perpetual: "永续",
    spot: "现货",
    futures: "交割",
    equity: "股票",
  },
  inCatalogBadge: "已入库",
  currentInstrumentBadge: "当前看盘",
  selectInstrumentBtn: "选用",
  reservedVenueNotice: (venueName) =>
    `「${venueName}」跨市场连接器插槽已在数据底座预留；当前默认启用 Binance 与 OKX。`,
  switchToOkxBtn: "切换至 OKX",
  switchToBinanceBtn: "切换至 Binance",
  emptyMarketsMatch: "未找到匹配的交易标的。",
  tickAndStepMeta: (tick, step) => `最小跳动 ${tick} · 最小步长 ${step}`,
  openDownloadsBtn: "数据下载",
  quickDownloadBtn: "下载数据",
  downloadsDialogTitle: "后台历史数据下载",
  downloadVenueLabel: "交易所",
  downloadInstrumentLabel: "交易标的",
  downloadInstrumentTruncatedHint: (shown, total) =>
    `仅显示前 ${shown} / 共 ${total} 项，继续输入关键词缩小范围`,
  downloadRangeLabel: "历史范围",
  downloadRangePresets: {
    "7d": "近 7 天",
    "30d": "近 30 天",
    "90d": "近 90 天",
    "1y": "近 1 年",
    all: "全量历史",
    incremental: "增量续更",
  },
  downloadTimeframesLabel: "K 线级别",
  downloadTimeframesCommonBtn: "常用",
  downloadTimeframesAllBtn: "全选",
  downloadIncludeDerivativesLabel: "同时下载衍生品（资金费率 / 标记与指数价 / 持仓量 / 多空比）",
  downloadDerivGranularitiesLabel: "衍生品周期",
  downloadDerivMatchBarsBtn: "同 K 线",
  downloadDerivAllBtn: "全选",
  downloadDerivGranularitiesHint:
    "衍生品按各交易所原生周期下载；看盘切至未下载周期时将自动对齐或聚合可用粒度。",
  okxOiLsCoverageHint:
    "注：OKX K 线、标记/指数/溢价指数与资金费率支持多年全量归档；持仓量与多空比受 1,440 点上限约束（合约级 5m..1D，全市场 5m/1H/1D），主动买卖覆盖 5m..1D（1,440 点）。",
  venueCapabilityHeading: "平台数据能力",
  venueCapabilityBarsLabel: "K 线支持",
  venueCapabilityDerivativesLabel: "可下载衍生品与粒度级别",
  venueCapabilityDerivativesSkippedNote: "（未勾选同时下载衍生品，当前任务仅下载 K 线）",
  venueCapabilityTakerBuyYes: "K 线自带主动买量",
  venueCapabilityTakerBuyNo: "K 线不含主动买量",
  venueCapabilitySpotOnlyNote: "现货标的仅支持历史 K 线下载，无永续衍生品。",
  venueCapabilityTiers: {
    FULL_HISTORY: "多年全量",
    BOUNDED_LOOKBACK: "近端受限",
    UNAVAILABLE: "不可下载",
  },
  venueCapabilityGranularityLabel: (granularity, fundingIntervalHours) =>
    granularity === "settlement"
      ? fundingIntervalHours !== undefined
        ? `每期结算 (${fundingIntervalHours}h)`
        : "每期结算"
      : granularity,
  venueCapabilitySince: (dateStr) => `${dateStr} 起`,
  venueCapabilityLookbackDays: (days) => `近 ${days} 天`,
  venueCapabilityMaxPoints: (pts) => `≤ ${pts.toLocaleString()} 点`,
  derivativeKindLabels: {
    funding_rate: "资金费率",
    mark_price: "标记价格",
    index_price: "指数价格",
    premium_index: "溢价指数",
    open_interest: "持仓量 (币)",
    open_interest_value: "持仓量 (USD)",
    taker_buy_volume: "主动买量",
    taker_sell_volume: "主动卖量",
    top_long_short_position_ratio: "大户多空持仓比",
    top_long_short_account_ratio: "大户多空账户比",
    global_long_short_ratio: "全市场多空比",
  },
  startDownloadBtn: "开始后台下载",
  startingDownloadBtn: "提交中...",
  newDownloadHeading: "新建下载任务",
  downloadsHeaderArchiveSummary: (datasetCount, totalSizeLabel) =>
    `已归档 ${datasetCount} 个标的 · ${totalSizeLabel}`,
  localDatasetsHeading: "本地归档数据集",
  emptyLocalDatasets: "本地尚无归档数据集，可在左侧创建下载任务。",
  syncAllDatasetsBtn: "一键全部续更",
  syncingDatasetsBtn: "续更提交中...",
  syncDatasetBtn: "增量续更",
  datasetGapBadge: "存在断层",
  datasetGapBadgeTooltip: "已存历史区间内部存在缺失 K 线断层，点击「增量续更」补齐",
  datasetCompleteBadge: "数据完整",
  datasetCompleteBadgeTooltip: "已存区间无断层，且已更新至当前最新闭合 K 线",
  datasetPendingSyncBadge: "有待续更",
  datasetPendingSyncTooltip: (laggingTimeframes, totalTimeframes) =>
    laggingTimeframes > 0
      ? `${laggingTimeframes}/${totalTimeframes} 个周期落后于当前最新闭合 K 线，点击「增量续更」补齐`
      : "衍生品归档落后于当前或存在缺失，点击「增量续更」补齐",
  datasetTfPendingSyncTag: "待续更",
  datasetTfBehindCount: (missingBars) => `落后 ${missingBars.toLocaleString()} 根`,
  expandDetailsBtn: "展开明细",
  collapseDetailsBtn: "收起明细",
  datasetDetailTabAll: "全部明细",
  datasetDetailTabBars: (count) => `K 线周期 (${count})`,
  datasetDetailTabDerivs: (covered, total) => `衍生品覆盖 (${covered}/${total})`,
  datasetTimeframesSubheading: "K 线周期明细",
  datasetDerivsSubheading: "衍生品覆盖明细",
  datasetDerivAllGransSummary: (first, last, count) => `全周期 ${first}–${last} (${count} 项)`,
  viewingCacheHeading: "临时看盘缓存",
  viewingCachePolicyBadge: "每标的 ≤ 7 天 · ≤ 1,000 根 K 线",
  viewingCacheEmpty: "当前临时看盘缓存为空（仅浏览未归档标的时临时写入）。",
  viewingCacheSummary: (instruments, bars, totalRows, sizeLabel) =>
    `${instruments} 个未归档标的 · ${bars.toLocaleString()} 根 K 线 · 共 ${totalRows.toLocaleString()} 条记录 · ${sizeLabel}`,
  clearViewingCacheBtn: "清空看盘缓存",
  clearingViewingCacheBtn: "清空中...",
  confirmClearViewingCachePrompt: "确定清空全部临时看盘缓存？已固化的证据快照与归档数据集不受影响。",
  confirmClearViewingCacheBtn: "确认清空",
  cancelBtn: "取消",
  viewingCacheClearedBanner: (rows, instruments) =>
    `已清空临时看盘缓存（移除 ${instruments} 个标的共 ${rows.toLocaleString()} 条记录）。`,
  deleteDatasetBtn: "清理归档",
  deletingDatasetBtn: "清理中...",
  deleteDatasetConfirmPrompt: (instrumentId) =>
    `确定删除归档数据集「${instrumentId}」的冷库 Parquet 与热库数据？已固化的证据快照不受影响。`,
  confirmDeleteDatasetBtn: "确认删除",
  datasetDeletedBanner: (instrumentId, freedSizeLabel) =>
    `已清理归档数据集「${instrumentId}」（释放磁盘 ${freedSizeLabel}）。`,
  syncFeedbackBanner: (enqueuedCount, upToDateIds) => {
    if (enqueuedCount > 0 && upToDateIds.length > 0) {
      return `已提交 ${enqueuedCount} 个增量续更任务；${upToDateIds.length} 个标的已是最新（${upToDateIds.join("、")}）。`;
    }
    if (enqueuedCount > 0) {
      return `已提交 ${enqueuedCount} 个增量续更任务，将在下方队列执行。`;
    }
    if (upToDateIds.length > 0) {
      return `已是最新：${upToDateIds.join("、")} 无需续更。`;
    }
    return "暂无可续更的本地数据集。";
  },
  datasetMetaSummary: (
    barsCount,
    sizeLabel,
    derivCoveredCount,
    derivTotalCount,
    legacyHasDerivatives,
  ) => {
    const base = `K 线 ${barsCount.toLocaleString()} 条 · 磁盘 ${sizeLabel}`;
    if (derivTotalCount !== undefined && derivTotalCount > 0) {
      return `${base} · 衍生品已覆盖 ${derivCoveredCount ?? 0}/${derivTotalCount} 项`;
    }
    if (legacyHasDerivatives) {
      return `${base} · 衍生品已记录`;
    }
    return base;
  },
  datasetCoverageMissingBadge: "缺失",
  datasetCoverageUnavailableBadge: "平台不支持",
  datasetCoverageSpotNote: "现货标的 · 仅历史 K 线",
  datasetCoverageLegacyRange: (startYmd, endYmd) => `衍生品区间：${startYmd} → ${endYmd}`,
  datasetBarsChipCount: (count) => `${count.toLocaleString()} 根`,
  datasetDerivRowCount: (count) => `${count.toLocaleString()} 条`,
  chartGapSyncingBadge: "补齐断层中...",
  chartGapDetectedBadge: "历史断层 · 点击续更",
  chartGapTooltip: (gapCount) => `检测到 ${gapCount} 处历史 K 线断层，点击立即增量续更`,
  chartViewingGapDetectedBadge: "存在断层 · 点击重试",
  chartViewingGapTooltip: (gapCount) => `当前视口检测到 ${gapCount} 处 K 线断层，点击重新拉取补齐`,
  chartStaleBarsBadge: (missingClosedCount) =>
    missingClosedCount <= 99 ? `落后 ${missingClosedCount} 根 · 刷新` : "K线滞后 · 刷新",
  chartStaleBarsTooltip: (latestLabel, missingClosedCount) =>
    `最新 K 线停留在 ${latestLabel}，已落后至少 ${missingClosedCount} 根已收盘 K 线，点击立即刷新`,
  downloadJobsHeading: "下载任务队列",
  downloadActiveJobsBadge: (activeCount) => `${activeCount} 进行中`,
  emptyDownloadJobs: "暂无后台数据下载任务，请在上方选择标的后开始下载。",
  downloadStateLabels: {
    QUEUED: "排队中",
    RUNNING: "下载中",
    PAUSED: "已暂停",
    COMPLETED: "已完成",
    FAILED: "失败",
    CANCELLED: "已取消",
  },
  downloadSourceLabels: {
    HUMAN: "人工发起",
    SCRIPT: "系统补缺",
    AI: "AI 发起",
  },
  pauseJobBtn: "暂停",
  resumeJobBtn: "继续",
  cancelJobBtn: "取消",
  downloadStatsSummary: (bars, derivs, sizeLabel) =>
    `K 线 ${bars.toLocaleString()} 条 · 衍生品 ${derivs.toLocaleString()} 条 · 磁盘 ${sizeLabel}`,
  downloadCoveragePrefix: "覆盖区间：",
  feedStatus: {
    LIVE: "实时流",
    DEMO: "演示流",
    RECONNECTING: "重连中",
    BACKFILLING: "补齐缺口",
    STALE: "无推送",
    OFFLINE: "本地离线",
  },
  feedStatusTooltip: (mode, detail) => {
    const base =
      mode === "LIVE"
        ? "K 线实时流正常"
        : mode === "STALE"
          ? "K 线实时流长时间无推送，图表可能未更新"
          : mode === "RECONNECTING"
            ? "K 线实时流正在重连"
            : mode === "BACKFILLING"
              ? "正在补齐缺失 K 线"
              : mode === "DEMO"
                ? "离线演示数据流"
                : "实时连接已断开";
    return detail && detail.trim().length > 0 ? `${base}：${detail}` : base;
  },
  derivMark: "标记价",
  derivIndex: "指数价",
  derivBasis: "基差",
  derivFunding: "资金费率",
  derivOi: "持仓量",
  derivTopLs: "大户多空比",
  pinCollectorBtn: (pinned, count, max) =>
    pinned ? `已钉选后台 (${count}/${max})` : `钉选后台 (${count}/${max})`,
  pinCollectorTitle: "切换当前永续标的后台常驻录制（K 线与衍生品）",
  pinnedListToggleTitle: "查看或管理全部已钉选的后台常驻采集标的",
  pinnedListHeading: "后台常驻采集清单",
  unpinInstrumentAria: (id) => `取消钉选 ${id}`,
  coveragePerpBadge: (count) => `数据覆盖 (${count})`,
  coveragePerpBadgeTooltip: "查看当前已加载 K 线与衍生品历史覆盖说明",
  coverageBarsTitle: "已加载 K 线",
  coverageBarsRangeText: (earliestLabel, latestLabel, count) =>
    `${earliestLabel} ~ ${latestLabel}（${count.toLocaleString()} 根）`,
  coverageBarsEmpty: "暂无已加载 K 线",
  coverageDerivativesTitle: "衍生品覆盖",
  coverageDerivativesArchivedText: (earliestLabel, latestLabel, coveredCount, totalCount) =>
    `已归档 ${earliestLabel} ~ ${latestLabel}（${coveredCount}/${totalCount} 项）`,
  coverageDerivativesArchivedLegacyText: (earliestLabel, latestLabel) =>
    `已归档 ${earliestLabel} ~ ${latestLabel}`,
  coverageDerivativesViewingCacheText: (windowSummary) => `临时看盘缓存（${windowSummary}）`,
  coverageDerivativesVenueWindow: (venueLabel, detail) => `${venueLabel} REST ${detail}`,
  coverageDerivativesGenericWindow: "近 7 天或交易所最近窗口",
  coverageDerivativesGapNote:
    "注意：更早左滑 K 线仅包含 OHLCV 价格数据；如需更早衍生品指标，请先执行历史下载归档。",
  coverageDownloadHistoryBtn: "下载 / 管理历史归档",
  coverageSpotBadge: (count) => `K 线区间 (${count})`,
  coverageSpotBadgeTooltip: "查看当前已加载 K 线时间覆盖边界与本地归档状态",
  storageTierArchivedBadge: "已归档",
  storageTierArchivedTooltip:
    "已归档数据集：冷热分层本地库持久化，支持断层检测与增量续更（点击管理/下载）",
  storageTierViewingCacheBadge: "临时缓存",
  storageTierViewingCacheTooltip:
    "临时看盘缓存：滚动保留近 7 天 / 1,000 根与当前会话左滑数据，尚未持久化归档（点击下载归档）",
  timeframeAria: "快捷周期切换",
  timeframeSelectAria: "全部 K 线级别",
  chartTimeframesAria: "图表 K 线级别切换",
  timeframeTooltip: (tf) => TIMEFRAME_TOOLTIPS_ZH[tf],
  wsLive: "实时连接",
  wsConnecting: "连接中",
  wsHttp: "HTTP 快照",
  localConnLive: "本地连接",
  localConnConnecting: "本地连接中",
  localConnOffline: "本地离线",
  localConnTooltip: (status) =>
    status === "connected"
      ? "本地连接正常：界面已连接本地权限网关守护进程（不代表交易所上游行情状态）"
      : status === "connecting"
        ? "本地连接中：正在连接本地权限网关守护进程"
        : "本地连接已断开：未连上本地权限网关守护进程",
  upstreamLabels: {
    LIVE: "上游行情: 实时",
    DEMO: "上游行情: 演示流",
    BACKFILLING: "上游行情: 补齐中",
    RECONNECTING: "上游重连中",
    STALE: "上游无推送",
    OFFLINE: "上游已断开",
    IDLE: "上游待机",
  },
  upstreamTooltip: (summary) => {
    const title =
      summary.state === "LIVE"
        ? "交易所上游实时行情流正常"
        : summary.state === "DEMO"
          ? "当前为离线演示行情流"
          : summary.state === "BACKFILLING"
            ? "正在向交易所回补历史与断层 K 线"
            : summary.state === "RECONNECTING"
              ? `交易所上游行情连接中断，正在重连（累计重试 ${summary.maxReconnectAttempt} 次）`
              : summary.state === "STALE"
                ? "交易所上游长时间无新推送，当前图表数据可能滞后"
                : summary.state === "OFFLINE"
                  ? "交易所上游行情流已断开"
                  : "当前暂无活跃的上游采集流";
    if (summary.detailLines.length === 0) {
      return summary.reason ? `${title}：${summary.reason}` : title;
    }
    return `${title}\n${summary.detailLines.join("\n")}`;
  },
  gapHudBadge: (gapCount, missingBars) =>
    `⚠ 断层 ${gapCount} 处 · 缺 ${missingBars} 根`,
  gapHudTooltip: (lines) =>
    `图表时间轴中存在缺失 K 线区间（对应位置已按真实时间留白）\n${lines.join("\n")}`,
  tailLagBadge: (durationLabel, latestLabel) =>
    `⏱ 行情滞后 ${durationLabel} · 最新 ${latestLabel}`,
  tailLagTooltip: (latestLabel, expectedLabel, missingClosedBars) =>
    `当前最新 K 线停留在 ${latestLabel}（应于 ${expectedLabel} 后更新${
      missingClosedBars > 0 ? `，已滞后 ${missingClosedBars} 根已闭合周期` : ""
    }），请检查左下角上游行情状态或网络连通性`,
  statusbarRefreshBtn: "刷新",
  statusbarRefreshing: "刷新中...",
  statusbarRefreshTooltip: "向交易所补拉缺失与最新 K 线、尝试重连上游流并刷新图表",
  systemMode: {
    ANALYSIS_ONLY: "仅分析模式",
    ACTIVE: "运行中",
    REDUCING: "只减仓模式",
    LATCHED_STOP: "单向停止已锁死",
  },
  keepDaemon: "关窗保留后台运行",
  newChartBtn: "新图表",
  newChartTitle: "打开标的选择器并在新面板打开图表",
  resetLayoutBtn: "重置布局",
  resetLayoutTitle: "恢复默认图表布局",
  chartWorkspaceAria: "多图停靠工作区",
  paneMaximizeAria: "最大化面板",
  paneRestoreAria: "还原面板",
  linkMenuLabel: "联动",
  linkMenuAria: "多图联动开关",
  linkMenuTitle: "配置多图联动：标的、周期、十字线、时间轴、画线",
  linkageItems: {
    symbol: {
      label: "标的",
      title: "切换任一图表标的时，所有图表同步切换标的并保留各自周期",
    },
    timeframe: {
      label: "周期",
      title: "切换任一图表周期时，所有图表同步切换周期",
    },
    crosshair: {
      label: "十字线",
      title: "鼠标在一个图表移动时，其他图表显示对齐的虚线十字线",
    },
    viewport: {
      label: "时间轴",
      title: "平移或缩放一个图表时，其他图表跟随对齐（按右边缘对齐）",
    },
    drawings: {
      label: "画线",
      title: "画线过程中同标的其他图表实时显示预览并同步更新",
    },
  },
  paneFocusedBadge: "焦点",
  paneSwitchSymbolAria: "切换此窗格标的",
  paneCloseAria: "关闭此分屏窗格",
  lightMode: "浅色模式",
  darkMode: "深色模式",
  localeButtonText: "中文 → EN",
  localeButtonAria: "切换中英文 / Switch language",
  triggerLatchingStop: "触发单向停止",
  manualStopReason: "工作台人工触发单向停止",
  emergencyStopBtn: "紧急停机",
  emergencyStopPendingBtn: "停机中…",
  emergencyStopUnconfirmedBtn: "停机未确认 · 重试",
  emergencyStopLockedBtn: "已锁定",
  emergencyStopTooltip: "触发系统单向停止保护态（全局锁死执行边界，非当前账户平仓）",
  emergencyStopUnconfirmedTooltip: "网关未确认系统停机已生效，点击重试",
  emergencyStopLockedTooltip: "系统已锁定；解锁请使用下方横幅",
  stopModePending: "停机请求中",
  stopModeUnconfirmed: "停机未确认",
  stopModeLocked: "已锁定",
  latchedStopTitle: "系统已锁定停机",
  latchedStopBody: " — 执行边界已锁死（非仅当前账户平仓），仅经人工确认后可解锁至仅分析模式。",
  unlockSystem: "解锁至仅分析…",
  unlockConfirmTitle: "确认解锁至「仅分析」",
  unlockConfirmBody:
    "解锁后系统将进入仅分析模式，可以看盘、唤醒 AI 与生成草稿，不会自动恢复交易。如需恢复交易，请在执行账户面板中手动切换。",
  unlockConfirmAuditNote: "此操作将写入不可变审计记录。",
  unlockConfirmBtn: "确认解锁至仅分析",
  unlockConfirmPendingBtn: "解锁中…",
  stopUnconfirmedError: (actualMode) =>
    actualMode
      ? `网关未确认停机已锁定（返回模式：${actualMode}），请重试。`
      : "网关未确认停机已锁定，请检查连接后重试。",
  unlockStillLockedError: "网关仍返回锁定状态，解锁未完成。",
  auditRefreshFailedPrefix: "操作已生效，但审计记录刷新失败：",
  gatewayModeApiUnavailable: "当前网关未提供交易模式切换接口。",
  modeSwitchMismatchError: (expected, actual) =>
    `请求切换为「${expected}」，但网关返回「${actual}」。`,
  gatewayErrorPrefix: "网关错误：",
  dismissErrorAria: "关闭网关错误提示",
  retry: "重试",

  panelChart: "K 线看盘",
  panelChartExtra: (seq) => `K 线看盘 ${seq}`,
  panelPluginsOverlays: "插件与图表标记",
  panelAlertsAudit: "盘面预警与审计",
  panelDraftInbox: "提议草稿箱",
  mobileTabsAria: "工作台面板",
  mobileChart: "看盘",
  mobilePlugins: "插件",
  mobileDrafts: (count) => `草稿 (${count})`,
  mobileAlerts: "预警",

  loadingBars: "正在加载行情 K 线...",
  noBars: "暂无 K 线数据",
  loadMoreHistoryBtn: "« 更早K线",
  loadingMoreHistoryBtn: "加载历史中...",
  historyEarliestBtn: "已到最早",
  loadMoreHistoryTitle: "向左加载更多历史 K 线（也可直接左拖图表）",
  historyEarliestTitle: "已加载至当前接口可获取的最早历史 K 线",
  switchingTimeframeBadge: "切换周期中...",
  priceScaleLogBtn: "对数",
  priceScaleLogAria: "价格轴：对数坐标（点击切换为线性坐标）",
  priceScaleLinearAria: "价格轴：线性坐标（点击切换为对数坐标）",
  priceScaleSwitchToLogTooltip: "当前线性坐标 · 点击切换为对数坐标（Log）",
  priceScaleSwitchToLinearTooltip: "当前对数坐标（Log）· 点击切换为线性坐标",
  chartVolumeBtn: "VOL/成交量",
  chartVolumeOnAria: "主图底部成交量：已显示（点击隐藏）",
  chartVolumeOffAria: "主图底部成交量：已隐藏（点击显示）",
  chartVolumeHideTooltip: "主图底部成交量柱已开启 · 点击隐藏",
  chartVolumeShowTooltip: "主图底部成交量柱已隐藏 · 点击显示",
  marketDataPopoverTitle: "市场数据副图",
  marketDataClearBtn: "全部关闭",
  marketDataPerpOnlyTooltip: "仅永续合约标的可查看",
  marketDataOptions: {
    oi: "OI/持仓量",
    rates: "FR/费率基差",
    ratio: "LS/大户多空比",
    "cvd-usd": "CVD/现货永续净差",
  },
  marketDataOptionTooltips: {
    oi: "显示交易所未平仓合约名义价值 (USDT) 历史副图",
    rates: "显示资金费率与基差 (bps) 历史副图",
    ratio: "显示大户持仓多空比历史副图",
    "cvd-usd": "显示同 USD 量纲现货 vs 永续累计主动成交差副图",
  },
  ohlc: {
    open: "开",
    high: "高",
    low: "低",
    close: "收",
  },
  chartEnginePrefix: "图表引擎：",
  chartMetaSummary: (inst, tf, barCount, overlayCount) =>
    `${inst} · ${tf} · ${barCount} 根 K 线 · ${overlayCount} 个图表标记`,

  pluginsTitle: "确定性插件",
  pluginsLoadedCount: (count) => `已加载 ${count} 个`,
  pluginOn: "启用",
  pluginOff: "停用",
  pluginToggleAria: (id) => `切换插件 ${id}`,
  pluginGroupIndicators: "技术指标",
  pluginGroupStructures: "市场结构",
  pluginGroupSignals: "信号与异动监控",
  pluginKindSignalMonitor: "信号/标记",
  pluginMarketDataSeparationNote:
    "原始市场数据（成交量 / OI / 费率基差 / 多空比）请从 K 线下方「市场数据」栏直接点击开关。",
  applyBtn: "应用",
  mustBeInteger: (label) => `${label} 必须为整数`,
  overlaysTitle: "单层图表标记",
  overlaysShownCount: (shown, total) => `显示 ${shown}/${total}`,
  sourceFilterLabel: "产出来源",
  kindFilterLabel: "标记类型",
  outputSources: {
    HUMAN: "人工",
    SCRIPT: "脚本",
    AI: "AI",
  },
  kindGroups: {
    KEY_LEVEL: "关键位",
    MARKET_STRUCTURE: "市场结构",
    TRENDLINE: "趋势线",
    CHANNEL: "通道",
    ANNOTATION: "注释",
    DRAWING: "画线工具",
  },
  overlayKinds: {
    key_level: "关键位",
    zone: "价格区间",
    confluence_band: "共振带",
    trendline: "趋势线",
    channel: "通道",
    annotation: "注释",
    drawing: "画线",
  },
  keyLevelTitlePlaceholder: "人工关键位标题",
  keyLevelTitleAria: "关键位标题",
  keyLevelPricePlaceholder: "价格（如 50150.0）",
  keyLevelPriceAria: "关键位价格",
  addHumanLevelBtn: "添加人工关键位",
  keyLevelTitleRequired: "请输入关键位标题。",
  emptyOverlays: "当前筛选条件下暂无图表标记。",
  lineageSummary: (prevSourceLabel, curSourceLabel, parentId) =>
    `来源链：${prevSourceLabel} → ${curSourceLabel} (${parentId})`,
  lineageRootTitle: (rootId) => `原始标记：${rootId}`,
  humanSuffix: "(人工)",
  editTitleAria: (overlayId) => `编辑标题 ${overlayId}`,
  editPriceAria: (overlayId) => `编辑价格 ${overlayId}`,
  editAsHumanBtn: "作为人工版本编辑",
  briefingsTitle: "市场简报",
  briefingsCount: (count) => `${count} 条简报`,
  briefingsShowArchivedBtn: "显示归档",
  briefingsHideArchivedBtn: "仅看有效",
  briefingArchivedBadge: "已归档",
  briefingRationaleLabel: "判断依据",
  briefingCreatedAtLabel: "创建时间",
  briefingAuthorLabel: "作者",
  briefingEvidenceLabel: "证据引用",
  emptyBriefings: "当前筛选条件下暂无市场简报。外部 AI 或人工绑定证据快照发布的解读将显示于此。",
  clearAiOutputsBtn: "清理 AI",
  clearingAiOutputsBtn: "清理中...",
  deactivateBtn: "软停用",
  scriptProtectedBadge: "脚本只读",
  sourceToggleAria: (label, active) => `${label} 图层${active ? "（显示中，点击隐藏）" : "（已隐藏，点击显示）"}`,

  draftInboxTitle: "提议草稿箱",
  pendingDraftsCount: (count) => `${count} 条待审阅`,
  emptyDrafts:
    "暂无待审阅的提议草稿。外部智能体绑定证据快照提交的产物将在此等待人工确认。",
  draftKinds: {
    chart_overlay: "图表标记",
    market_brief: "异动简报",
    trade_plan: "交易计划",
  },
  snapshotBtn: (id) => `证据快照：${id}`,
  confirmPromoteBtn: "确认并升格",
  discardBtn: "驳回丢弃",
  snapshotInspectorTitle: (id) => `证据快照：${id}`,
  closeBtn: "关闭",
  snapshotStats: (bars, derivs, cutoffIso) =>
    `K 线数：${bars} · 衍生品采样：${derivs} · 截止时刻：${cutoffIso}`,
  localizeSnapshotReason: (reason) => {
    const map: Record<string, string> = {
      ALERT_TRIGGER: "盘面预警触发",
      AGENT_PROPOSAL: "智能体提议固化",
      MANUAL_VIEW: "人工查看固化",
      RESEARCH_AUDIT: "研究审计固化",
    };
    return map[reason] ?? reason;
  },
  snapshotReplayReadonlyBadge: "只读快照回放",
  snapshotReplayCutoffLabel: "截断时刻",
  snapshotReplayReasonLabel: "冻结原因",
  snapshotReplayParamRecorded: "快照当时参数",
  snapshotReplayParamFallback: "使用当前参数（旧快照未记录插件上下文）",
  snapshotReplayPluginWarnings: (count) => `插件提示 ${count} 条`,
  snapshotReplayExitBtn: "退出回放",
  snapshotReplayReadonlyTooltip: "快照只读回放中已禁用",
  freezeSnapshotBtn: "冻结快照",
  freezingSnapshotBtn: "冻结中…",
  freezeSnapshotTooltip:
    "冻结当前图表防前视证据快照（含行情、衍生品与插件参数）",
  snapshotsTitle: "证据快照",
  snapshotsCount: (count) => `${count} 条快照`,
  emptySnapshots:
    "暂无证据快照。点击图表工具栏「冻结快照」可人工固化当前盘面，盘面预警触发或外部智能体提议时也会自动保存。",
  snapshotReasonFilterAria: "按冻结原因筛选快照",
  snapshotReasonFilterAll: "全部来源",
  snapshotReplayBtn: "图上回放",
  snapshotFreezeCurrentBtn: "冻结当前图表快照",

  alertsTitle: "盘面预警",
  activeAlertsCount: (count) => `${count} 条生效中`,
  alertNamePlaceholder: "预警名称",
  alertNameAria: "预警名称",
  alertKindAria: "预警触发条件",
  alertConditions: {
    price_cross_above: "向上突破价格",
    price_cross_below: "向下跌破价格",
    overlay_touch: "触及图表标记",
    plugin_signal: "插件信号触发",
    indicator_condition: "指标条件触发",
  },
  indicatorAlert: {
    lhsLabel: "左侧指标",
    rhsLabel: "右侧指标",
    opLabel: "条件",
    operandKindLabel: "操作数类型",
    indicatorLabel: "指标",
    seriesLabel: "输出线",
    priceFieldLabel: "K线价格",
    constantPlaceholder: "数值（如 70 或 50000）",
    paramsHint: "规则独立持有参数快照，调整图表样式不会篡改预警",
    evaluationModeNote: "严格在已收盘 K 线确认触发",
    onBarCloseBadge: "收盘确认",
    emptyIndicators: "暂无可用于条件预警的序列指标。",
    requiredError: "请输入预警名称并完善指标条件两侧参数或常量值。",
    invalidConstantError: "常量值必须为合法数字。",
    prefillActiveBadge: "已从图表指标预填",
    clearPrefillBtn: "重置",
    classicBadge: "经典",
    customBadge: "插件",
    noSeriesParams: "无参数",
    operators: {
      cross_above: "上穿",
      cross_below: "下穿",
      gt: "大于 (>)",
      gte: "大于等于 (≥)",
      lt: "小于 (<)",
      lte: "小于等于 (≤)",
    },
    operandKinds: {
      series: "指标序列",
      price: "K线价格",
      constant: "固定数值",
    },
    priceFields: {
      open: "开盘价",
      high: "最高价",
      low: "最低价",
      close: "收盘价",
    },
  },
  alertTargetOverlayPlaceholder: "图表标记 ID",
  alertTargetPricePlaceholder: "目标价格",
  alertTargetAria: "预警目标值",
  alertPluginAria: "选择信号插件",
  alertSignalAria: "选择插件信号",
  alertSignalAllOption: "全部信号 (*)",
  emptySignalPlugins: "暂无声明信号的可用插件（需声明信号输出）。",
  alertPluginDisabledWarning: "该插件当前已禁用，预警不会触发。",
  alertPluginDisabledBadge: "插件已禁用（不会触发）",
  alertPluginDisabledShort: "已禁用",
  signalDirections: {
    bullish: "看多",
    bearish: "看空",
    neutral: "中性",
  },
  createAlertBtn: "新建预警",
  alertRequiredError: "请输入预警名称和目标值。",
  alertSignalRequiredError: "请输入预警名称并选择插件信号。",
  emptyAlerts: "暂无生效中的盘面预警。",
  alertStatuses: {
    active: "监控中",
    paused: "已暂停",
    deactivated: "已停用",
  },
  alertTriggerOnceBadge: "单次",
  alertsHealthPausedBanner: (instrumentId) =>
    `${instrumentId} 当前存在严重行情/网络/数据异常，后台预警求值已自动暂停，待异常恢复后自动重启。`,
  alertsHealthPausedAction: "查看健康详情",
  alertHealthPausedBadge: "异常暂停",
  pauseBtn: "暂停",
  resumeBtn: "恢复",
  disableBtn: "停用",
  alertSourceScopeHint: (sourceLabel) => `${sourceLabel} 来源托管`,
  alertSourceFilterAll: "全部来源",
  triggersTitle: "预警触发与证据快照",
  emptyTriggers: "暂无盘面预警触发记录。",
  auditTitle: "权限与接口层审计记录",
  recentAuditsCount: (count) => `最近 ${count} 条`,
  emptyAudits: "暂无审计记录。",
  auditDecisions: {
    ALLOW: "放行",
    DENY: "拒绝",
  },
  localizeAuditPrincipal: (principal) => {
    const map: Record<AuditPrincipal, string> = {
      HUMAN: "人工终端",
      EXTERNAL_AGENT: "外部智能体",
      RESEARCH_SCRIPT: "研究工具",
      ANONYMOUS: "未鉴权请求",
    };
    return map[principal] ?? principal;
  },

  railChart: "看盘",
  railPlugins: "指标",
  railOverlays: "标记",
  railDrafts: "草稿",
  railAlerts: "预警",
  railAudit: "审计",
  railData: "数据",
  railDaemon: "后台",

  inspectorPluginsTab: "插件",
  inspectorOverlaysTab: "标记",
  inspectorDraftsTab: "草稿",
  inspectorResearchTab: "研究",
  researchTitle: "历史结构与信号研究",
  researchPanel: {
    instrumentLabel: "交易标的",
    timeframeLabel: "K线周期",
    rangeLabel: "历史区间",
    preset7d: "7天",
    preset30d: "30天",
    preset90d: "90天",
    startDateLabel: "开始日期",
    endDateLabel: "结束日期",
    horizonBarsLabel: "观察窗口 (K线数)",
    pluginsLabel: "扫描指标与插件",
    pluginsSearchPlaceholder: "筛选经典指标或自定义插件...",
    classicGroupLabel: "经典技术指标",
    customGroupLabel: "结构与信号插件",
    showAllPluginsBtn: (count) => `展开全部 (${count})`,
    selectedCountBadge: (count) => `已选 ${count} 项`,
    conditionsTitle: "指标条件扫描（可选）",
    addConditionBtn: "添加条件",
    removeConditionAria: "移除指标条件",
    emptyConditionsHint:
      "未添加条件时将扫描所选插件自带的结构或信号；添加条件可扫描 EMA(20) 上穿 EMA(50) 等交叉或阈值事件。",
    conditionSelectError: "请至少选择一个扫描插件或添加一条有效指标条件。",
    parameterSetsTitle: "参数对比组 (1–5 组)",
    addSetBtn: "新增对比组",
    removeSetAria: "移除参数组",
    setLabelPlaceholder: "参数组名称",
    defaultSetLabel: (index) => `参数组 ${index + 1}`,
    noParamsLabel: "所选插件无可调参数",
    runScanBtn: "开始后台扫描",
    submittingBtn: "提交中...",
    cancelScanBtn: "取消扫描",
    cancellingBtn: "正在取消...",
    estimatedDurationHint: (estimatedBars, setsCount) =>
      `预计扫描约 ${estimatedBars.toLocaleString()} 根 K 线 × ${setsCount} 组参数（约需数秒至数十秒），将在后台让出事件循环运行，不阻塞实时看盘。`,
    jobStatus: {
      queued: "排队中",
      running: "扫描中",
      completed: "已完成",
      cancelled: "已取消",
      failed: "失败",
    },
    progressSummary: (completedSets, totalSets, barsProcessed, totalBars) =>
      `参数组 ${completedSets}/${totalSets} · K 线 ${barsProcessed}/${totalBars}`,
    recentJobsTitle: "最近扫描任务",
    warningsHeading: "数据覆盖告警（结果可能不完整）",
    warningsShowAllBtn: (count) => `展开全部 (${count})`,
    warningsCollapseBtn: "收起",
    warningsMoreCount: (count) => `另有 ${count} 条覆盖告警`,
    summaryTitle: "统计总览",
    metricTriggers: "触发次数",
    metricEvaluated: "可评估样本",
    metricTouchRate: "触及率",
    metricBounceRate: "反弹率",
    metricBreakRate: "跌破率",
    metricMeanMfe: "MFE 均值",
    metricMedianMfe: "MFE 中位数",
    metricMeanMae: "MAE 均值",
    metricMedianMae: "MAE 中位数",
    distributionTitle: "MFE / MAE 偏移分布图 (%)",
    mfeLegend: "MFE 有利偏移",
    maeLegend: "MAE 不利偏移",
    comparisonTitle: "多组参数并排对比",
    colSet: "参数组",
    colTriggers: "触发",
    colTouchRate: "触及率",
    colBounceRate: "反弹率",
    colBreakRate: "跌破率",
    colMeanMfe: "MFE均值",
    colMeanMae: "MAE均值",
    hitsTitle: (count) => `命中明细 (${count})`,
    emptyHitsTitle: "当前区间未命中结构或信号",
    emptyHitsBody: "请尝试扩大历史时间范围、切换周期或调整插件参数后重新扫描。",
    selectPluginError: "请至少选择一个扫描插件。",
    invalidRangeError: "结束日期不能早于开始日期。",
    apiUnavailableError: "研究后台扫描接口未配置。",
    hitOutcomeTouched: "已触及",
    hitOutcomeBounced: "反弹",
    hitOutcomeBroken: "跌破",
    hitOutcomeUntouched: "未触及",
    jumpToChartHint: "点击定位图表至该触发时间",
    directions: {
      bullish: "看多",
      bearish: "看空",
      neutral: "中性",
    },
    hitKinds: {
      structure: "结构",
      signal: "信号",
    },
  },
  closeInspectorAria: "收起右侧面板",
  pluginConfigBtnAria: (pluginId) => `展开参数配置 ${pluginId}`,

  bottomAlertsTab: (count) => `盘面预警 (${count})`,
  bottomTriggersTab: (count) => `触发与证据快照 (${count})`,
  bottomSnapshotsTab: (count) => `证据快照 (${count})`,
  bottomAuditTab: (count) => `权限与接口层审计记录 (${count})`,
  toggleBottomConsoleAria: "切换底部监控面板",

  toolbarIndicatorsBtn: "指标",
  toolbarOverlaysBtn: "标记",
  quickPluginsLabel: "图层",
  quickSourcesLabel: "来源",
  settingsBtnAria: "工作台设置",
  settingsThemeLabel: "外观主题",
  settingsLocaleLabel: "界面语言",
  settingsNotificationsLabel: "通知设置",
  chartEngineAttributionPrefix: "图表引擎：",
  gatewayFallbackVenue: "权限网关",
  externalAiBtnAria: (status, count) =>
    status === "disconnected"
      ? "外部 AI 接入（本地网关已断开）"
      : status === "online"
        ? `外部 AI 接入（${count} 个活跃连接）`
        : "外部 AI 接入（空闲，点击打开配置）",
  statusbarHealthHealthyLabel: "健康",
  statusbarHealthDegradedLabel: "降级",
  statusbarHealthUnhealthyLabel: "异常",
  statusbarReconnectShort: (count) => `重连 ${count}`,
  daemonStatusBannerHint: (state) =>
    state === "recovering"
      ? "后台守护进程正在自动恢复，期间实时行情与操作可能短暂中断。"
      : "后台守护进程已停止，行情采集与预警监控暂停，请手动重启。",
  daemonStatusLabel: (on) => (on ? "后台常驻: 开" : "后台常驻: 关"),
  backgroundModeOnBadge: "后台常驻",
  backgroundModeOffBadge: "关窗退出",
  backgroundModeHint:
    "开启后关闭窗口会最小化到菜单栏托盘，保持行情采集、预警盯盘与唤醒分发继续运行。",
  daemonStateLabels: {
    running: "守护进程：运行中",
    recovering: "守护进程：恢复中...",
    stopped: "守护进程：已停止",
  },
  recoverDaemonBtn: "重新启动守护进程",
  recoveringDaemonBtn: "正在恢复...",
  spotDepthEmpty: "当前合约类型暂不支持永续衍生品明细。",
  orderBookDepthTitle: "永续衍生品明细",

  drawingToolbarAria: "图表画线工具栏",
  drawingToolSelect: "选择与移动 (Esc)",
  drawingToolHline: "水平线（关键位）",
  drawingToolTrendline: "趋势线",
  drawingToolBox: "矩形区间",
  drawingToolChannel: "平行通道",
  drawingToolText: "文字标注",
  drawingToolGroups: {
    levels: "水平与轴线",
    lines: "线条与射线",
    channels: "通道与分叉线",
    fibonacci: "斐波那契工具",
    shapes: "几何与画笔",
    forecast: "仓位测算与形态",
    annotations: "文字与标签",
  },
  drawingTools: {
    hline: "水平线（关键位）",
    hray: "水平射线",
    vline: "垂直线",
    crossline: "十字交叉线",
    trendline: "趋势线",
    ray: "射线",
    extendedline: "延长线",
    arrow: "箭头线",
    trendangle: "趋势角度线",
    infoline: "信息线",
    parallelchannel: "平行通道",
    disjointchannel: "不相交通道",
    flattopbottom: "平顶/平底通道",
    pitchfork: "干草叉分叉线",
    fibretracement: "斐波那契回撤",
    fibextensiontrend: "趋势斐波那契扩展",
    fibextension: "斐波那契扩展",
    fibchannel: "斐波那契通道",
    fibtimezones: "斐波那契时间周期",
    fibfan: "斐波那契扇形",
    box: "矩形区间",
    triangle: "三角形",
    ellipse: "椭圆",
    circle: "正圆",
    arc: "圆弧线",
    polyline: "连续折线",
    path: "路径箭头",
    freehand: "画笔",
    position: "多/空仓位",
    datepricerange: "时空尺（价格与周期范围）",
    headshoulders: "头肩型",
    xabcd: "XABCD 形态",
    abcd: "ABCD 形态",
    elliottimpulse: "艾略特驱动浪 (1-5)",
    elliottcorrection: "艾略特调整浪 (ABC)",
    text: "文字标注",
    callout: "气泡标注",
    pricelabel: "价格标签",
    pricenote: "价格注释",
  },
  drawingGroupMoreAria: (groupLabel) => `${groupLabel} — 展开工具菜单`,
  drawingToolMeasure: "测距尺",
  drawingToolEraser: "橡皮擦（点击删除人工/智能体画线）",
  drawingToolMagnet: (mode) =>
    mode === "strong"
      ? "磁吸：强吸附（点击关闭）"
      : mode === "weak"
        ? "磁吸：弱吸附（点击切强吸附）"
        : "磁吸：关闭（点击开启）",
  drawingToolStayMode: (on) => (on ? "连续画线：开启（点击关闭）" : "连续画线：关闭（点击开启）"),
  drawingToolUndo: "撤销画线 (Ctrl/Cmd+Z)",
  drawingToolRedo: "重做画线 (Ctrl/Cmd+Shift+Z)",
  scriptOverlayProtectedNotice: "脚本画的线不能删除，可关闭对应插件",
  externalAiConnect: {
    triggerLabel: "外部 AI 接入",
    modalTitle: "外部 AI 接入与状态",
    closeBtn: "关闭",
    refreshBtn: "刷新状态",
    retryBtn: "重新连接",
    daemonStatusLabel: "守护进程",
    daemonRunning: "运行中",
    daemonDisconnected: "已断开",
    daemonConnecting: "连接中",
    activityHeading: "外部智能体活性",
    statusOnline: (count) => `在线 (${count} 活跃)`,
    statusIdle: "空闲（暂无连接）",
    statusDisconnected: "未连接",
    mcpClientsLabel: "MCP 会话",
    wsClientsLabel: "WebSocket 客户端",
    latestActivityLabel: "最近活动",
    noActivityYet: "暂无外部 AI 调用记录",
    endpointHeading: "固定本机回环端点与持久化凭据",
    mcpUrlLabel: "MCP 端点地址",
    copyUrlBtn: "复制地址",
    credentialLabel: "外部智能体令牌（0600 权限）",
    showTokenBtn: "显示",
    hideTokenBtn: "隐藏",
    copyTokenBtn: "复制令牌",
    rotateTokenBtn: "轮换凭据",
    rotatingTokenBtn: "轮换中...",
    rotatedAtLabel: (timeStr) => `最近轮换：${timeStr}`,
    rotateHint: "轮换后旧令牌立即失效，请重新复制下方客户端配置。",
    rotateSuccess: "凭据已轮换并持久化保存，请更新外部宿主配置。",
    snippetsHeading: "一键复制宿主 MCP 配置",
    configPathLabel: "建议配置文件",
    copySnippetBtn: "复制 JSON 配置",
    copiedBadge: "已复制",
    disconnectedNotice: "当前未连接到 Talaria 守护进程，无法读取实时连接状态或轮换凭据。",
    unavailableNotice: "当前网关客户端未提供外部 AI 接入管理接口。",
    activeClientsTitle: "当前在线客户端",
  },
  wakeup: {
    barLabel: "协同唤醒",
    triggerBtn: "唤醒 AI",
    triggerAria: "打开唤醒 AI 编辑器",
    triggerDisabledTooltip: "快照回放只读模式下不可唤醒 AI",
    composerTitle: "唤醒 AI 分析",
    targetLabel: "目标",
    targetCurrentChartHint: "当前焦点图",
    anchorLabel: "锚点",
    scopeLabel: "数据口径",
    intentLabel: "任务意图",
    pickOnChartBtn: "在图上选择…",
    repickBtn: "重选",
    rightClickHint: "或右键 K 线「从这里唤醒」",
    sendBtn: "发送唤醒",
    cancelBtn: "取消",
    closeBtnAria: "关闭唤醒编辑器",
    dismissFeedbackBtn: "关闭提示",
    sendDisabledNoAnchor: "请先选择锚点",
    sendDisabledMismatch: "请先重选或确认绑定原图",
    accountModeIndependent: (modeLabel) => `账户：${modeLabel}（与口径无关）`,
    accountModeLabels: {
      backtest: "回测",
      paper: "模拟",
      live: "实盘",
    },
    mismatchBanner: (origin) => `锚点属于原图：${origin}`,
    keepOriginalChartBtn: "保持绑定原图",
    originalChartBoundNotice: (origin) => `已绑定原图：${origin}`,
    pickBannerBadge: "选锚点",
    pickBannerHintSingle: "点击一根 K 线，或 Shift+拖拽 选 K 线区间（Esc 取消）",
    pickBannerHintRange: "依次点两根 K 线，或 Shift+拖拽 选 K 线区间（Esc 取消）",
    pickBannerEmpty: "未选择",
    pickDoneBtn: "完成",
    activeBannerBadge: "当前唤醒",
    activeBannerNoConclusion: "无结论",
    recentTitle: "最近唤醒",
    selectHint: "切至单线/区间、Shift+拖拽或选中画线",
    selectHintSingle: "点击一根 K 线选中（Esc 取消）",
    selectHintRange: "拖拽或依次点两根 K 线（Esc 取消）",
    pickModeLabel: "选择模式",
    pickModeOff: "关",
    pickModeSingle: "单线",
    pickModeRange: "区间",
    pickModeOffHint: "关闭 K 线点选，正常看盘（仍支持 Shift+拖拽区间与选中画线）",
    pickModeSingleHint: "点击一根 K 线选中后自动关闭",
    pickModeRangeHint: "拖拽或依次点两根 K 线选区间，完成后自动关闭",
    clearSelectionBtn: "清除",
    modeLive: "实盘·全量",
    modeBacktest: "回测·防前视",
    modeLiveHint: "允许 AI 读取选中前后直至最新实盘全量数据",
    modeBacktestHint: "严格截断至选区末端，禁止偷看未来数据",
    notePlaceholder: "可选备注（如：确认假跌破收回与流动性支撑）...",
    wakeAiBtn: "唤醒 AI",
    wakingBtn: "发送中...",
    focusLabel: "当前焦点",
    focusIdle: "空闲（暂无唤醒焦点）",
    statusLabels: {
      WAITING_AGENT: "等待 AI 读取",
      READ_BY_AGENT: "AI 已读取",
      COMPLETED: "已完成",
    },
    sourceLabels: {
      HUMAN: "人工",
      SCRIPT: "脚本预警",
    },
    offlineGuidance:
      "当前未检测到在线外部 AI 客户端：锚点包已复制到剪贴板，可直接粘贴到 Antigravity / Claude / Cursor 对话框，或启用 Webhook 回调推送。",
    onlineSuccess: (wakeupId, webhookQueued) =>
      webhookQueued
        ? `已写入网关焦点 (${wakeupId}) 并排队 Webhook 推送。`
        : `已写入网关焦点 (${wakeupId})，在线外部 AI 可免粘贴直读。`,
    clipboardCopiedSuffix: "剪贴板锚点包已就绪。",
    clipboardFallbackNotice: "剪贴板写入受限，但已成功更新网关当前焦点。",
    openConnectBtn: "外部 AI / Webhook",
    webhookBtn: "Webhook",
    webhookOn: "开",
    webhookOff: "关",
    webhookTitle: "Webhook HTTP POST 回调",
    webhookEnabledLabel: "启用 Webhook 唤醒推送（异步非阻塞、记录审计）",
    webhookUrlLabel: "目标 URL (http / https)",
    webhookUrlPlaceholder: "http://127.0.0.1:8787/talaria-wakeup",
    webhookSaveBtn: "保存 Webhook",
    webhookSavingBtn: "保存中...",
    webhookSavedNotice: "Webhook 配置已保存。",
    webhookDeliveriesTitle: "最近投递记录",
    webhookNoDeliveries: "暂无 Webhook 投递记录",
    historyToggle: (count) => `唤醒记录 (${count})`,
    historyTitle: "近期唤醒事件",
    resultSummaryLabel: "分析结论摘要",
    closedWithoutConclusionBadge: "无结论关闭",
    emptyWakeups: "暂无唤醒事件记录。在图表选择 K 线/区间/画线后点击“唤醒 AI”，或等待脚本预警触发。",
    clearFocusBtn: "清空焦点",
    markCompletedBtn: "标记完成",
    inspectSnapshotBtn: "回放快照",
    singleBarTag: "单根 K 线",
    barRangeTag: (count) => `${count} 根区间`,
    overlayTag: "图表画线",
    cutoffLabel: "截断",
    batchWakeupBadge: (count) => `批量命中 ${count} 个标的`,
    suppressedWakeupBadge: (count) => `已抑制 ${count} 次`,
    openCollabRecordsBtn: (count) => `全部 ${count} 条 → 协同面板`,
    openCollabWebhookBtn: "Webhook 配置 → 协同面板",
  },
  systemHealthUi: {
    pillLabels: {
      healthy: "系统健康: 正常",
      degraded: "系统健康: 降级",
      unhealthy: "系统健康: 异常",
    },
    pillAria: (state, activeCount) =>
      `上游数据与系统健康状态：${state === "healthy" ? "正常" : state === "degraded" ? "降级" : "异常"}${
        activeCount > 0 ? `，${activeCount} 项活跃异常` : ""
      }（点击展开详情面板）`,
    tooltipHealthy: "上游行情流、数据完整性与系统组件均运行正常（点击打开健康监控面板）",
    tooltipAffectedInstruments: (instruments) => `受影响标的：${instruments.join("、")}`,
    tooltipAffectedFeeds: (feeds) => `异常数据流：${feeds.join("、")}`,
    panelTitle: "系统健康与异常监控",
    panelSubtitle: "只读观测面板 · 恢复稳定后自动消警",
    refreshBtn: "刷新状态",
    refreshingBtn: "刷新中...",
    refreshedBtn: "已刷新",
    refreshFailedBtn: "刷新失败",
    testNotificationBtn: "测试通知",
    testNotificationSendingBtn: "发送中...",
    testNotificationSentBtn: "已发送",
    testNotificationFailedBtn: "发送失败",
    testNotificationFailedHint: (detail) =>
      `系统通知发送失败${detail ? `（${detail}）` : ""}。请在 macOS「系统设置 → 通知」中为 Talaria 开启允许通知，并确认未开启专注模式。`,
    closeBtnAria: "关闭系统健康面板",
    updatedLabel: (timeStr) => `更新于 ${timeStr}`,
    affectedInstrumentsHeading: "受影响标的（已暂停预警）",
    checksHeading: (count) => `组件巡检矩阵 (${count})`,
    checksEmpty: "暂无组件巡检上报记录",
    checkStatusLabels: {
      pass: "正常",
      warn: "警告",
      fail: "故障",
    },
    layerLabels: {
      "data-foundation": "数据底座",
      core: "确定性核心",
      gateway: "权限网关",
      research: "研究工具",
      desktop: "桌面终端",
    },
    anomaliesHeading: "系统异常时间线",
    statusActiveTab: (count) => `当前活跃 (${count})`,
    statusResolvedTab: (count) => `7 天已恢复 (${count})`,
    categoryAll: "全部类别",
    categoryLabels: {
      network: "网络连通",
      rate_limit: "限频保护",
      data_freshness: "数据新鲜度",
      data_integrity: "数据完整性",
      storage: "存储与下载",
      plugin: "插件求值",
      gateway: "网关与回调",
    },
    instrumentAll: "全部标的",
    severityLabels: {
      info: "提示",
      warn: "警告",
      error: "错误",
      critical: "严重",
    },
    emptyHealthyTitle: "系统运行正常",
    emptyHealthyBody: "当前无活跃系统异常，所有被监控流与组件状态良好。",
    emptyFilteredBody: "当前筛选条件下无匹配异常记录。",
    emptyResolvedBody: "近 7 天内暂无已恢复的历史异常记录。",
    occurrencesLabel: (count) => `累计 ${count} 次`,
    firstSeenLabel: "首次发现",
    lastSeenLabel: "最近发生",
    resolvedAtLabel: "自动恢复",
    reasonLabel: "恢复原因",
    focusInstrumentBtn: "聚焦标的",
    openDownloadsBtn: "数据下载",
    groupToggleAria: (categoryLabel, expanded) =>
      `${categoryLabel}分组，点击${expanded ? "折叠" : "展开"}`,
    openNotificationSettingsBtn: "通知设置",
  },
  notificationsUi: {
    triggerLabel: "通知设置",
    triggerTooltip: "分域通知设置与外部 Webhook 接收端路由",
    modalTitle: "通知渠道与分域路由设置",
    closeBtn: "关闭",
    desktopSectionTitle: "本机桌面通知（内置接收端）",
    desktopEnabledLabel: "启用本机桌面弹窗",
    desktopDistinctSoundsLabel: "macOS 按通知域区分提示音",
    minHealthSeverityLabel: "健康异常最低弹窗级别",
    healthSeverityOptions: {
      warn: "警告及以上",
      error: "错误及以上",
      critical: "仅严重（单向停机）",
    },
    domainLabels: {
      trading_alerts: "盘面预警",
      ai_updates: "AI 协同动态",
      system_health: "系统健康",
    },
    domainDescriptions: {
      trading_alerts: "所有盘面预警规则触发（含人工、脚本与 AI 创建的预警）",
      ai_updates: "外部 AI 新增图表标记、市场简报、预警规则、完成协同或保存插件",
      system_health: "错误或严重级系统异常（5 分钟冷却，升级立即穿透）与单向停机切换",
    },
    domainSounds: {
      trading_alerts: "清脆提示音",
      ai_updates: "轻快提示音",
      system_health: "低沉提示音",
    },
    modeLabels: {
      on: "响铃弹窗",
      silent: "静音弹窗",
      off: "关闭",
    },
    testDomainBtn: "测试",
    testDomainSending: "发送中...",
    testDomainSent: "已发送",
    testDomainForcedHint: "注意：当前总开关或该通知域处于关闭状态，本次仅用于验证系统弹窗权限。",
    testDomainFailed: (detail) =>
      detail ? `发送失败：${detail}` : "发送失败，请检查系统通知权限。",
    receiversSectionTitle: "外部 HTTP Webhook 接收端（独立订阅域）",
    separationNote:
      "说明：此处仅向人推送交易预警、AI 动态或系统健康通知；用于唤醒外部 AI 智能体的协同唤醒回调仍在「外部 AI」面板中独立配置，互不干扰。",
    addReceiverBtn: "新增接收端",
    editReceiverBtn: "编辑",
    deleteReceiverBtn: "删除",
    testReceiverBtn: "测试投递",
    testingReceiverBtn: "投递中...",
    saveReceiverBtn: "保存接收端",
    savingReceiverBtn: "保存中...",
    cancelBtn: "取消",
    receiverNameLabel: "接收端名称",
    receiverNamePlaceholder: "例如：飞书运维群 / Telegram 交易群",
    receiverFormatLabel: "消息格式",
    receiverFormatLabels: {
      generic: "通用 JSON (Talaria)",
      feishu: "飞书机器人",
      dingtalk: "钉钉机器人",
      telegram: "Telegram 机器人",
      slack: "Slack 回调",
      discord: "Discord 回调",
    },
    receiverFormatPlaceholders: {
      generic: "https://example.com/webhook",
      feishu: "https://open.feishu.cn/open-apis/bot/v2/hook/...",
      dingtalk: "https://oapi.dingtalk.com/robot/send?access_token=...",
      telegram: "https://api.telegram.org/bot<TOKEN>/sendMessage",
      slack: "https://hooks.slack.com/services/...",
      discord: "https://discord.com/api/webhooks/...",
    },
    receiverUrlLabel: "回调地址 (URL)",
    receiverUrlPlaceholder: "https://example.com/webhook",
    receiverChatIdLabel: "Telegram 会话 ID",
    receiverChatIdPlaceholder: "例如：-1001234567890 或个人数字 ID",
    receiverValidationTelegramChatId: "使用 Telegram 机器人时请填写会话 ID（或在 URL 中附带 ?chat_id=...）。",
    receiverEnabledLabel: "启用此接收端",
    receiverNotifyOnResolvedLabel: "异常恢复时推送回执通知",
    receiverNotifyOnResolvedBadge: "恢复通知",
    receiverDomainsLabel: "订阅通知域",
    receiverEmpty: "暂未配置外部 Webhook 接收端。你可以新增多条接收端并分别勾选订阅域。",
    receiverValidationName: "请填写接收端名称。",
    receiverValidationUrl: "请填写有效的 http:// 或 https:// Webhook URL。",
    receiverValidationDomains: "请至少选择一个订阅通知域。",
    receiverTestSuccess: (domainLabel, statusCode) =>
      `[${domainLabel}] 测试投递成功${statusCode ? ` (HTTP ${statusCode})` : ""}`,
    receiverTestFailed: (detail) =>
      detail ? `测试投递失败：${detail}` : "测试投递失败",
    deliveriesHeading: "最近投递记录",
    deliveriesEmpty: "暂无外部 Webhook 投递记录。",
    deliveryDelivered: "成功",
    deliveryFailed: "失败",
    enabledBadge: "已启用",
    disabledBadge: "已停用",
    toastCloseAria: "关闭提醒",
    toastDomainTags: {
      trading_alerts: "预警",
      ai_updates: "AI",
      system_health: "健康",
    },
  },
  executionPanel: {
    panelTitle: "交易执行与两阶段账本",
    tabs: {
      positions: "持仓与风控干预",
      ledger: "两阶段复式账本",
      journal: "合规/违规拆账",
    },
    modeLabel: "交易系统状态",
    releaseStopBtn: "解除急停锁定",
    subAccountLabel: "子账户",
    autonomyLabel: "模拟盘 AI 自治",
    autonomyDraftOnly: "草案审阅（人工确认）",
    autonomyEnabled: "模拟盘自主（AI 全接管）",
    autonomyEnableBtn: "开启模拟盘 AI 全接管",
    autonomyDisableBtn: "切回人工审阅",
    autonomyLiveLocked: "实盘锁定（仅人工审批）",
    reconcileBtn: "对账核验",
    reconcilingBtn: "对账中...",
    equityLabel: "总权益",
    availableLabel: "可用保证金",
    pendingReserveLabel: "两阶段预留",
    lockedMarginLabel: "已锁定保证金",
    compositeLeverageLabel: "综合杠杆",
    lossStreakLabel: "连亏计数",
    activeRoundsTitle: "仓位回合",
    emptyRounds: "当前无活跃或历史仓位回合。",
    tightenStopBtn: "调整硬止损",
    newStopPlaceholder: "输入新止损价",
    moveToBreakevenBtn: "推保本",
    reduceHalfBtn: "减仓 50%",
    closeAllBtn: "全平",
    cancelEntryBtn: "撤单",
    widenConfirmPrompt: "检测到放宽止损将扩大单笔风险敞口，是否人工二次确认通过风控重算执行？",
    confirmWidenBtn: "确认放宽止损",
    cancelWidenBtn: "取消",
    ledgerTransfersTitle: "两阶段账本分录",
    emptyLedger: "暂无账本预留或记账流水。",
    journalSummaryTitle: "守规 vs 违规行为拆账",
    compliantLabel: "守规回合",
    violationLabel: "违规回合",
    rLeakageLabel: "违规净 R 漏损",
    pendingEvaluation: "待评估",
    pendingViolations: (count) => `${count} 笔待评估`,
    compliantPnlLabel: "守规净盈亏",
    violationPnlLabel: "违规净盈亏",
    emptyJournal: "暂无已平仓回合复盘记录。",
    draftStaleTitle: "价格已显著偏离草案锚定价",
    draftStaleAckBtn: "知悉偏离并确认执行",
    scanTab: "结构反应扫描",
    backtestTab: "全成本回测",
    backtestRunBtn: "运行全成本回测",
    backtestRunningBtn: "回测运行中...",
    backtestReplayBtn: "在图表上复盘买卖点",
    backtestStopReplayBtn: "退出回测复盘",
    waterfallTitle: "六维全成本归因瀑布",
    equityCurveTitle: "权益与基准对比曲线",
    residualZeroLabel: "恒等归因残差",
    entryTypeLabel: "入场类型",
    rUnitPctLabel: "单笔风险 R (%)",
    stopLossPctLabel: "止损幅度 (%)",
    takeProfitRRLabel: "止盈 R:R",
    slippageBpsLabel: "基础滑点 (bps)",
    enableValidationLabel: "启用样本外 + 隔离期 + 步进 + 平坦度检验",
    availabilityModeLabel: "可见时间模式",
    availabilityAssumptionLabel: "口径假设",
    availabilityModes: {
      event_clock: "事件时钟 (event_clock)",
      strict_pit: "严格 PIT (strict_pit)",
    },
  },
  benchmarkUi: {
    workspaces: {
      trade: "交易看盘",
      lab: "研究回测",
      audit: "账本与复盘",
    },
    dock: {
      positionsTab: "当前持仓",
      ordersTab: "保护条件单",
      draftsTab: "待审交易计划",
      historyTab: "历史回合",
      collapseBtn: "折叠",
      expandBtn: "展开终端",
      beAllBtn: "全部保本 BE",
      openAuditBtn: "账本明细 →",
      zeroSumOk: "守恒",
      unrealizedLabel: "未实现",
      compliantLabel: "守规",
      complianceAlertLabel: (count) => `违规 ${count}`,
      emptyPositions: "当前无活跃持仓回合。",
      emptyOrders: "当前无活跃保护止损/止盈单。",
      emptyDrafts: "当前无待审批交易计划草稿。",
      emptyHistory: "暂无已结束回合记录。",
    },
    ticket: {
      tabLabel: "定仓试算",
      title: "按风险单位定仓下单票",
      previewBtn: "试算仓位",
      riskPctLabel: "单笔风险比例 (%)",
      entryLabel: "计划入场价",
      stopLossLabel: "硬止损价 (SL)",
      takeProfitLabel: "目标止盈价 (TP)",
      leverageLabel: "杠杆倍数",
      qtyLabel: "建议手数",
      marginLabel: "所需保证金",
      liqLabel: "预估强平价",
      netRrLabel: "扣成本净 R:R",
      createDraftBtn: "生成交易计划草稿",
      draftCreatedMsg: "已提交交易计划草稿，请在收件箱确认。",
    },
    lab: {
      title: "离线研究与全成本回测工作区",
      deterministicModeBtn: "确定性策略回测",
      agentReplayModeBtn: "智能体盯盘回测",
      startDateLabel: "开始日期 (UTC)",
      endDateLabel: "结束日期 (UTC)",
      rangePresetAll: "全部",
      overviewTab: "概览与六维瀑布",
      tradesTab: "成交明细",
      validationTab: "样本外与防前视校验",
      runBacktestBtn: "运行全成本回测",
      cancelBtn: "取消回测",
      replayOnChartBtn: "跳主图复盘",
      noReportHint: "配置右侧/左侧参数后点击「运行全成本回测」，即可查看六维成本瀑布、权益曲线与逐笔成交复盘。",
      waterfallFormulaLabel: "六维恒等式：毛盈亏 − 延迟 − 滑点 − 费用 + 净资金费 − 强平罚金 ≡ 净盈亏",
      splitsTitle: "训练集 / 验证集 / 样本外切分",
      sensitivityTitle: "参数邻域扰动平坦度 (±5% / ±10%)",
      lookAheadLabel: "防前视审计",
      warmupDriftLabel: "预热漂移",
      flatnessLabel: "邻域平坦度",
    },
    agentReplay: {
      title: "智能体历史盯盘与随机分布回测",
      driverLabel: "驱动引擎模式",
      driverStochastic: "内置随机驱动 (多轮蒙特卡洛)",
      driverExternalMcp: "外部 MCP 智能体步进 (Claude/Codex)",
      driverLlmEndpoint: "内置大模型接口一键回放",
      driverHintStochastic: "无需外部密钥：同源 PIT 唤醒 + 温度随机扰动，多轮对比静态基线。",
      driverHintExternalMcp: "外部客户端通过回放决策接口逐唤醒点交互步进。",
      driverHintLlmEndpoint: "由守护进程按历史唤醒包自动调用兼容 OpenAI 接口；密钥仅驻留内存。",
      triggerModeLabel: "唤醒触发条件",
      triggerHybrid: "混合 (信号插件 + 周期检查点)",
      triggerKeyLevelAndSignal: "关键位反应 + 信号与持仓（PA 推荐）",
      triggerSignalAndPosition: "信号 + 持仓检查点",
      triggerBarClose: "固定周期检查点",
      triggerSignalPlugin: "仅策略信号触发",
      strideBarsLabel: "检查点步长 (K线数)",
      runsLabel: "蒙特卡洛轮次 N",
      temperatureLabel: "采样温度",
      thinkingLatencyLabel: "思考延迟 (ms)",
      anonymizeLabel: "防记忆脱敏沙盒（匿名标的 + 时间平移 + 价格归一化）",
      baselineLabel: "同窗口运行静态策略 A/B 对照",
      llmBaseUrlLabel: "接口地址",
      llmModelLabel: "模型名称",
      llmApiKeyLabel: "接口密钥（可选·不落盘）",
      llmApiKeyNote: "仅本次内存调用携带，严禁存入历史会话或审计。",
      llmPromptLabel: "系统角色提示词",
      startReplayBtn: "启动智能体盯盘回测",
      startingBtn: "初始化回放...",
      cancelReplayBtn: "停止回放",
      sessionsHistoryLabel: "历史回放会话",
      emptyHint: "选择驱动模式并启动回放，系统将严格按截断时间前的历史切片投喂，计量思考延迟与随机分布。",
      driverKpiLabel: "驱动与会话进度",
      medianP10P90Label: "中位收益 (P10 ~ P90)",
      abAlphaLabel: "相对静态基线超额收益（胜率）",
      medianWorstDdLabel: "中位 / 最差最大回撤",
      agreementLatencyLabel: "决策一致率 / 思考延迟",
      sandboxResidualLabel: "防记忆沙盒 / 账本残差",
      sandboxOn: "脱敏沙盒已开启",
      sandboxOff: "原始标的",
      overviewTab: "收益瀑布与 A/B 对照",
      distributionTab: "多轮蒙特卡洛分布",
      tracesTab: "AI 决策轨迹",
      tradesTab: "成交明细",
      wakeupConsoleTitle: "当前等待决策的历史唤醒包 (PIT 截断)",
      mcpHintLabel: "MCP 工具：get_agent_replay_session → submit_agent_replay_decision",
      sandboxMcpHint: "隔离防作弊 MCP 端点（仅暴露本会话 3 个步进工具）",
      stepActionLabel: "决策动作",
      stepDirectionLabel: "方向",
      stepRationaleLabel: "推理理由",
      stepLatencyLabel: "思考耗时 (ms)",
      stepSubmitBtn: "提交决策并步进",
      abComparisonTitle: "智能体盯盘与静态确定性基线 A/B 对照",
      distributionTitle: "多轮收益区间分布（最差 / P10 / 中位数 / P90 / 最佳）",
      runsTableTitle: "各随机种子运行明细",
      tracesTitle: "逐唤醒点决策轨迹与风控裁决",
      exportMarkdownBtn: "导出 Markdown",
      exportJsonBtn: "导出 JSON",
      fallbackBadge: "降级兜底",
      jumpToChartBtn: "跳主图",
      selectRunLabel: "查看轮次",
      distBaseline: "基线",
      distMin: "最低",
      distMed: "中位",
      distMax: "最高",
      defaultStepRationale: "基于近期价格结构的手动检查点决策",
      manualStepFallback: (actionLabel) => `手动步进（${actionLabel}）`,
      errApiUnavailable: "智能体回放接口不可用",
      errInvalidDate: "开始/结束日期无效（需为 YYYY-MM-DD）",
      errDateOrder: "结束日期必须不早于开始日期",
      residualShort: "残差=",
      defaultPluginOption: "默认 / K线收盘",
      autoPlaceholder: "自动",
      reducePctLabel: "减仓比例 %",
      wakeupMeta: {
        session: "会话",
        cutoff: "截断",
        price: "价格",
        atr14: "ATR14",
        equity: "权益",
        regime: "市场气候",
        clean: "纯净度",
        htf: "大周期",
      },
      sessionMeta: {
        session: "会话",
        instrument: "标的",
        testedAt: "测试时间",
        replayWindow: "回测区间 (UTC)",
      },
      driverModeShort: {
        built_in_stochastic: "内置随机",
        external_mcp: "外部 MCP",
        llm_endpoint: "LLM 接口",
      },
      sessionStatuses: {
        queued: "排队中",
        running: "运行中",
        awaiting_decision: "待决策",
        completed: "已完成",
        cancelled: "已取消",
        failed: "失败",
      },
      entryTypes: {
        MARKET: "市价",
        LIMIT: "限价",
        POST_ONLY: "只做挂单",
        STOP_MARKET: "突破止入市价",
      },
      actionTypes: {
        HOLD: "观望",
        OPEN_PLAN: "开仓计划",
        TIGHTEN_STOP: "收紧止损",
        MOVE_TO_BREAKEVEN: "推保本",
        REDUCE_POSITION: "减仓",
        CLOSE_POSITION: "平仓",
      },
      directions: {
        long: "做多",
        short: "做空",
      },
      outcomes: {
        APPLIED: "已执行",
        HOLD: "观望",
        RISK_DENIED: "风控拒绝",
        NO_ACTIVE_POSITION: "无活跃仓位",
        INVALID_STOP: "无效止损",
        RESIZED: "已缩仓执行",
      },
      regimeLabels: {
        TREND_EXPANSION: "趋势扩张",
        TREND_MODERATE: "温和趋势",
        WIDE_RANGE: "宽幅震荡",
        COMPRESSION: "窄幅收敛",
        WHIPSAW_CHOP: "双向扫盘",
      },
      keyLevelRoles: {
        resistance: "阻力",
        support: "支撑",
        pivot: "枢轴",
      },
      exitReasons: {
        ENTRY: "开仓",
        ADD_ON: "加仓",
        HARD_STOP: "硬止损",
        TAKE_PROFIT: "止盈",
        TRAILING_STOP: "移动止损",
        TIME_STOP: "时间止损",
        INTERVENTION_REDUCE: "干预减仓",
        INTERVENTION_CLOSE: "干预全平",
        LIQUIDATION: "强平",
        END_OF_BACKTEST: "回测结束平仓",
      },
      runOptionLabel: (runNumber, seed, retPct) =>
        `第 #${runNumber} 轮（种子=${seed}，收益=${retPct}%）`,
      waitingStepsLabel: (count) => `当前等待决策，已记录 ${count} 步`,
      winVsBaselineBadge: (wins, total) => `胜过基线：${wins}/${total}`,
      abRowAgent: "智能体回放（中位数）",
      abRowBaseline: "确定性基线",
      abRowAlpha: "超额收益（智能体 − 基线）",
      recentBarsCols: {
        displayTs: "时间",
        open: "开盘",
        high: "最高",
        low: "最低",
        close: "收盘",
        vol: "成交量",
      },
      abCols: {
        cohort: "对照分组",
        netReturnPct: "净收益率 %",
        netPnl: "净盈亏",
        maxDdPct: "最大回撤 %",
        sharpe: "夏普",
        trades: "交易笔数",
        latencyCost: "延迟成本",
      },
      runsCols: {
        run: "轮次",
        seed: "随机种子",
        returnPct: "收益率 %",
        netPnl: "净盈亏",
        maxDdPct: "最大回撤 %",
        sharpe: "夏普",
        trades: "交易笔数",
        wakeups: "唤醒次数",
        meanLatency: "平均延迟",
        residual: "残差",
      },
      tracesCols: {
        index: "#",
        trigger: "触发原因",
        price: "价格",
        action: "动作",
        conf: "置信度",
        latency: "延迟",
        outcome: "执行结果",
        rationale: "理由",
        chart: "图表",
      },
      tradesCols: {
        round: "回合",
        side: "方向",
        qty: "数量",
        entryExit: "入场 → 离场",
        reason: "离场原因",
        feesSlipLat: "手续费 / 滑点 / 延迟",
        netPnlR: "净盈亏 (R)",
        chart: "图表",
      },
      exportMdTitle: (sessionId) => `# 智能体回放决策轨迹：${sessionId}`,
      exportMdInstrument: "标的",
      exportMdDriver: "驱动模式",
      exportMdStatus: "状态",
      exportMdMedianReturn: "中位收益率",
      exportMdMedianMaxDd: "中位最大回撤",
      exportMdTrigger: "触发原因",
      exportMdOutcome: "执行结果",
      exportMdRationale: "理由",
      triggerReasonLabels: {
        barClose: "K线收盘",
        barCloseStride: (stride) => `K线收盘（步长=${stride}）`,
        positionCheckpointStride: (stride) => `持仓检查点（步长=${stride}）`,
        signalPrefix: (directionLabel, detail) => `信号：${directionLabel}${detail}`,
        keyLevelTouch: (detail) => `关键位触达：${detail}`,
        paSignalPrefix: (directionLabel, detail) => `PA 信号：${directionLabel}${detail}`,
        paBarPrefix: (directionLabel, detail) => `PA K线：${directionLabel}（${detail}）`,
        positionRejection: (directionLabel) => `持仓反向拒绝（${directionLabel}）`,
      },
    },
    audit: {
      title: "两阶段复式账本与行为复盘中心",
      journalTab: "交易复盘日志",
      ledgerTab: "资金账本 (复式流水)",
      securityTab: "安全审计与对账",
      conclusionsTab: "分析结论档案",
      filterAll: "全部",
      filterViolation: "仅违规漏损",
      filterCompliant: "仅守规",
      filterDenyOnly: "仅越权拦截",
      filterAllowOnly: "仅放行",
      principalAll: "全部主体",
      ledgerSectionTitle: "两阶段复式账本流水",
      journalSectionTitle: "交易复盘：守规执行与违规越权拆账归因",
      auditSectionTitle: "权限网关安全审计日志",
      conclusionsSectionTitle: "不可变分析结论档案（跨标的 · 无快照 · 可导出）",
      conclusionsCountLabel: (shown, total) => `已加载 ${shown} / 共 ${total} 条`,
      conclusionsSearchPlaceholder: "搜索标的、标题、摘要或依据...",
      conclusionsModeAll: "全部模式",
      conclusionsVerdictAll: "全部判定",
      conclusionsRefreshBtn: "刷新",
      conclusionsExportMdBtn: "导出 Markdown",
      conclusionsExportJsonBtn: "导出 JSON",
      conclusionsLoadMoreBtn: "加载更早结论",
      conclusionsLoading: "加载中...",
      emptyConclusions: "暂无符合筛选条件的分析结论记录。",
      reconcileSectionTitle: "交易所对账报告（异常即锁停）",
      emptyReconcile: "暂无场外对账报告，可点击右上角「执行场外对账」。",
      emptyDenyHint: "当前暂无越权拦截记录。",
      showAllAuditsBtn: "查看全部审计日志",
      zeroSumBadge: "全账本借贷守恒 = 0",
      blockedAttemptsLabel: "越权拦截次数",
      triggerReconcileBtn: "执行场外对账",
      emptyAudit: "暂无安全审计日志。",
      zeroSumSummary: (unbalanced, total) => `${unbalanced} 笔失衡（共 ${total} 笔）`,
      denyTabBadge: (count) => `拦截 ${count}`,
      unbalancedErrBadge: "失衡",
      zeroDiscrepancies: "0 项差异",
      marketWideAccount: "全市场 / 账户",
      directions: {
        long: "做多",
        short: "做空",
      },
      complianceStatuses: {
        COMPLIANT: "守规",
        VIOLATION_WIDENED_STOP: "违规放宽止损",
        VIOLATION_PREMATURE_EXIT: "违规提前离场",
        VIOLATION_OVER_RISK: "违规超额风险",
        VIOLATION_MANUAL_OVERRIDE: "违规人工覆盖",
      },
      ledgerStatuses: {
        pending: "待结算",
        posted: "已过账",
        void: "已作废",
        expired: "已过期",
      },
      ledgerPurposes: {
        INITIAL_DEPOSIT: "初始入金",
        DEPOSIT: "入金",
        WITHDRAWAL: "出金",
        ENTRY_RESERVE: "开仓冻结",
        ADD_ON_RESERVE: "加仓冻结",
        RELEASE_RESERVE: "释放冻结",
        MARGIN_LOCK: "保证金锁定",
        MARGIN_UNLOCK: "保证金释放",
        REALIZED_PNL: "已实现盈亏",
        TRADING_FEE: "交易手续费",
        FEE_REBATE: "手续费返佣",
        FUNDING: "资金费",
        LIQUIDATION_PENALTY: "强平罚金",
        SETTLEMENT: "结算",
        ENTRY: "开仓",
        ADD_ON: "加仓",
        HARD_STOP: "硬止损",
        TAKE_PROFIT: "止盈",
        TRAILING_STOP: "移动止损",
        TIME_STOP: "时间止损",
        INTERVENTION_REDUCE: "干预减仓",
        INTERVENTION_CLOSE: "干预全平",
        LIQUIDATION: "强平",
        POSITION_CLOSE: "平仓结算",
        FUNDING_SETTLEMENT: "资金费率结算",
        PARTIAL_ENTRY_SLICE: "分批入场成交",
      },
      ledgerAccountCodes: {
        EQUITY_CAPITAL: "权益资本",
        ASSET_AVAILABLE: "可用余额",
        ASSET_PENDING_RESERVE: "待结算冻结",
        ASSET_MARGIN_LOCKED: "已锁保证金",
        PNL_REALIZED: "已实现盈亏",
        EXPENSE_TRADING_FEE: "交易手续费",
        REBATE_TRADING_FEE: "手续费返佣",
        INCOME_FUNDING: "资金费收入",
        EXPENSE_FUNDING: "资金费支出",
        EXPENSE_LIQUIDATION_PENALTY: "强平罚金支出",
      },
      reconcileStatuses: {
        MATCHED: "一致",
        REPAIRED: "已修复",
        DISCREPANCY_LATCHED: "差异已锁停",
        FAILED_CLOSED: "故障闭锁",
      },
      reconcileTriggers: {
        startup: "启动",
        periodic: "定时",
        reconnect: "重连",
        manual: "手动",
      },
      discrepancyKinds: {
        UNKNOWN_VENUE_POSITION: "未知场外持仓",
        POSITION_QTY_MISMATCH: "持仓数量不一致",
        POSITION_SIDE_MISMATCH: "持仓方向不一致",
        MISSING_PROTECTIVE_STOP: "缺失保护止损",
        STALE_LOCAL_PENDING_ORDER: "本地挂单过期",
        ORPHAN_VENUE_ORDER: "场外孤儿挂单",
        UNKNOWN_OUTBOX_RESOLVED: "发件箱状态已核实",
        BALANCE_DRIFT: "余额偏差",
        VENUE_UNAVAILABLE: "场所不可用",
      },
      conclusionScopeKinds: {
        single_instrument: "单标的",
        multi_instrument: "跨标的",
        market_wide: "全市场",
        account: "账户级",
        research: "研究扫描",
        replay: "历史回放",
      },
      conclusionVerdicts: {
        bullish: "看多",
        bearish: "看空",
        neutral: "中性",
        stand_aside: "观望停手",
        action_proposed: "已提议动作",
        action_executed: "已执行动作",
        risk_alert: "风控告警",
        review: "复盘结论",
      },
      analysisModes: {
        LIVE: "实盘",
        BACKTEST: "回测",
      },
      linkPrefixWakeup: "唤醒:",
      linkPrefixBriefing: "简报:",
      linkPrefixDraft: "草稿:",
      linkPrefixRound: "回合:",
      linkPrefixReplay: "回放:",
      exportMdTitle: (dateSlug) => `# Talaria 分析结论档案 (${dateSlug})`,
      exportMdIdLabel: "编号",
      exportMdMarketsLabel: "标的",
      journalCols: {
        instrumentSide: "标的 / 方向",
        source: "来源",
        compliance: "合规状态",
        plannedR: "计划 R",
        actualR: "实际 R",
        rLeakage: "R 漏损",
        realizedNet: "已实现净盈亏",
        interventions: "人工干预",
      },
      ledgerCols: {
        seq: "序号",
        purpose: "用途",
        status: "状态",
        amount: "金额",
        postings: "复式科目分录（借贷和 = 0）",
        check: "校验",
        timestamp: "时间",
      },
      securityCols: {
        timestamp: "时间",
        principal: "主体",
        action: "动作",
        decision: "判定",
        reason: "原因",
      },
      reconcileCols: {
        timestamp: "时间",
        subAccount: "子账户",
        venueTrigger: "交易所 / 触发",
        status: "状态",
        modeRec: "建议模式",
        discrepancies: "差异项",
      },
      auditTrajectory: {
        viewTrajectoryBtn: "轨迹与门禁视图",
        viewCardsBtn: "卡片列表",
        blockedStageAll: "全部关卡",
        blockedStagePrefix: "阻塞：",
        pipelineTitle: "6 关决策流水线",
        pipelineModeSingle: "单轮亮灯",
        pipelineModeFunnel: "静态规矩与全周漏斗",
        singleLegacyNotice: "该旧版结论未记录结构化决策轨迹，6 关状态显示为待补充；仍可查阅摘要、依据与快照。",
        singleMissingStage: "未上报该关卡状态",
        funnelSummary: (traced, legacy, total) =>
          `共 ${total} 条结论：已追踪 ${traced} 条，旧版待补充 ${legacy} 条`,
        funnelSurvivalLabel: (survived, traced, pct) => `留存 ${survived}/${traced}（${pct}%）`,
        funnelStagePassLabel: (pct) => `本关通过率 ${pct}%`,
        funnelBlockedFilterBtn: (count) => `筛选拦截 ${count}`,
        funnelBlockedFilterActive: "取消拦截筛选",
        funnelEmptyNotice: "当前无已追踪决策轨迹的结论，漏斗统计将在写入后自动汇聚。",
        conflictsTitle: (count) => `检测到 ${count} 项子账户规矩与基线冲突`,
        conflictsAlignedNotice: "当前子账户风控参数与默认安全基线及历史记录一致",
        conflictSeverityWarn: "偏离预警",
        conflictSeverityDanger: "高风险越界",
        conflictAffectedCount: (count) => `涉及 ${count} 条结论`,
        conflictMessages: {
          MAX_COMPOSITE_LEVERAGE_EXCEEDED: (actual, expected) =>
            `综合杠杆上限当前为 ${actual}x，高于默认安全基线 ${expected}x`,
          DEFAULT_R_UNIT_EXCEEDED: (actual, expected) =>
            `默认单笔风险比例当前为 ${actual}%，高于默认基线 ${expected}%`,
          MAX_SINGLE_R_EXCEEDED: (actual, expected) =>
            `单笔最大风险上限当前为 ${actual}%，高于默认安全基线 ${expected}%`,
          MIN_NET_RR_BELOW_BASELINE: (actual, expected) =>
            `最低净盈亏比门槛当前为 ${actual}，低于默认基线 ${expected}`,
          DAILY_LOSS_LIMIT_EXCEEDED: (actual, expected) =>
            `日内亏损熔断上限当前为 ${actual}%，高于默认基线 ${expected}%`,
          PEAK_DRAWDOWN_HARD_EXCEEDED: (actual, expected) =>
            `峰值回撤硬停止线当前为 ${actual}%，高于默认基线 ${expected}%`,
          LIQ_SAFETY_BUFFER_BELOW_BASELINE: (actual, expected) =>
            `强平安全缓冲当前为 ${actual}%，低于默认基线 ${expected}%`,
          RECORDED_MIN_RR_MISMATCH: (actual, expected, count) =>
            `${count} 条历史结论记录的最低盈亏比门槛为 ${expected}，与当前子账户配置 ${actual} 不一致`,
        },
        ruleContracts: {
          trigger: "仅在有效唤醒事件与收线锚点触发，过滤无锚空转",
          systemHealth: (modeLabel, dailyLoss, peakDd) =>
            `模式：${modeLabel} · 日亏熔断 ≤ ${dailyLoss}% · 硬回撤 ≤ ${peakDd}%`,
          systemHealthNoAccount: (modeLabel, dailyLoss, peakDd) =>
            `模式：${modeLabel} · 默认日亏 ≤ ${dailyLoss}% · 默认硬回撤 ≤ ${peakDd}%`,
          regime: (highVolPct, riskScale) =>
            `高波动阈值 ${highVolPct}% 分位 · 降档系数 ×${riskScale}`,
          structure: (minRr) => `候选计划净盈亏比需 ≥ ${minRr}，否则仅留幽灵框参考`,
          sizing: (maxLev, defaultR, maxSingleR, liqBuffer) =>
            `杠杆 ≤ ${maxLev}x · 默认 ${defaultR}% / 上限 ${maxSingleR}% · 强平缓冲 ≥ ${liqBuffer}%`,
          output: "结论只追加不可变落盘，画线与预警按来源隔离",
        },
        matrixTitle: "迷你 6 灯阵轨迹表",
        matrixCols: {
          timeMarket: "时间 / 标的（周期）",
          conclusion: "结论与标签",
          gates: "6 关灯阵",
          artifacts: "产物概要",
        },
        legacyGateBadge: "待补充",
        legacyGateTooltip: (stageLabel) => `${stageLabel} · 旧版记录待补充`,
        artifactsOverlayCount: (count) => `画线 ${count}`,
        artifactsAlertCount: (count) => `预警 ${count}`,
        artifactsGhostSetup: "幽灵框",
        artifactsNone: "—",
        detailTitle: "选中轮次详情",
        detailEmpty: "请选择一条结论查看详情与零前视反事实标尺。",
        jumpToTradeBtn: "在主图精确定位 ↗",
        consideredSetupTitle: "评估放弃的候选计划",
        opsSummaryTitle: "执行与操作统计",
        counterfactualTitle: "零前视事后标尺（+4h / +24h）",
        counterfactualNote: "严格从锚点之后的下一根完整 K 线开盘价起算，排除盘中未收线前视。",
        counterfactualLoading: "正在读取后续行情...",
        counterfactualDirectionLong: "按多头口径",
        counterfactualDirectionShort: "按空头口径",
        counterfactualHorizonLabel: (hours) => `+${hours} 小时`,
        counterfactualInsufficient: "样本不足",
        counterfactualInsufficientHint: "锚点后缺少完整覆盖该窗口的已收盘行情。",
        counterfactualEntryLabel: "基准开盘",
        counterfactualCloseLabel: "窗口收盘",
        counterfactualReturnLabel: "涨跌",
        counterfactualMfeLabel: "最大浮盈",
        counterfactualMaeLabel: "最大回撤",
        counterfactualBarsLabel: (count) => `完整 K 线 ${count} 根`,
        legendLabel: "灯色：绿通过 · 黄告警 · 红拦截 · 灰跳过 / 待补充",
      },
    },
  },
  decisionTrace: {
    gateStages: {
      TRIGGER: "唤醒触发",
      SYSTEM_HEALTH: "系统健康",
      REGIME: "市场气候",
      STRUCTURE: "结构评估",
      SIZING: "定仓风控",
      OUTPUT: "产出落盘",
    },
    gateStatuses: {
      PASS: "通过",
      WARN: "告警",
      BLOCK: "拦截",
      SKIP: "跳过",
    },
    actionTags: {
      HOLD: "观望",
      ENTER_LONG: "开多",
      ENTER_SHORT: "开空",
      REDUCE: "减仓",
      TIGHTEN_STOP: "收紧止损",
      MOVE_TO_BREAKEVEN: "推保本",
      CLOSE_ALL: "全平",
      ONBOARDED: "已接入",
      SKIPPED: "已跳过",
      ERROR: "异常",
    },
    markGroups: {
      agent_trajectory: "AI 轨迹",
      trade: "开仓与干预",
      gate: "门禁拦截与异常",
      setup: "候选计划与研判",
      noise: "常规观望噪音",
    },
    systemModes: {
      ACTIVE: "运行中",
      ANALYSIS_ONLY: "仅分析模式",
      REDUCING: "只减仓模式",
      LATCHED_STOP: "单向停止已锁死",
    },
  },
  annotationLabels: {
    clusterToggleTitle: (count) => `展开该位置全部 ${count} 条标注`,
    clusterMenuTitle: (count) => `此处共有 ${count} 条标注`,
    closeLabel: "关闭标注列表",
    clampedVolumeHint: "已上移避开成交量区",
    sourceLabels: {
      HUMAN: "人工",
      SCRIPT: "脚本",
      AI: "AI",
    },
  },
  toolbarMenus: {
    layersLabel: "图层",
    layersTitle: "画线来源显示",
    layersDisplayOnlyNote: "仅控制当前图上显示，不删除历史记录。管理 AI 输出请前往「⋯ 更多 → 管理 AI 输出…」。",
    layersMenuAria: "展开图层来源筛选菜单",
    layersHiddenAria: (active, total) => `图层（已显示 ${active}/${total} 个来源）`,
    indicatorsShortLabel: "指标",
    indicatorsTooltipCount: (enabled, total) => `指标与插件（已启用 ${enabled}/${total}）`,
    replayLabel: "回放",
    replayMenuTitle: "推演与证据快照",
    replayMenuAria: "展开回放菜单",
    replayStartLabel: "K 线推演",
    replayStopLabel: "退出推演",
    replayBarBannerBadge: "K 线推演",
    replaySnapshotsLabel: "证据快照列表",
    replaySnapshotsHint: (count) => `${count} 份快照`,
    wakeupSummaryCaretAria: "展开最近唤醒与 Webhook 摘要",
    wakeupSummaryTitle: "最近唤醒与 Webhook",
    wakeupSummaryEmpty: "暂无唤醒记录。",
    wakeupSummaryOpenComposer: "打开唤醒编辑器…",
    wakeupSummaryWebhookLabel: "Webhook 推送",
    wakeupSummaryWebhookOn: "已开启",
    wakeupSummaryWebhookOff: "未开启",
    wakeupSummaryCountHint: (count) => `共 ${count} 条`,
    moreMenuAria: "更多图表工具",
    moreMenuTitle: "更多工具",
    moreObjectTree: "对象树",
    moreDataWindow: "数据窗口",
    moreChartSettings: "图表设置",
    moreTimezone: "切换时区…",
    moreExportPng: "导出 PNG",
    moreExportPngShortcut: "⌘/Ctrl+Alt+S",
    moreManageAiOutputs: "管理 AI 输出…",
    moreManageAiDisabledTooltip: "快照回放只读模式下不可清理 AI 输出",
    manageAiDialogTitle: "管理 AI 输出",
    manageAiScopeText: (instrumentId) =>
      `范围：${instrumentId || "当前品种"} 的所有周期（非仅当前可见周期）的 AI 标记与市场简报。`,
    manageAiSoftDeactivateNote:
      "操作将把这些 AI 标记与简报标记为软停用，不会影响人工或脚本内容，且全部变更可在审计日志中追溯。",
    manageAiLoadingCounts: "正在统计该品种全部周期的 AI 输出数量…",
    manageAiCountsLabel: (overlays, briefings, capped) =>
      `当前有效：${overlays} 条 AI 标记 · ${briefings}${capped ? "+" : ""} 条 AI 简报（全部周期）`,
    manageAiCountsUnavailable: "暂无法获取精确全周期数量；确认后仍将软停用该品种全部周期的 AI 标记与简报。",
    manageAiEmptyNote: "该品种全部周期当前没有有效的 AI 标记或简报。",
    manageAiReplayBlocked: "当前处于只读快照回放模式，无法执行 AI 输出停用操作。",
    manageAiConfirmBtn: "确认软停用全部 AI 输出",
    manageAiConfirmingBtn: "停用中…",
    manageAiCancelBtn: "取消",
    manageAiCloseAria: "关闭管理 AI 输出弹窗",
    freezeSnapshotLabel: "冻结证据快照",
    freezeSnapshotDisabledTooltip: "快照回放只读模式下不可冻结新快照",
    wakeupSummaryOpenCollab: (count) => `全部 ${count} 条 / Webhook → 协同面板`,
    moreDownloads: "历史数据下载",
    moreFullscreen: "图表全屏",
    moreExitFullscreen: "退出全屏",
    moreWatch: "关注当前品种",
    moreUnwatch: "取消关注",
    moreFreezeSnapshot: "冻结证据快照",
  },
  floatingMiniBar: {
    ariaLabel: "浮动快捷操作条",
    wakeupBtn: "唤醒",
    wakeupAria: "唤醒 AI 分析",
    wakeupDisabledTooltip: "快照回放只读模式下不可唤醒 AI",
    alertsAria: (count) =>
      count > 0 ? `预警与审计（${count} 条未读）` : "打开预警与审计",
    exitFullscreenBtn: "退出全屏",
    exitFullscreenAria: "退出图表全屏",
  },
  collabPanel: {
    panelTitle: "协同",
    tabsAria: "协同面板分页",
    tabWakeups: "唤醒记录",
    tabExternalAi: "外部 AI",
    tabWebhook: "Webhook",
    viewConclusionBtn: "看结论",
    inspectSnapshotBtn: "查快照",
    archiveBtn: "归档",
    externalAiHeading: "外部 AI 接入摘要",
    externalAiStatusOnline: "在线",
    externalAiStatusIdle: "空闲",
    externalAiTotalLabel: "活跃连接",
    externalAiMcpLabel: "MCP",
    externalAiWsLabel: "WS",
    externalAiLatestActivity: "最近活动",
    externalAiNoActivity: "暂无外部 AI 活动",
    externalAiOpenModalBtn: "打开外部 AI 接入配置…",
    summaryFooterExternalAi: (total, mcp, ws) => `外部 AI：${total}（MCP ${mcp} · WS ${ws}）`,
    summaryFooterWebhook: (status) => `Webhook ${status}`,
  },
  taskBanners: {
    moreCount: (count) => `另有 ${count} 项`,
    switcherAria: "切换当前显示的任务横幅",
    viewingLabel: "查看中",
    returnToTop: (badge) => `切回最高优先级（${badge}）`,
  },
  trajectoryUi: {
    splitLabel: "AI 轨迹",
    masterToggleOnTitle: "隐藏全部 AI 轨迹图层（不影响画线来源筛选与后台智能体）",
    masterToggleOffTitle: "显示 AI 轨迹图层",
    menuButtonAria: "展开 AI 轨迹分组与子图层菜单",
    menuTitle: "AI 轨迹显示控制",
    groupsSectionTitle: "事件轨分组",
    subLayersSectionTitle: "主图子图层",
    subLayers: {
      ghostSetup: "幽灵计划框",
      runAlerts: "本轮预警虚线",
      floatingInspector: "原地浮卡",
      modeBands: "停机区间底纹",
    },
    independentNote: "独立于「人工 / 脚本 / AI」画线来源筛选，关闭不停止智能体也不删历史。",
    prevKeyEvent: "上一个关键事件",
    nextKeyEvent: "下一个关键事件",
    noKeyEvents: "当前筛选下暂无关键事件",
    clusterPickerTitle: (count) => `该位置包含 ${count} 条运行记录`,
    closeLabel: "关闭",
    inspector: {
      tabJudgment: "思考判断",
      tabOps: "执行操作",
      tabJson: "协议 JSON",
      snapshotReplayBtn: "快照冻结回放",
      snapshotReplayUnavailable: "该记录未关联可回放快照",
      openInAuditBtn: "去复盘页检索 ↗",
      legacyNotice: "该旧版结论未携带结构化决策轨迹，仅展示标题、摘要与快照入口。",
      noOpsNotice: "未记录工具执行统计。",
      noJsonNotice: "无结构化决策轨迹数据。",
      keyFindingsLabel: "关键发现",
      zeroCotNote: "仅展示结构化决策结果与门禁状态，不含原始思考链。",
      opsLabels: {
        readCalls: "只读查询",
        snapshotFrozen: "冻结快照",
        overlaysUpserted: "新增/更新画线",
        overlaysDeactivated: "停用画线",
        alertsUpserted: "新增/更新预警",
        alertsControlled: "启停预警",
        previewSizingCalled: "定仓预演",
        ordersSubmitted: "提交委托",
        toolErrors: "工具错误",
      },
      boolYes: "是",
      boolNo: "否",
    },
    ghostSetup: {
      longLabel: "候选做多",
      shortLabel: "候选做空",
      rrLabel: (rr, minRr) => (minRr ? `盈亏比 ${rr}（门槛 ${minRr}）` : `盈亏比 ${rr}`),
      entryLabel: (price) => `入场 ${price}`,
      targetLabel: (price) => `止盈 ${price}`,
      stopLabel: (price) => `止损 ${price}`,
      rejectedPrefix: "放弃原因：",
      readonlyHint: "只读临时投影 · 不落库",
    },
    gateShield: {
      badgeLabel: "门禁拦截",
      fallbackReason: "硬门禁拦截本轮执行",
    },
    modeBand: {
      reasonPrefix: "原因：",
      actorPrefix: "操作方：",
    },
  },
  watchlist: {
    panelTitle: "观察清单",
    currentSymbolLabel: "当前标的",
    watchCurrentBtn: "关注当前",
    unwatchCurrentBtn: "已关注",
    sourceFilterAll: "全部来源",
    sourceReadOnlyBadge: "只读",
    createListBtn: "+ 新建清单",
    newListPlaceholder: "输入新清单名称...",
    createSubmitBtn: "创建",
    cancelBtn: "取消",
    deactivateListBtn: "停用",
    searchAddPlaceholder: "搜索币种加入关注 (如 BTC, SOL)...",
    openPositionBadge: "持仓中",
    pinToggleTitle: "切换 7×24 后台常驻采集（K线/衍生品）",
    pinnedBadge: "常驻",
    unpinnedBadge: "常驻",
    removeInstrumentTitle: "移出当前清单",
    emptyWatchlist: "暂无关注标的。点击顶栏「关注」或在上方搜索加入。",
    pinnedSectionTitle: (count, max) => `后台常驻采集 (${count}/${max})`,
    pinnedEmpty: "暂无后台常驻采集永续标的。",
    viewOpportunities: "机会榜",
    viewMyWatchlist: "我的观察",
    viewPermanentArchive: "永久归档",
    viewingCacheBadge: "临时缓存（自动淘汰）",
    viewingCacheHint: "加入观察清单仅保留在临时浏览缓存中，不会自动写入永久历史归档冷库。",
    permanentArchiveBadge: "永久归档",
    permanentArchiveHint: "仅在此显式钉选的永续合约会持续拉取 1m 历史并写入永久归档冷库；活跃持仓标的也会自动保活。",
    pinActionBtn: "设为永久归档",
    unpinActionBtn: "取消归档",
    archiveCurrentBtn: "将当前永续加入永久归档",
    archiveOpenPosHint: "该标的当前有活跃持仓，系统正在自动保活 1m 数据。",
    scannerNextRefreshLabel: (seconds) => `下次刷新 ${seconds} 秒`,
    scannerPausedLabel: "扫描已暂停",
    scannerRefreshNowBtn: "立即刷新",
    scannerConfigToggleBtn: "扫描参数",
    scannerUniverseSummary: (poolCount, totalCount) => `候选 ${poolCount} / 覆盖 ${totalCount} 永续`,
    scannerSilentNote: "全市场粗筛仅静默刷新候选池，不会弹窗或唤醒 AI。",
    scannerDisabledEmpty: "全市场机会扫描已暂停。开启后将自动监测币安与欧易永续异动。",
    scannerQuickEnableBtn: "开启全市场扫描",
    scannerEmptyPool: "当前筛选条件下暂无入选永续合约，可点击立即刷新或放宽阈值。",
    attachPoolAlertBtn: "给热池挂预警",
    attachWatchlistAlertBtn: "挂清单预警",
    defaultWatchlistName: "我的关注",
    defaultPoolAlertName: "热池监控预警",
    defaultWatchlistAlertSuffix: "清单预警",
    addToWatchlistBtn: "+ 关注",
    inWatchlistBadge: "已关注",
    reasonLabels: {
      top_volume: "成交额前列",
      price_mover: "涨跌异动",
      extreme_funding: "极端费率",
      volume_spike: "成交放量",
      oi_mover: "持仓异动",
    },
    venueLabels: {
      binance: "币安",
      okx: "欧易",
    },
    cfgEnabled: "启用全市场扫描",
    cfgVenues: "扫描交易所",
    cfgRefreshIntervalMin: "刷新周期 (分钟)",
    cfgTopVolumeCount: "成交额前 N 名",
    cfgAnomalyCount: "异动前 N 名",
    cfgMaxPoolSize: "热池上限",
    cfgMinQuoteVolM: "最小 24h 成交额 (百万 U)",
    cfgMinPriceChangePct: "最小 24h 涨跌幅 (%)",
    cfgMinFundingPct: "最小资金费率 (%)",
    cfgSaveBtn: "保存并刷新",
    cfgSavingBtn: "保存中...",
    cfgSavedHint: "配置已保存",
    cfgVenuesRequiredError: "请至少选择一个交易所。",
    cfgInvalidNumberError: "请输入有效的非负数值。",
  },
  watchlistAlerts: {
    singleSymbolTab: "单币预警",
    watchlistAlertsTab: "清单预警",
    storageBoundaryBadge: "临时缓存（自动淘汰）",
    storageBoundaryHint: "清单与热池预警仅使用临时缓存与按需短窗口预热，绝不将动态标的升格写入永久冷库。",
    namePlaceholder: "预警规则名称（如 15m 放量突破）",
    targetLabel: "监控目标",
    targetDynamicPool: "动态候选热池",
    targetWatchlistPrefix: "清单",
    timeframeLabel: "周期",
    conditionLabel: "触发条件",
    cooldownMinLabel: "单币冷却 (分钟)",
    batchWindowSecLabel: "合并窗口 (秒)",
    rateLimitMaxLabel: "3 分钟上限 (次)",
    createBtn: "创建清单预警",
    emptyRules: "暂无清单预警规则。可绑定观察清单或动态候选热池，多币同时命中会自动合并通知。",
    cooldownChip: (min) => `冷却 ${min} 分钟`,
    batchWindowChip: (sec) => `合并 ${sec} 秒`,
    rateCapChip: (max, min) => `限流 ${max} 次/${min} 分钟`,
    targetPoolBadge: "动态候选热池",
    targetWatchlistBadge: (name) => `清单：${name}`,
    batchTriggersTitle: "清单批量触发与证据回放",
    singleHitBadge: "单币命中",
    multiHitBadge: (count) => `批量命中 ${count} 币`,
    suppressedBadge: (count) => `已抑制 ${count} 次`,
    replaySnapshotBtn: "回放快照",
    emptyBatchTriggers: "暂无清单预警触发记录。",
    noWatchlistsForTargetHint: "当前暂无活跃观察清单，请先新建或改选动态候选热池。",
    prefillBadge: "已从观察面板预填目标",
    clearPrefillBtn: "清除预填",
    requiredError: "请填写规则名称与有效阈值。",
  },
  fundingRateShortLabel: "费率",
  nextFundingShortLabel: "结算",
  fundingOverlayAria: "资金费率与下次结算",
  priceTickLabel: "最小跳动",
  workspaceModesAria: "工作区模式",
  fundingIntervalLabel: (hours) => ` · 每 ${hours} 小时`,
  apiUnavailableError: (name) => (name ? `${name}接口未配置` : "接口未配置"),
  invalidStopPriceError: (raw) => `无效的止损价格：${raw}`,
  snapshotReplayContextCount: (count) => `快照插件上下文 (${count})`,
  snapshotReplayWarningsFallback: (count) => `${count} 条警告`,
  passLabel: "通过",
  failLabel: "未通过",
  booleanLabels: {
    yes: "是",
    no: "否",
  },
  tradeDirections: {
    long: "做多",
    short: "做空",
  },
  marginModes: {
    isolated: "逐仓",
    cross: "全仓",
  },
  sizingModes: {
    r_unit: "按风险单位",
    fixed_qty: "固定数量",
    fixed_notional: "固定名义金额",
    percent_equity: "按权益比例",
  },
  positionRoundStatuses: {
    PENDING_ENTRY: "待入场",
    OPEN: "持仓中",
    PARTIALLY_CLOSED: "部分平仓",
    CLOSED: "已平仓",
    CANCELLED: "已撤单",
    LIQUIDATED: "已强平",
  },
  webhookDeliveryStatuses: {
    DELIVERED: "已投递",
    FAILED: "投递失败",
    QUEUED: "排队中",
    PENDING: "待投递",
  },
  externalAiModes: {
    live: "实盘",
    demo: "演示",
  },
  externalAgentFallbackLabel: "外部智能体",
  bridgeUnavailableError: "桌面端桥接不可用",
  waterfallStepLabels: ["毛盈亏", "延迟", "滑点", "手续费", "资金费", "强平", "净盈亏"],
  executionDock: {
    accountTooltip: (equity, avail, locked, lev) =>
      `总权益=${equity} 可用=${avail} 锁定=${locked} 杠杆=${lev}x`,
    pnlFeeTooltip: (unrealized, fees) => `未实现=${unrealized} 手续费=${fees}`,
    feeLabel: "手续费",
    positionsCols: {
      instrument: "标的",
      sideMargin: "方向 / 保证金",
      qtyPeak: "数量（峰值）",
      entry: "开仓均价",
      hardSl: "硬止损",
      pnlFees: "盈亏 / 手续费",
      compliance: "合规状态",
      actions: "快捷干预",
    },
    ordersCols: {
      instrument: "标的",
      custody: "托管方式",
      type: "订单类型",
      triggerPrice: "触发 / 价格",
      qtyRatio: "数量 / 比例",
      round: "所属回合",
    },
    draftsCols: {
      title: "标题",
      instrument: "标的",
      plan: "交易计划",
      sizing: "定仓参数",
      action: "操作",
    },
    historyCols: {
      instrument: "标的",
      sideStatus: "方向 / 状态",
      entry: "开仓均价",
      finalSl: "最终止损",
      realizedPnl: "已实现盈亏",
      feesFunding: "手续费 / 资金费",
      compliance: "合规状态",
      closed: "结束时间",
    },
    custodyAlgoPlusCore: "交易所条件单 + 核心双保险",
    custodyCoreDual: "核心双保险",
    custodyCoreTarget: (index) => `核心目标 #${index}`,
    orderTypeHardStop: "硬止损（市价止损）",
    orderTypeTakeProfit: "止盈目标",
    reduceOnlySuffix: "（只减仓）",
  },
  executionRoundUi: {
    qtyLabel: "数量",
    peakLabel: "峰值",
    entryLabel: "均价",
    slLabel: "止损",
    realizedLabel: "已实现",
    unrealizedLabel: "未实现",
    feesLabel: "手续费",
    fundingLabel: "资金费",
    postingsCount: (count) => `${count} 条分录`,
    plannedLabel: "计划",
    actualLabel: "实际",
    leakageLabel: "偏差",
    netLabel: "净盈亏",
    ticketDraftTitle: (dirLabel, instrumentId, rUnit) =>
      `${dirLabel} ${instrumentId}（${rUnit}% R）`,
    ticketDraftRationale: "由执行定仓票创建",
  },
  tradePlanPreview: {
    marketPrice: "市价",
    slLabel: "止损",
    tpLabel: "止盈",
    noTp: "无止盈",
    sizingLabel: "定仓",
  },
  strategyLabUi: {
    errApiUnavailable: "回测接口不可用",
    errInvalidDate: "开始或结束日期无效（应为 YYYY-MM-DD）",
    errDateOrder: "结束日期不能早于开始日期",
    equityPnlLabel: "总权益 / 净盈亏",
    winRateMaxDdLabel: "胜率 / 最大回撤",
    winLossShort: (wins, losses) => `${wins}胜/${losses}负`,
    ddShortLabel: "回撤",
    expRPfLabel: "期望 R / 盈亏比",
    pfShortLabel: "盈亏比",
    residualShortLabel: "残差",
    defaultPluginOption: "默认 / 条件计划",
    waterfallBreakdown: {
      gross: "毛盈亏",
      latency: "延迟",
      slippage: "滑点",
      fees: "手续费",
      funding: "资金费",
      liq: "强平",
      net: "净盈亏",
      residual: "残差",
    },
    tradesCols: {
      round: "回合",
      side: "方向",
      qty: "数量",
      entryExit: "入场 → 离场",
      reason: "离场原因",
      mfeMae: "MFE / MAE",
      feesSlip: "手续费 / 滑点",
      netPnlR: "净盈亏 (R)",
      chart: "图表",
    },
    splitsCols: {
      split: "切分",
      window: "时间窗口",
      returnPct: "收益率 %",
      sharpe: "夏普",
      rounds: "回合数",
    },
    splitNames: {
      train: "训练集",
      validation: "验证集",
      oos: "样本外",
      holdout: "留出集",
    },
    sensitivityCols: {
      neighbor: "邻域",
      perturbPct: "扰动 %",
      netReturnPct: "净收益率 %",
      sharpe: "夏普",
    },
    flatnessBadge: (score) => `平坦度：${score}`,
  },
  researchBacktestMetrics: {
    cagr: "年化收益",
    maxDd: "最大回撤",
    sharpe: "夏普",
    sortino: "索提诺",
    calmar: "卡玛",
    pf: "盈亏比",
    expR: "期望 R",
    win: "胜率",
    flatness: "平坦度",
    lookAhead: "防前视",
  },
};

const EN_MESSAGES: WorkbenchMessages = {
  documentTitle: "Talaria Workbench",
  connectingDaemon: "Connecting to Talaria daemon...",
  unableToConnectTitle: "Unable to connect to Talaria Gateway",

  brandSub: "Deterministic Workbench",
  instrumentLabel: "Instrument",
  instrumentAria: "Instrument switcher",
  venuePickerAria: "Select exchange and instrument",
  pickerDialogTitle: "Select Exchange & Instrument",
  pickerExchangeHeading: "Exchanges & Venues",
  pickerMarketsHeading: "Exchange Instruments",
  venueActiveBadge: "Active",
  venueReservedBadge: "Reserved",
  searchMarketsPlaceholder: "Search asset or symbol (e.g. SOL, BNB, DOGE)...",
  syncMarketsBtn: "Sync Exchange",
  syncingMarketsBtn: "Syncing...",
  filterAllMarkets: (count) => `All Markets (${count})`,
  filterCatalogOnly: (count) => `In Catalog (${count})`,
  contractFilterAll: (count) => `All (${count})`,
  contractFilterPerpetual: (count) => `Perpetual (${count})`,
  contractFilterSpot: (count) => `Spot (${count})`,
  contractTypes: {
    perpetual: "Perp",
    spot: "Spot",
    futures: "Futures",
    equity: "Equity",
  },
  inCatalogBadge: "Catalog",
  currentInstrumentBadge: "Current",
  selectInstrumentBtn: "Select",
  reservedVenueNotice: (venueName) =>
    `"${venueName}" connector slot is reserved in Data Foundation; Binance and OKX are active.`,
  switchToOkxBtn: "Switch to OKX",
  switchToBinanceBtn: "Switch to Binance",
  emptyMarketsMatch: "No matching instruments found.",
  tickAndStepMeta: (tick, step) => `Tick ${tick} · Lot ${step}`,
  openDownloadsBtn: "Downloads",
  quickDownloadBtn: "Download",
  downloadsDialogTitle: "Background Historical Data Downloads",
  downloadVenueLabel: "Exchange",
  downloadInstrumentLabel: "Instrument",
  downloadInstrumentTruncatedHint: (shown, total) =>
    `Showing ${shown} of ${total} matches — type more to narrow results`,
  downloadRangeLabel: "History Range",
  downloadRangePresets: {
    "7d": "Last 7D",
    "30d": "Last 30D",
    "90d": "Last 90D",
    "1y": "Last 1Y",
    all: "Full History",
    incremental: "Incremental",
  },
  downloadTimeframesLabel: "Timeframes",
  downloadTimeframesCommonBtn: "Common",
  downloadTimeframesAllBtn: "All",
  downloadIncludeDerivativesLabel: "Include derivatives (funding, mark/index, OI, L/S ratios)",
  downloadDerivGranularitiesLabel: "Derivative Periods",
  downloadDerivMatchBarsBtn: "Match K-lines",
  downloadDerivAllBtn: "All",
  downloadDerivGranularitiesHint:
    "Derivatives download at exchange-native periods; viewing un-downloaded timeframes aligns or aggregates from available granularities.",
  okxOiLsCoverageHint:
    "Note: OKX klines, mark/index/premium & funding history support multi-year bulk archives; OI, top L/S & taker volume support 5m..1D capped at 1,440 points per period (global L/S supports 5m/1H/1D).",
  venueCapabilityHeading: "Venue Data Capability",
  venueCapabilityBarsLabel: "Klines",
  venueCapabilityDerivativesLabel: "Downloadable Derivatives & Granularities",
  venueCapabilityDerivativesSkippedNote: "(Derivatives unchecked — this job will download klines only)",
  venueCapabilityTakerBuyYes: "Klines include taker buy vol",
  venueCapabilityTakerBuyNo: "Klines exclude taker buy vol",
  venueCapabilitySpotOnlyNote:
    "Spot instruments support historical klines only; perpetual derivatives do not apply.",
  venueCapabilityTiers: {
    FULL_HISTORY: "Full History",
    BOUNDED_LOOKBACK: "Bounded",
    UNAVAILABLE: "Unavailable",
  },
  venueCapabilityGranularityLabel: (granularity, fundingIntervalHours) =>
    granularity === "settlement"
      ? fundingIntervalHours !== undefined
        ? `Per-settlement (${fundingIntervalHours}h)`
        : "Per-settlement"
      : granularity,
  venueCapabilitySince: (dateStr) => `Since ${dateStr}`,
  venueCapabilityLookbackDays: (days) => `${days}d`,
  venueCapabilityMaxPoints: (pts) => `≤ ${pts.toLocaleString()} pts`,
  derivativeKindLabels: {
    funding_rate: "Funding Rate",
    mark_price: "Mark Price",
    index_price: "Index Price",
    premium_index: "Premium Index",
    open_interest: "Open Interest (Coin)",
    open_interest_value: "Open Interest (USD)",
    taker_buy_volume: "Taker Buy Vol",
    taker_sell_volume: "Taker Sell Vol",
    top_long_short_position_ratio: "Top L/S Pos Ratio",
    top_long_short_account_ratio: "Top L/S Acct Ratio",
    global_long_short_ratio: "Global L/S Ratio",
  },
  startDownloadBtn: "Start Background Download",
  startingDownloadBtn: "Starting...",
  newDownloadHeading: "New Download Job",
  downloadsHeaderArchiveSummary: (datasetCount, totalSizeLabel) =>
    `${datasetCount} archived · ${totalSizeLabel}`,
  localDatasetsHeading: "Archived Datasets",
  emptyLocalDatasets: "No local archived datasets yet. Start a download on the left.",
  syncAllDatasetsBtn: "Sync All to Latest",
  syncingDatasetsBtn: "Syncing...",
  syncDatasetBtn: "Sync Latest",
  datasetGapBadge: "Gap",
  datasetGapBadgeTooltip:
    "Interior missing bar gap(s) detected within the stored range. Click Sync Latest to heal.",
  datasetCompleteBadge: "Complete",
  datasetCompleteBadgeTooltip: "No interior gaps and up to date with the latest closed bars.",
  datasetPendingSyncBadge: "Behind Latest",
  datasetPendingSyncTooltip: (laggingTimeframes, totalTimeframes) =>
    laggingTimeframes > 0
      ? `${laggingTimeframes}/${totalTimeframes} timeframe(s) lag behind the latest closed bar. Click Sync Latest to catch up.`
      : "Archived derivatives lag behind the latest range or are missing. Click Sync Latest to catch up.",
  datasetTfPendingSyncTag: "Behind",
  datasetTfBehindCount: (missingBars) => `${missingBars.toLocaleString()} behind`,
  expandDetailsBtn: "Expand",
  collapseDetailsBtn: "Collapse",
  datasetDetailTabAll: "All",
  datasetDetailTabBars: (count) => `Klines (${count})`,
  datasetDetailTabDerivs: (covered, total) => `Derivatives (${covered}/${total})`,
  datasetTimeframesSubheading: "Kline Timeframes",
  datasetDerivsSubheading: "Derivative Coverage",
  datasetDerivAllGransSummary: (first, last, count) => `${first}–${last} (${count} periods)`,
  viewingCacheHeading: "Viewing Cache",
  viewingCachePolicyBadge: "Max 7d · 1,000 bars / instrument",
  viewingCacheEmpty: "Viewing cache is empty (holds temporary browsing for non-archived instruments).",
  viewingCacheSummary: (instruments, bars, totalRows, sizeLabel) =>
    `${instruments} unarchived instrument(s) · ${bars.toLocaleString()} bars · ${totalRows.toLocaleString()} total rows · ${sizeLabel}`,
  clearViewingCacheBtn: "Clear Viewing Cache",
  clearingViewingCacheBtn: "Clearing...",
  confirmClearViewingCachePrompt:
    "Clear all temporary viewing cache? Frozen Evidence Snapshots and Archived Datasets are untouched.",
  confirmClearViewingCacheBtn: "Confirm Clear",
  cancelBtn: "Cancel",
  viewingCacheClearedBanner: (rows, instruments) =>
    `Cleared viewing cache (${rows.toLocaleString()} row(s) across ${instruments} instrument(s)).`,
  deleteDatasetBtn: "Delete Archive",
  deletingDatasetBtn: "Deleting...",
  deleteDatasetConfirmPrompt: (instrumentId) =>
    `Delete cold Parquet and hot rows for archived dataset "${instrumentId}"? Frozen Evidence Snapshots remain intact.`,
  confirmDeleteDatasetBtn: "Confirm Delete",
  datasetDeletedBanner: (instrumentId, freedSizeLabel) =>
    `Deleted archived dataset "${instrumentId}" (freed ${freedSizeLabel}).`,
  syncFeedbackBanner: (enqueuedCount, upToDateIds) => {
    if (enqueuedCount > 0 && upToDateIds.length > 0) {
      return `Enqueued ${enqueuedCount} incremental sync job(s); ${upToDateIds.length} dataset(s) already up-to-date (${upToDateIds.join(", ")}).`;
    }
    if (enqueuedCount > 0) {
      return `Enqueued ${enqueuedCount} incremental sync job(s) in the queue below.`;
    }
    if (upToDateIds.length > 0) {
      return `Up-to-date: ${upToDateIds.join(", ")} need no sync.`;
    }
    return "No local datasets to sync.";
  },
  datasetMetaSummary: (
    barsCount,
    sizeLabel,
    derivCoveredCount,
    derivTotalCount,
    legacyHasDerivatives,
  ) => {
    const base = `${barsCount.toLocaleString()} bars · Disk ${sizeLabel}`;
    if (derivTotalCount !== undefined && derivTotalCount > 0) {
      return `${base} · Derivatives ${derivCoveredCount ?? 0}/${derivTotalCount} kinds`;
    }
    if (legacyHasDerivatives) {
      return `${base} · Derivatives recorded`;
    }
    return base;
  },
  datasetCoverageMissingBadge: "Missing",
  datasetCoverageUnavailableBadge: "Unavailable",
  datasetCoverageSpotNote: "Spot · Klines only",
  datasetCoverageLegacyRange: (startYmd, endYmd) => `Derivatives: ${startYmd} → ${endYmd}`,
  datasetBarsChipCount: (count) => `${count.toLocaleString()} bars`,
  datasetDerivRowCount: (count) => `${count.toLocaleString()} pts`,
  chartGapSyncingBadge: "Syncing gap...",
  chartGapDetectedBadge: "Gap detected · Sync",
  chartGapTooltip: (gapCount) => `Detected ${gapCount} bar gap(s). Click to run incremental sync.`,
  chartViewingGapDetectedBadge: "Gap detected · Retry",
  chartViewingGapTooltip: (gapCount) =>
    `Detected ${gapCount} bar gap(s) in current chart. Click to retry fetch.`,
  chartStaleBarsBadge: (missingClosedCount) =>
    missingClosedCount <= 99 ? `${missingClosedCount} bar(s) behind · Refresh` : "Stale bars · Refresh",
  chartStaleBarsTooltip: (latestLabel, missingClosedCount) =>
    `Latest bar is at ${latestLabel} (at least ${missingClosedCount} closed bar(s) behind). Click to refresh.`,
  downloadJobsHeading: "Download Queue",
  downloadActiveJobsBadge: (activeCount) => `${activeCount} active`,
  emptyDownloadJobs: "No background download jobs yet. Select an instrument above to start.",
  downloadStateLabels: {
    QUEUED: "Queued",
    RUNNING: "Running",
    PAUSED: "Paused",
    COMPLETED: "Completed",
    FAILED: "Failed",
    CANCELLED: "Cancelled",
  },
  downloadSourceLabels: {
    HUMAN: "Human",
    SCRIPT: "System",
    AI: "AI-initiated",
  },
  pauseJobBtn: "Pause",
  resumeJobBtn: "Resume",
  cancelJobBtn: "Cancel",
  downloadStatsSummary: (bars, derivs, sizeLabel) =>
    `Bars: ${bars.toLocaleString()} · Derivatives: ${derivs.toLocaleString()} · Disk: ${sizeLabel}`,
  downloadCoveragePrefix: "Coverage: ",
  feedStatus: {
    LIVE: "Live",
    DEMO: "Demo",
    RECONNECTING: "Reconnecting",
    BACKFILLING: "Backfilling",
    STALE: "Stale",
    OFFLINE: "Offline",
  },
  feedStatusTooltip: (mode, detail) => {
    const base =
      mode === "LIVE"
        ? "Live kline stream active"
        : mode === "STALE"
          ? "Live kline stream is silent; chart bars may be stale"
          : mode === "RECONNECTING"
            ? "Reconnecting live kline stream"
            : mode === "BACKFILLING"
              ? "Backfilling missing bars"
              : mode === "DEMO"
                ? "Offline demo fixture stream"
                : "Realtime connection offline";
    return detail && detail.trim().length > 0 ? `${base}: ${detail}` : base;
  },
  derivMark: "Mark",
  derivIndex: "Index",
  derivBasis: "Basis",
  derivFunding: "Funding",
  derivOi: "OI",
  derivTopLs: "Top L/S",
  pinCollectorBtn: (pinned, count, max) =>
    pinned ? `Pinned (${count}/${max})` : `Pin Collector (${count}/${max})`,
  pinCollectorTitle:
    "Toggle persistent background collection (1m bars & derivatives)",
  pinnedListToggleTitle: "Inspect or unpin active background collectors",
  pinnedListHeading: "Pinned Collectors",
  unpinInstrumentAria: (id) => `Unpin ${id}`,
  coveragePerpBadge: (count) => `Coverage (${count})`,
  coveragePerpBadgeTooltip: "Inspect loaded K-line and derivatives coverage notes",
  coverageBarsTitle: "Loaded K-Lines",
  coverageBarsRangeText: (earliestLabel, latestLabel, count) =>
    `${earliestLabel} ~ ${latestLabel} (${count.toLocaleString()} bars)`,
  coverageBarsEmpty: "No bars loaded",
  coverageDerivativesTitle: "Derivatives Coverage",
  coverageDerivativesArchivedText: (earliestLabel, latestLabel, coveredCount, totalCount) =>
    `Archived ${earliestLabel} ~ ${latestLabel} (${coveredCount}/${totalCount} kinds)`,
  coverageDerivativesArchivedLegacyText: (earliestLabel, latestLabel) =>
    `Archived ${earliestLabel} ~ ${latestLabel}`,
  coverageDerivativesViewingCacheText: (windowSummary) => `Viewing Cache (${windowSummary})`,
  coverageDerivativesVenueWindow: (venueLabel, detail) => `${venueLabel} REST ${detail}`,
  coverageDerivativesGenericWindow: "rolling 7d / recent REST window",
  coverageDerivativesGapNote:
    "Note: Earlier scrolled candles only carry OHLCV price data until you download historical derivatives.",
  coverageDownloadHistoryBtn: "Download / Manage History",
  coverageSpotBadge: (count) => `Kline Range (${count})`,
  coverageSpotBadgeTooltip: "Inspect loaded K-line coverage bounds and archive status",
  storageTierArchivedBadge: "Archived",
  storageTierArchivedTooltip:
    "Archived Dataset: persisted in Cold Parquet + HotStore with gap detection and incremental sync (click to manage)",
  storageTierViewingCacheBadge: "Viewing Cache",
  storageTierViewingCacheTooltip:
    "Viewing Cache: rolling 7d / 1,000-bar cache plus session scrollback (click to archive/download)",
  timeframeAria: "Quick timeframe switcher",
  timeframeSelectAria: "All timeframes",
  chartTimeframesAria: "Chart timeframe selector",
  timeframeTooltip: (tf) => TIMEFRAME_TOOLTIPS_EN[tf],
  wsLive: "WS LIVE",
  wsConnecting: "WS CONNECTING",
  wsHttp: "HTTP",
  localConnLive: "Local Gateway",
  localConnConnecting: "Local Connecting",
  localConnOffline: "Local Offline",
  localConnTooltip: (status) =>
    status === "connected"
      ? "Local Gateway connected: Workbench is connected to the local Permission Gateway daemon (independent of upstream exchange feeds)"
      : status === "connecting"
        ? "Local Connecting: connecting to the local Permission Gateway daemon"
        : "Local Offline: disconnected from the local Permission Gateway daemon",
  upstreamLabels: {
    LIVE: "Upstream: LIVE",
    DEMO: "Upstream: DEMO",
    BACKFILLING: "Upstream: BACKFILL",
    RECONNECTING: "Upstream Reconnecting",
    STALE: "Upstream Stale",
    OFFLINE: "Upstream Offline",
    IDLE: "Upstream Idle",
  },
  upstreamTooltip: (summary) => {
    const title =
      summary.state === "LIVE"
        ? "Upstream exchange feeds are healthy"
        : summary.state === "DEMO"
          ? "Running on offline demo fixture stream"
          : summary.state === "BACKFILLING"
            ? "Backfilling historical or missing bars from exchange"
            : summary.state === "RECONNECTING"
              ? `Upstream exchange stream interrupted; reconnecting (max ${summary.maxReconnectAttempt} attempts)`
              : summary.state === "STALE"
                ? "Upstream exchange stream is silent; bars may be stale"
                : summary.state === "OFFLINE"
                  ? "Upstream exchange stream is offline"
                  : "No active upstream exchange stream";
    if (summary.detailLines.length === 0) {
      return summary.reason ? `${title}: ${summary.reason}` : title;
    }
    return `${title}\n${summary.detailLines.join("\n")}`;
  },
  gapHudBadge: (gapCount, missingBars) =>
    `⚠ ${gapCount} ${gapCount === 1 ? "gap" : "gaps"} · ${missingBars} bars missing`,
  gapHudTooltip: (lines) =>
    `Chart timeline has missing candle intervals (left blank on the time axis)\n${lines.join("\n")}`,
  tailLagBadge: (durationLabel, latestLabel) =>
    `⏱ Lagging ${durationLabel} · Last ${latestLabel}`,
  tailLagTooltip: (latestLabel, expectedLabel, missingClosedBars) =>
    `Latest candle is ${latestLabel} (expected update after ${expectedLabel}${
      missingClosedBars > 0 ? `, ${missingClosedBars} closed periods behind` : ""
    }). Check Upstream status in the bottom-left statusbar.`,
  statusbarRefreshBtn: "Refresh",
  statusbarRefreshing: "Refreshing...",
  statusbarRefreshTooltip:
    "Backfill missing & latest candles from exchange, reconnect stalled upstream stream, and reload chart",
  systemMode: {
    ANALYSIS_ONLY: "Analysis Only",
    ACTIVE: "Active",
    REDUCING: "Reducing Only",
    LATCHED_STOP: "Latched Stop",
  },
  keepDaemon: "Keep Running When Window Closed",
  newChartBtn: "New Chart",
  newChartTitle: "Open symbol picker to add a chart panel",
  resetLayoutBtn: "Reset Layout",
  resetLayoutTitle: "Reset workspace to default layout",
  chartWorkspaceAria: "Dockable chart workspace",
  paneMaximizeAria: "Maximize panel",
  paneRestoreAria: "Restore panel",
  linkMenuLabel: "Sync",
  linkMenuAria: "Multi-chart sync switches",
  linkMenuTitle: "Configure multi-chart sync: symbol, timeframe, crosshair, viewport, drawings",
  linkageItems: {
    symbol: {
      label: "Symbol",
      title: "Sync symbol across all charts while keeping each pane's timeframe",
    },
    timeframe: {
      label: "Timeframe",
      title: "Sync timeframe across all charts when any pane switches interval",
    },
    crosshair: {
      label: "Crosshair",
      title: "Mirror cursor crosshair onto other charts (price + time for same symbol)",
    },
    viewport: {
      label: "Time axis",
      title: "Sync pan and zoom across charts (right-edge aligned across timeframes)",
    },
    drawings: {
      label: "Drawings",
      title: "Preview in-progress drawings and sync annotations across same-symbol charts",
    },
  },
  paneFocusedBadge: "Active",
  paneSwitchSymbolAria: "Switch pane symbol",
  paneCloseAria: "Close pane",
  lightMode: "Light Mode",
  darkMode: "Dark Mode",
  localeButtonText: "EN → 中文",
  localeButtonAria: "切换中英文 / Switch language",
  triggerLatchingStop: "Trigger Latching Stop",
  manualStopReason: "Manual workbench stop",
  emergencyStopBtn: "Emergency Stop",
  emergencyStopPendingBtn: "Stopping…",
  emergencyStopUnconfirmedBtn: "Stop unconfirmed · Retry",
  emergencyStopLockedBtn: "Locked",
  emergencyStopTooltip:
    "Trigger system latching stop (locks the execution seam globally, not just closing this account)",
  emergencyStopUnconfirmedTooltip: "Gateway did not confirm latching stop; click to retry",
  emergencyStopLockedTooltip: "System is locked; use the banner below to unlock",
  stopModePending: "Stop Requested",
  stopModeUnconfirmed: "Stop Unconfirmed",
  stopModeLocked: "Locked",
  latchedStopTitle: "System Locked (Latched Stop)",
  latchedStopBody:
    " — System execution seam is locked (not just this account flattened). Manual confirmation is required to unlock to Analysis Only mode.",
  unlockSystem: "Unlock to Analysis Only…",
  unlockConfirmTitle: "Confirm Unlock to Analysis Only",
  unlockConfirmBody:
    "Unlocking puts the system into Analysis Only mode so you can inspect charts, wake AI, and draft proposals. It will not automatically resume trading. Switch trading mode manually in the Execution & Account panel if needed.",
  unlockConfirmAuditNote: "This action will be recorded in the immutable audit log.",
  unlockConfirmBtn: "Confirm Unlock to Analysis Only",
  unlockConfirmPendingBtn: "Unlocking…",
  stopUnconfirmedError: (actualMode) =>
    actualMode
      ? `Gateway did not confirm latched stop (returned mode: ${actualMode}). Please retry.`
      : "Gateway did not confirm latched stop. Check connection and retry.",
  unlockStillLockedError: "Gateway still reports locked mode; unlock did not complete.",
  auditRefreshFailedPrefix: "Action succeeded, but refreshing audit records failed: ",
  gatewayModeApiUnavailable: "Trading mode API is unavailable on this gateway.",
  modeSwitchMismatchError: (expected, actual) =>
    `Requested ${expected}, but gateway returned ${actual}.`,
  gatewayErrorPrefix: "Gateway error: ",
  dismissErrorAria: "Dismiss gateway error",
  retry: "Retry",

  panelChart: "Chart Pane",
  panelChartExtra: (seq) => `Chart Pane ${seq}`,
  panelPluginsOverlays: "Plugins & Overlays",
  panelAlertsAudit: "Alerts & Audit",
  panelDraftInbox: "Proposal Draft Inbox",
  mobileTabsAria: "Workbench panels",
  mobileChart: "Chart",
  mobilePlugins: "Plugins",
  mobileDrafts: (count) => `Drafts (${count})`,
  mobileAlerts: "Alerts",

  loadingBars: "Loading market bars...",
  noBars: "No bars loaded",
  loadMoreHistoryBtn: "« Earlier",
  loadingMoreHistoryBtn: "Loading...",
  historyEarliestBtn: "Earliest",
  loadMoreHistoryTitle: "Load older historical bars (or pan chart left)",
  historyEarliestTitle: "Reached earliest available bars",
  switchingTimeframeBadge: "Switching...",
  priceScaleLogBtn: "Log",
  priceScaleLogAria: "Price scale: Logarithmic (click to switch to linear)",
  priceScaleLinearAria: "Price scale: Linear (click to switch to logarithmic)",
  priceScaleSwitchToLogTooltip: "Linear price scale · Click to switch to logarithmic (Log)",
  priceScaleSwitchToLinearTooltip: "Logarithmic price scale (Log) · Click to switch to linear",
  chartVolumeBtn: "Vol",
  chartVolumeOnAria: "Bottom volume bars: Visible (click to hide)",
  chartVolumeOffAria: "Bottom volume bars: Hidden (click to show)",
  chartVolumeHideTooltip: "Bottom volume bars visible · Click to hide",
  chartVolumeShowTooltip: "Bottom volume bars hidden · Click to show",
  marketDataPopoverTitle: "Market Data Subpanes",
  marketDataClearBtn: "Clear",
  marketDataPerpOnlyTooltip: "Available for perpetual instruments only",
  marketDataOptions: {
    oi: "OI",
    rates: "Funding / Basis",
    ratio: "Top L/S",
    "cvd-usd": "Spot/Perp CVD",
  },
  marketDataOptionTooltips: {
    oi: "Show historical Open Interest (USDT) subpane",
    rates: "Show Funding Rate & Basis (bps) subpane",
    ratio: "Show Top Trader Long/Short Ratio subpane",
    "cvd-usd": "Show unified USD Spot vs Perp Cumulative Volume Delta subpane",
  },
  ohlc: {
    open: "O",
    high: "H",
    low: "L",
    close: "C",
  },
  chartEnginePrefix: "Chart engine: ",
  chartMetaSummary: (inst, tf, barCount, overlayCount) =>
    `${inst} · ${tf} · ${barCount} bars · ${overlayCount} overlays`,

  pluginsTitle: "Deterministic Plugins",
  pluginsLoadedCount: (count) => `${count} loaded`,
  pluginOn: "On",
  pluginOff: "Off",
  pluginToggleAria: (id) => `Toggle ${id}`,
  pluginGroupIndicators: "Technical Indicators",
  pluginGroupStructures: "Market Structures",
  pluginGroupSignals: "Signals & Event Monitors",
  pluginKindSignalMonitor: "Monitor",
  pluginMarketDataSeparationNote:
    "Raw market data (Volume / OI / Funding & Basis / L/S Ratio) can be toggled directly from the Market Data bar below the chart.",
  applyBtn: "Apply",
  mustBeInteger: (label) => `${label} must be an integer`,
  overlaysTitle: "Single-Layer Chart Overlays",
  overlaysShownCount: (shown, total) => `${shown}/${total} shown`,
  sourceFilterLabel: "Source",
  kindFilterLabel: "Kind",
  outputSources: {
    HUMAN: "Human",
    SCRIPT: "Script",
    AI: "AI",
  },
  kindGroups: {
    KEY_LEVEL: "Key Level",
    MARKET_STRUCTURE: "Market Structure",
    TRENDLINE: "Trendline",
    CHANNEL: "Channel",
    ANNOTATION: "Annotation",
    DRAWING: "Drawing",
  },
  overlayKinds: {
    key_level: "Key Level",
    zone: "Zone",
    confluence_band: "Confluence Band",
    trendline: "Trendline",
    channel: "Channel",
    annotation: "Annotation",
    drawing: "Drawing",
  },
  keyLevelTitlePlaceholder: "Human key level title",
  keyLevelTitleAria: "Key level title",
  keyLevelPricePlaceholder: "Price (e.g. 50150.0)",
  keyLevelPriceAria: "Key level price",
  addHumanLevelBtn: "Add Human Level",
  keyLevelTitleRequired: "Key level title is required.",
  emptyOverlays: "No overlays match the current filters.",
  lineageSummary: (prevSourceLabel, curSourceLabel, parentId) =>
    `Lineage: ${prevSourceLabel} → ${curSourceLabel} (${parentId})`,
  lineageRootTitle: (rootId) => `Root: ${rootId}`,
  humanSuffix: "(Human)",
  editTitleAria: (overlayId) => `Edit title for ${overlayId}`,
  editPriceAria: (overlayId) => `Edit price for ${overlayId}`,
  editAsHumanBtn: "Edit as Human",
  briefingsTitle: "Market Briefings",
  briefingsCount: (count) => `${count} briefings`,
  briefingsShowArchivedBtn: "Show Archived",
  briefingsHideArchivedBtn: "Active Only",
  briefingArchivedBadge: "Archived",
  briefingRationaleLabel: "Rationale",
  briefingCreatedAtLabel: "Created",
  briefingAuthorLabel: "Author",
  briefingEvidenceLabel: "Evidence",
  emptyBriefings:
    "No market briefings match the current filters. Briefings published by AI or analysts bound to an Evidence Snapshot will appear here.",
  clearAiOutputsBtn: "Clear AI",
  clearingAiOutputsBtn: "Clearing...",
  deactivateBtn: "Deactivate",
  scriptProtectedBadge: "Script Read-Only",
  sourceToggleAria: (label, active) => `${label} layer ${active ? "visible (click to hide)" : "hidden (click to show)"}`,

  draftInboxTitle: "Proposal Draft Inbox",
  pendingDraftsCount: (count) => `${count} pending`,
  emptyDrafts:
    "No pending proposal drafts. External agent submissions bound to an Evidence Snapshot will appear here for human review.",
  draftKinds: {
    chart_overlay: "Chart Overlay",
    market_brief: "Market Briefing",
    trade_plan: "Trade Plan",
  },
  snapshotBtn: (id) => `Snapshot: ${id}`,
  confirmPromoteBtn: "Confirm & Promote",
  discardBtn: "Discard",
  snapshotInspectorTitle: (id) => `Evidence Snapshot: ${id}`,
  closeBtn: "Close",
  snapshotStats: (bars, derivs, cutoffIso) =>
    `Bars: ${bars} · Derivatives: ${derivs} · Cutoff: ${cutoffIso}`,
  localizeSnapshotReason: (reason) => {
    const map: Record<string, string> = {
      ALERT_TRIGGER: "Alert Trigger",
      AGENT_PROPOSAL: "Agent Proposal",
      MANUAL_VIEW: "Manual View",
      RESEARCH_AUDIT: "Research Audit",
    };
    return map[reason] ?? reason;
  },
  snapshotReplayReadonlyBadge: "READ-ONLY REPLAY",
  snapshotReplayCutoffLabel: "Cutoff",
  snapshotReplayReasonLabel: "Reason",
  snapshotReplayParamRecorded: "Snapshot Params",
  snapshotReplayParamFallback: "Using current parameters (legacy snapshot)",
  snapshotReplayPluginWarnings: (count) => `${count} plugin warning(s)`,
  snapshotReplayExitBtn: "Exit Replay",
  snapshotReplayReadonlyTooltip: "Disabled during read-only snapshot replay",
  freezeSnapshotBtn: "Snapshot",
  freezingSnapshotBtn: "Freezing…",
  freezeSnapshotTooltip:
    "Freeze a Point-in-Time Evidence Snapshot (bars, derivatives & plugin config)",
  snapshotsTitle: "Evidence Snapshots",
  snapshotsCount: (count) => `${count} snapshots`,
  emptySnapshots:
    "No evidence snapshots yet. Click 'Snapshot' in the chart toolbar to freeze the current view, or wait for alerts / external agents.",
  snapshotReasonFilterAria: "Filter snapshots by reason",
  snapshotReasonFilterAll: "All reasons",
  snapshotReplayBtn: "Replay",
  snapshotFreezeCurrentBtn: "Freeze current chart",

  alertsTitle: "Alerts",
  activeAlertsCount: (count) => `${count} active`,
  alertNamePlaceholder: "Alert name",
  alertNameAria: "Alert name",
  alertKindAria: "Alert condition kind",
  alertConditions: {
    price_cross_above: "Cross Above",
    price_cross_below: "Cross Below",
    overlay_touch: "Overlay Touch",
    plugin_signal: "Plugin Signal",
    indicator_condition: "Indicator Condition",
  },
  indicatorAlert: {
    lhsLabel: "Left (LHS)",
    rhsLabel: "Right (RHS)",
    opLabel: "Condition",
    operandKindLabel: "Operand Type",
    indicatorLabel: "Indicator",
    seriesLabel: "Series",
    priceFieldLabel: "Candle Price",
    constantPlaceholder: "Numeric value (e.g. 70)",
    paramsHint: "Rule-owned params snapshot (isolated from chart edits)",
    evaluationModeNote: "Evaluates strictly on closed bars",
    onBarCloseBadge: "On Bar Close",
    emptyIndicators: "No series-capable indicators available.",
    requiredError: "Alert name and valid indicator condition operands are required.",
    invalidConstantError: "Constant value must be a valid decimal number.",
    prefillActiveBadge: "Prefilled from chart",
    clearPrefillBtn: "Reset",
    classicBadge: "Classic",
    customBadge: "Plugin",
    noSeriesParams: "No parameters",
    operators: {
      cross_above: "Crosses Above",
      cross_below: "Crosses Below",
      gt: "Greater Than (>)",
      gte: "Greater or Equal (≥)",
      lt: "Less Than (<)",
      lte: "Less or Equal (≤)",
    },
    operandKinds: {
      series: "Indicator Series",
      price: "Candle Price",
      constant: "Constant",
    },
    priceFields: {
      open: "Open",
      high: "High",
      low: "Low",
      close: "Close",
    },
  },
  alertTargetOverlayPlaceholder: "Overlay ID",
  alertTargetPricePlaceholder: "Price",
  alertTargetAria: "Alert target",
  alertPluginAria: "Signal plugin",
  alertSignalAria: "Plugin signal",
  alertSignalAllOption: "All Signals (*)",
  emptySignalPlugins: "No signal-capable plugins available (requires declared signals).",
  alertPluginDisabledWarning: "This plugin is currently disabled; alerts will not trigger.",
  alertPluginDisabledBadge: "Plugin disabled (will not trigger)",
  alertPluginDisabledShort: "Disabled",
  signalDirections: {
    bullish: "Bullish",
    bearish: "Bearish",
    neutral: "Neutral",
  },
  createAlertBtn: "Create Alert",
  alertRequiredError: "Alert name and target value are required.",
  alertSignalRequiredError: "Alert name and plugin signal are required.",
  emptyAlerts: "No active alerts configured.",
  alertStatuses: {
    active: "Active",
    paused: "Paused",
    deactivated: "Deactivated",
  },
  alertTriggerOnceBadge: "Once",
  alertsHealthPausedBanner: (instrumentId) =>
    `Alert evaluation for ${instrumentId} is auto-paused due to active data/network anomalies and will resume once healthy.`,
  alertsHealthPausedAction: "Inspect Health",
  alertHealthPausedBadge: "Health Paused",
  pauseBtn: "Pause",
  resumeBtn: "Resume",
  disableBtn: "Disable",
  alertSourceScopeHint: (sourceLabel) => `${sourceLabel}-owned`,
  alertSourceFilterAll: "All sources",
  triggersTitle: "Alert Triggers & Evidence Snapshots",
  emptyTriggers: "No alert triggers recorded yet.",
  auditTitle: "Gateway Audit Log",
  recentAuditsCount: (count) => `${count} recent`,
  emptyAudits: "No audit records yet.",
  auditDecisions: {
    ALLOW: "Allow",
    DENY: "Deny",
  },
  localizeAuditPrincipal: (principal) => {
    const map: Record<AuditPrincipal, string> = {
      HUMAN: "Human Operator",
      EXTERNAL_AGENT: "External Agent",
      RESEARCH_SCRIPT: "Research Tool",
      ANONYMOUS: "Unauthenticated",
    };
    return map[principal] ?? principal;
  },

  railChart: "Chart",
  railPlugins: "Plugins",
  railOverlays: "Overlays",
  railDrafts: "Drafts",
  railAlerts: "Alerts",
  railAudit: "Audit",
  railData: "Data",
  railDaemon: "Daemon",

  inspectorPluginsTab: "Plugins",
  inspectorOverlaysTab: "Overlays",
  inspectorDraftsTab: "Drafts",
  inspectorResearchTab: "Research",
  researchTitle: "Historical Research Scanner",
  researchPanel: {
    instrumentLabel: "Instrument",
    timeframeLabel: "Timeframe",
    rangeLabel: "Date Range",
    preset7d: "7d",
    preset30d: "30d",
    preset90d: "90d",
    startDateLabel: "Start Date",
    endDateLabel: "End Date",
    horizonBarsLabel: "Horizon Bars",
    pluginsLabel: "Indicators & Plugins",
    pluginsSearchPlaceholder: "Filter classic indicators or plugins...",
    classicGroupLabel: "Classic Indicators",
    customGroupLabel: "Structure & Signal Plugins",
    showAllPluginsBtn: (count) => `Show all (${count})`,
    selectedCountBadge: (count) => `${count} selected`,
    conditionsTitle: "Indicator Conditions (Optional)",
    addConditionBtn: "Add Condition",
    removeConditionAria: "Remove indicator condition",
    emptyConditionsHint:
      "When empty, scans built-in plugin structures/signals. Add conditions to scan events like EMA(20) crossing EMA(50).",
    conditionSelectError: "Select at least one plugin or add a valid indicator condition.",
    parameterSetsTitle: "Parameter Comparison Sets (1–5)",
    addSetBtn: "Add Set",
    removeSetAria: "Remove parameter set",
    setLabelPlaceholder: "Set label",
    defaultSetLabel: (index) => `Set ${index + 1}`,
    noParamsLabel: "Selected plugins expose no configurable parameters",
    runScanBtn: "Run Scan",
    submittingBtn: "Submitting...",
    cancelScanBtn: "Cancel Scan",
    cancellingBtn: "Cancelling...",
    estimatedDurationHint: (estimatedBars, setsCount) =>
      `Estimated ~${estimatedBars.toLocaleString()} bars × ${setsCount} set(s). Runs asynchronously in the background without blocking live streams.`,
    jobStatus: {
      queued: "Queued",
      running: "Running",
      completed: "Completed",
      cancelled: "Cancelled",
      failed: "Failed",
    },
    progressSummary: (completedSets, totalSets, barsProcessed, totalBars) =>
      `Set ${completedSets}/${totalSets} · Bars ${barsProcessed}/${totalBars}`,
    recentJobsTitle: "Recent Jobs",
    warningsHeading: "Data Coverage Warnings (Results May Be Partial)",
    warningsShowAllBtn: (count) => `Show all (${count})`,
    warningsCollapseBtn: "Collapse",
    warningsMoreCount: (count) => `+${count} more coverage warning(s)`,
    summaryTitle: "Reaction Summary",
    metricTriggers: "Triggers",
    metricEvaluated: "Evaluated",
    metricTouchRate: "Touch Rate",
    metricBounceRate: "Bounce Rate",
    metricBreakRate: "Break Rate",
    metricMeanMfe: "Mean MFE",
    metricMedianMfe: "Median MFE",
    metricMeanMae: "Mean MAE",
    metricMedianMae: "Median MAE",
    distributionTitle: "MFE / MAE Excursion Distribution (%)",
    mfeLegend: "MFE (Favorable)",
    maeLegend: "MAE (Adverse)",
    comparisonTitle: "Parameter Sets Comparison",
    colSet: "Set",
    colTriggers: "Hits",
    colTouchRate: "Touch",
    colBounceRate: "Bounce",
    colBreakRate: "Break",
    colMeanMfe: "Mean MFE",
    colMeanMae: "Mean MAE",
    hitsTitle: (count) => `Hit Details (${count})`,
    emptyHitsTitle: "No structure or signal triggers matched",
    emptyHitsBody: "Try widening the historical date range, changing the timeframe, or adjusting plugin parameters.",
    selectPluginError: "Select at least one plugin to scan.",
    invalidRangeError: "End date must be on or after start date.",
    apiUnavailableError: "Background research job API is not configured.",
    hitOutcomeTouched: "Touched",
    hitOutcomeBounced: "Bounced",
    hitOutcomeBroken: "Broken",
    hitOutcomeUntouched: "Untouched",
    jumpToChartHint: "Click to jump focused chart to activation time",
    directions: {
      bullish: "Bullish",
      bearish: "Bearish",
      neutral: "Neutral",
    },
    hitKinds: {
      structure: "Structure",
      signal: "Signal",
    },
  },
  closeInspectorAria: "Close right inspector",
  pluginConfigBtnAria: (pluginId) => `Configure ${pluginId}`,

  bottomAlertsTab: (count) => `Alerts (${count})`,
  bottomTriggersTab: (count) => `Triggers & Snapshots (${count})`,
  bottomSnapshotsTab: (count) => `Snapshots (${count})`,
  bottomAuditTab: (count) => `Gateway Audit (${count})`,
  toggleBottomConsoleAria: "Toggle bottom console",

  toolbarIndicatorsBtn: "Indicators",
  toolbarOverlaysBtn: "Overlays",
  quickPluginsLabel: "Plugins",
  quickSourcesLabel: "Source",
  settingsBtnAria: "Workbench settings",
  settingsThemeLabel: "Theme",
  settingsLocaleLabel: "Language",
  settingsNotificationsLabel: "Notifications",
  chartEngineAttributionPrefix: "Charts powered by",
  gatewayFallbackVenue: "Gateway",
  externalAiBtnAria: (status, count) =>
    status === "disconnected"
      ? "External AI Connect (local gateway offline)"
      : status === "online"
        ? `External AI Connect (${count} active clients)`
        : "External AI Connect (idle, click to configure)",
  statusbarHealthHealthyLabel: "Healthy",
  statusbarHealthDegradedLabel: "Degraded",
  statusbarHealthUnhealthyLabel: "Unhealthy",
  statusbarReconnectShort: (count) => `retry ${count}`,
  daemonStatusBannerHint: (state) =>
    state === "recovering"
      ? "The background daemon is recovering; live feeds and actions may be briefly interrupted."
      : "The background daemon has stopped; market feeds and alert monitoring are paused until restarted.",
  daemonStatusLabel: (on) => (on ? "Daemon: Keep" : "Daemon: Auto-exit"),
  backgroundModeOnBadge: "Background On",
  backgroundModeOffBadge: "Quit on Close",
  backgroundModeHint:
    "When enabled, closing the window hides it to the menu bar tray while keeping feeds, alerts, and wakeup dispatch active.",
  daemonStateLabels: {
    running: "Daemon: Running",
    recovering: "Daemon: Recovering...",
    stopped: "Daemon: Stopped",
  },
  recoverDaemonBtn: "Restart Daemon",
  recoveringDaemonBtn: "Recovering...",
  spotDepthEmpty:
    "Perpetual derivatives telemetry is not available for this contract type.",
  orderBookDepthTitle: "Perp Derivatives",

  drawingToolbarAria: "Chart drawing toolbar",
  drawingToolSelect: "Select / Cursor (Esc)",
  drawingToolHline: "Horizontal Line (Key Level)",
  drawingToolTrendline: "Trend Line",
  drawingToolBox: "Rectangle (Zone)",
  drawingToolChannel: "Parallel Channel",
  drawingToolText: "Text Annotation",
  drawingToolGroups: {
    levels: "Levels & Axes",
    lines: "Lines & Rays",
    channels: "Channels & Pitchforks",
    fibonacci: "Fibonacci Tools",
    shapes: "Shapes & Brush",
    forecast: "Forecast & Patterns",
    annotations: "Text & Labels",
  },
  drawingTools: {
    hline: "Horizontal Line (Key Level)",
    hray: "Horizontal Ray",
    vline: "Vertical Line",
    crossline: "Cross Line",
    trendline: "Trend Line",
    ray: "Ray",
    extendedline: "Extended Line",
    arrow: "Arrow",
    trendangle: "Trend Angle",
    infoline: "Info Line",
    parallelchannel: "Parallel Channel",
    disjointchannel: "Disjoint Channel",
    flattopbottom: "Flat Top/Bottom",
    pitchfork: "Pitchfork",
    fibretracement: "Fib Retracement",
    fibextensiontrend: "Trend-Based Fib Extension",
    fibextension: "Fib Extension",
    fibchannel: "Fib Channel",
    fibtimezones: "Fib Time Zones",
    fibfan: "Fib Fan",
    box: "Rectangle (Zone)",
    triangle: "Triangle",
    ellipse: "Ellipse",
    circle: "Circle",
    arc: "Arc",
    polyline: "Polyline",
    path: "Path",
    freehand: "Brush",
    position: "Long/Short Position",
    datepricerange: "Date & Price Range",
    headshoulders: "Head & Shoulders",
    xabcd: "XABCD Pattern",
    abcd: "ABCD Pattern",
    elliottimpulse: "Elliott Impulse Wave (1-5)",
    elliottcorrection: "Elliott Correction Wave (ABC)",
    text: "Text Annotation",
    callout: "Callout",
    pricelabel: "Price Label",
    pricenote: "Price Note",
  },
  drawingGroupMoreAria: (groupLabel) => `${groupLabel} — open tool menu`,
  drawingToolMeasure: "Measure",
  drawingToolEraser: "Eraser (click drawing to delete)",
  drawingToolMagnet: (mode) =>
    mode === "strong"
      ? "Magnet: Strong (click to turn off)"
      : mode === "weak"
        ? "Magnet: Weak (click for Strong)"
        : "Magnet: Off (click to enable)",
  drawingToolStayMode: (on) =>
    on ? "Stay in Drawing Mode: On (click to turn off)" : "Stay in Drawing Mode: Off (click to enable)",
  drawingToolUndo: "Undo Drawing (Ctrl/Cmd+Z)",
  drawingToolRedo: "Redo Drawing (Ctrl/Cmd+Shift+Z)",
  scriptOverlayProtectedNotice:
    "Script-drawn overlays cannot be deleted; disable the corresponding plugin instead.",
  externalAiConnect: {
    triggerLabel: "External AI",
    modalTitle: "External AI Connect",
    closeBtn: "Close",
    refreshBtn: "Refresh",
    retryBtn: "Retry",
    daemonStatusLabel: "Daemon Status",
    daemonRunning: "Running",
    daemonDisconnected: "Disconnected",
    daemonConnecting: "Connecting",
    activityHeading: "External Agent Activity",
    statusOnline: (count) => `Online (${count} active)`,
    statusIdle: "Idle (No clients)",
    statusDisconnected: "Disconnected",
    mcpClientsLabel: "MCP Sessions",
    wsClientsLabel: "WS Clients",
    latestActivityLabel: "Latest Activity",
    noActivityYet: "No external AI activity recorded yet",
    endpointHeading: "Fixed Loopback Endpoint & Persisted Credential",
    mcpUrlLabel: "MCP Endpoint URL",
    copyUrlBtn: "Copy URL",
    credentialLabel: "EXTERNAL_AGENT Token (0600)",
    showTokenBtn: "Show",
    hideTokenBtn: "Hide",
    copyTokenBtn: "Copy Token",
    rotateTokenBtn: "Rotate Token",
    rotatingTokenBtn: "Rotating...",
    rotatedAtLabel: (timeStr) => `Last rotated: ${timeStr}`,
    rotateHint: "Rotating immediately invalidates the previous token; re-copy host configs below.",
    rotateSuccess: "Credential rotated and persisted (0600). Update external host configs.",
    snippetsHeading: "One-Click Client Configuration",
    configPathLabel: "Target config",
    copySnippetBtn: "Copy JSON",
    copiedBadge: "Copied",
    disconnectedNotice: "Disconnected from Talaria daemon. Reconnect to inspect status or rotate credentials.",
    unavailableNotice: "External AI connect API is unavailable on this gateway client.",
    activeClientsTitle: "Connected Clients",
  },
  wakeup: {
    barLabel: "Wake AI",
    triggerBtn: "Wake AI",
    triggerAria: "Open Wake AI composer",
    triggerDisabledTooltip: "Wake AI is disabled during read-only snapshot replay",
    composerTitle: "Wake AI Analysis",
    targetLabel: "Target",
    targetCurrentChartHint: "focused chart",
    anchorLabel: "Anchor",
    scopeLabel: "Data Scope",
    intentLabel: "Task Intent",
    pickOnChartBtn: "Pick on chart…",
    repickBtn: "Re-pick",
    rightClickHint: "or right-click a bar to wake AI",
    sendBtn: "Send Wakeup",
    cancelBtn: "Cancel",
    closeBtnAria: "Close Wake AI composer",
    dismissFeedbackBtn: "Dismiss",
    sendDisabledNoAnchor: "Select an anchor first",
    sendDisabledMismatch: "Re-pick or confirm binding to the original chart",
    accountModeIndependent: (modeLabel) => `Account: ${modeLabel} (independent of scope)`,
    accountModeLabels: {
      backtest: "Backtest",
      paper: "Paper",
      live: "Live",
    },
    mismatchBanner: (origin) => `Anchor belongs to original chart: ${origin}`,
    keepOriginalChartBtn: "Keep original chart",
    originalChartBoundNotice: (origin) => `Bound to original chart: ${origin}`,
    pickBannerBadge: "Pick Anchor",
    pickBannerHintSingle: "Click a bar, or Shift+drag to select a bar range (Esc to cancel)",
    pickBannerHintRange: "Click 2 bars, or Shift+drag to select a bar range (Esc to cancel)",
    pickBannerEmpty: "None selected",
    pickDoneBtn: "Done",
    activeBannerBadge: "Active Wakeup",
    activeBannerNoConclusion: "No conclusion",
    recentTitle: "Recent Wakeups",
    selectHint: "Switch to Bar/Range, Shift+drag, or select overlay",
    selectHintSingle: "Click a bar to select (Esc to cancel)",
    selectHintRange: "Drag or click 2 bars (Esc to cancel)",
    pickModeLabel: "Pick mode",
    pickModeOff: "Off",
    pickModeSingle: "Bar",
    pickModeRange: "Range",
    pickModeOffHint: "Disable click-to-pick bar (Shift+drag range and overlay selection stay available)",
    pickModeSingleHint: "Click one bar to select, then auto-return to Off",
    pickModeRangeHint: "Drag or click 2 bars for a range, then auto-return to Off",
    clearSelectionBtn: "Clear",
    modeLive: "LIVE",
    modeBacktest: "BACKTEST",
    modeLiveHint: "AI can read full history up to latest live bar",
    modeBacktestHint: "Strict cutoff locked to selection end (no lookahead)",
    notePlaceholder: "Optional note (e.g. inspect sweep & liquidity)...",
    wakeAiBtn: "Wake AI",
    wakingBtn: "Sending...",
    focusLabel: "Focus",
    focusIdle: "Idle (no active focus)",
    statusLabels: {
      WAITING_AGENT: "Waiting AI",
      READ_BY_AGENT: "Read by AI",
      COMPLETED: "Completed",
    },
    sourceLabels: {
      HUMAN: "HUMAN",
      SCRIPT: "SCRIPT",
    },
    offlineGuidance:
      "No external AI client connected: anchor packet copied to clipboard—paste it into Antigravity / Claude / Cursor, or enable Webhook delivery.",
    onlineSuccess: (wakeupId, webhookQueued) =>
      webhookQueued
        ? `Gateway focus updated (${wakeupId}) and Webhook queued.`
        : `Gateway focus updated (${wakeupId}); connected AI can read without pasting.`,
    clipboardCopiedSuffix: "Clipboard anchor packet copied.",
    clipboardFallbackNotice: "Clipboard unavailable; gateway active focus was still updated.",
    openConnectBtn: "Connect / Webhook",
    webhookBtn: "Webhook",
    webhookOn: "ON",
    webhookOff: "OFF",
    webhookTitle: "Webhook HTTP POST Callback",
    webhookEnabledLabel: "Enable async HTTP POST Webhook delivery (audited, non-blocking)",
    webhookUrlLabel: "Target URL (http / https)",
    webhookUrlPlaceholder: "http://127.0.0.1:8787/talaria-wakeup",
    webhookSaveBtn: "Save Webhook",
    webhookSavingBtn: "Saving...",
    webhookSavedNotice: "Webhook settings saved.",
    webhookDeliveriesTitle: "Recent Deliveries",
    webhookNoDeliveries: "No webhook deliveries yet",
    historyToggle: (count) => `Wakeups (${count})`,
    historyTitle: "Recent Wakeup Events",
    resultSummaryLabel: "Conclusion Summary",
    closedWithoutConclusionBadge: "Closed w/o Conclusion",
    emptyWakeups: "No wakeup events yet. Select a bar, range, or overlay and click Wake AI, or wait for a SCRIPT alert.",
    clearFocusBtn: "Clear Focus",
    markCompletedBtn: "Complete",
    inspectSnapshotBtn: "Replay Snapshot",
    singleBarTag: "Single Bar",
    barRangeTag: (count) => `${count} Bars`,
    overlayTag: "Overlay",
    cutoffLabel: "Cutoff",
    batchWakeupBadge: (count) => `${count} symbols hit`,
    suppressedWakeupBadge: (count) => `${count} suppressed`,
    openCollabRecordsBtn: (count) => `All ${count} → Collab Panel`,
    openCollabWebhookBtn: "Webhook config → Collab Panel",
  },
  systemHealthUi: {
    pillLabels: {
      healthy: "Health: OK",
      degraded: "Health: Degraded",
      unhealthy: "Health: Unhealthy",
    },
    pillAria: (state, activeCount) =>
      `Upstream market & system health: ${state}${
        activeCount > 0 ? `, ${activeCount} active anomalies` : ""
      } (click to toggle panel)`,
    tooltipHealthy: "All upstream market streams, integrity checks, and system components are healthy (click to inspect)",
    tooltipAffectedInstruments: (instruments) => `Affected instruments: ${instruments.join(", ")}`,
    tooltipAffectedFeeds: (feeds) => `Affected feeds: ${feeds.join(", ")}`,
    panelTitle: "System Health & Anomaly Monitor",
    panelSubtitle: "Read-only observer · auto-resolves on stable recovery",
    refreshBtn: "Refresh",
    refreshingBtn: "Refreshing...",
    refreshedBtn: "Refreshed",
    refreshFailedBtn: "Refresh failed",
    testNotificationBtn: "Test Notification",
    testNotificationSendingBtn: "Sending...",
    testNotificationSentBtn: "Sent",
    testNotificationFailedBtn: "Failed",
    testNotificationFailedHint: (detail) =>
      `OS notification failed${detail ? ` (${detail})` : ""}. Please enable notifications for Talaria in macOS System Settings → Notifications and check Focus mode.`,
    closeBtnAria: "Close system health panel",
    updatedLabel: (timeStr) => `Updated ${timeStr}`,
    affectedInstrumentsHeading: "Affected Instruments",
    checksHeading: (count) => `Component Checks (${count})`,
    checksEmpty: "No component checks reported yet",
    checkStatusLabels: {
      pass: "PASS",
      warn: "WARN",
      fail: "FAIL",
    },
    layerLabels: {
      "data-foundation": "Data Foundation",
      core: "Core",
      gateway: "Gateway",
      research: "Research",
      desktop: "Desktop",
    },
    anomaliesHeading: "Anomaly Timeline",
    statusActiveTab: (count) => `Active (${count})`,
    statusResolvedTab: (count) => `7d History (${count})`,
    categoryAll: "All Categories",
    categoryLabels: {
      network: "Network",
      rate_limit: "Rate Limit",
      data_freshness: "Data Freshness",
      data_integrity: "Data Integrity",
      storage: "Storage",
      plugin: "Plugin",
      gateway: "Gateway",
    },
    instrumentAll: "All Instruments",
    severityLabels: {
      info: "INFO",
      warn: "WARN",
      error: "ERROR",
      critical: "CRITICAL",
    },
    emptyHealthyTitle: "All Systems Healthy",
    emptyHealthyBody: "No active anomalies. Upstream streams and components are operating normally.",
    emptyFilteredBody: "No anomalies match the current filters.",
    emptyResolvedBody: "No resolved anomalies recorded in the last 7 days.",
    occurrencesLabel: (count) => `${count}x`,
    firstSeenLabel: "First seen",
    lastSeenLabel: "Last seen",
    resolvedAtLabel: "Resolved",
    reasonLabel: "Reason",
    focusInstrumentBtn: "Focus Instrument",
    openDownloadsBtn: "Data Downloads",
    groupToggleAria: (categoryLabel, expanded) =>
      `${categoryLabel} group, click to ${expanded ? "collapse" : "expand"}`,
    openNotificationSettingsBtn: "Routing",
  },
  notificationsUi: {
    triggerLabel: "Notifications",
    triggerTooltip: "3-domain desktop notifications & per-receiver Webhook routing",
    modalTitle: "Notification Routing & Receivers",
    closeBtn: "Close",
    desktopSectionTitle: "Local Desktop Notifications (Built-in Receiver)",
    desktopEnabledLabel: "Enable desktop OS notifications",
    desktopDistinctSoundsLabel: "Distinct macOS alert sounds per domain",
    minHealthSeverityLabel: "Minimum health severity",
    healthSeverityOptions: {
      warn: "Warn & above",
      error: "Error & above",
      critical: "Critical / Latching Stop only",
    },
    domainLabels: {
      trading_alerts: "Trading Alerts",
      ai_updates: "AI Updates",
      system_health: "System Health",
    },
    domainDescriptions: {
      trading_alerts: "Triggered alert rules across HUMAN, SCRIPT, and AI sources",
      ai_updates: "New AI overlays, briefings, alerts, completed wakeups, and saved plugins",
      system_health: "System anomalies (5m repeat cooldown, immediate on escalation) & Latching Stop",
    },
    domainSounds: {
      trading_alerts: "Glass",
      ai_updates: "Pop",
      system_health: "Basso",
    },
    modeLabels: {
      on: "On",
      silent: "Silent",
      off: "Off",
    },
    testDomainBtn: "Test",
    testDomainSending: "Sending...",
    testDomainSent: "Sent",
    testDomainForcedHint: "Note: this domain (or master toggle) is currently Off — test sent solely to verify OS permission.",
    testDomainFailed: (detail) =>
      detail ? `Failed: ${detail}` : "Failed to emit desktop notification.",
    receiversSectionTitle: "External HTTP Webhook Receivers (Per-Domain)",
    separationNote:
      "Note: These receivers push human notifications only. External AI agent wakeups remain isolated under WakeupHub in External AI Connect.",
    addReceiverBtn: "Add Receiver",
    editReceiverBtn: "Edit",
    deleteReceiverBtn: "Delete",
    testReceiverBtn: "Test Delivery",
    testingReceiverBtn: "Testing...",
    saveReceiverBtn: "Save Receiver",
    savingReceiverBtn: "Saving...",
    cancelBtn: "Cancel",
    receiverNameLabel: "Receiver Name",
    receiverNamePlaceholder: "e.g. Ops Slack / Trading Telegram Relay",
    receiverFormatLabel: "Payload Format",
    receiverFormatLabels: {
      generic: "Generic JSON (Talaria)",
      feishu: "Feishu / Lark Bot",
      dingtalk: "DingTalk Bot",
      telegram: "Telegram 机器人",
      slack: "Slack 回调",
      discord: "Discord 回调",
    },
    receiverFormatPlaceholders: {
      generic: "https://example.com/webhook",
      feishu: "https://open.feishu.cn/open-apis/bot/v2/hook/...",
      dingtalk: "https://oapi.dingtalk.com/robot/send?access_token=...",
      telegram: "https://api.telegram.org/bot<TOKEN>/sendMessage",
      slack: "https://hooks.slack.com/services/...",
      discord: "https://discord.com/api/webhooks/...",
    },
    receiverUrlLabel: "Webhook URL",
    receiverUrlPlaceholder: "https://example.com/webhook",
    receiverChatIdLabel: "Telegram Chat ID",
    receiverChatIdPlaceholder: "e.g. -1001234567890 or user numeric ID",
    receiverValidationTelegramChatId: "Telegram Bot requires a Chat ID (or ?chat_id=... in the URL).",
    receiverEnabledLabel: "Enable receiver",
    receiverNotifyOnResolvedLabel: "Notify when anomaly resolves",
    receiverNotifyOnResolvedBadge: "Resolved Hook",
    receiverDomainsLabel: "Subscribed Domains",
    receiverEmpty: "No external webhook receivers configured yet. Add one to route domains independently.",
    receiverValidationName: "Receiver name is required.",
    receiverValidationUrl: "A valid http:// or https:// Webhook URL is required.",
    receiverValidationDomains: "Select at least one notification domain.",
    receiverTestSuccess: (domainLabel, statusCode) =>
      `[${domainLabel}] Test delivered${statusCode ? ` (HTTP ${statusCode})` : ""}`,
    receiverTestFailed: (detail) => (detail ? `Test failed: ${detail}` : "Test failed"),
    deliveriesHeading: "Recent Deliveries",
    deliveriesEmpty: "No external webhook deliveries yet.",
    deliveryDelivered: "DELIVERED",
    deliveryFailed: "FAILED",
    enabledBadge: "Enabled",
    disabledBadge: "Disabled",
    toastCloseAria: "Dismiss notification",
    toastDomainTags: {
      trading_alerts: "Alert",
      ai_updates: "AI",
      system_health: "Health",
    },
  },
  executionPanel: {
    panelTitle: "Execution & Two-Phase Ledger",
    tabs: {
      positions: "Rounds & Interventions",
      ledger: "Two-Phase Ledger",
      journal: "Trade Journal Attribution",
    },
    modeLabel: "Trading Mode",
    releaseStopBtn: "Release Latching Stop",
    subAccountLabel: "Sub-Account",
    autonomyLabel: "Paper AI Autonomy",
    autonomyDraftOnly: "Draft Review (Human Approval)",
    autonomyEnabled: "Paper Autonomous (AI Control)",
    autonomyEnableBtn: "Enable AI Autonomy",
    autonomyDisableBtn: "Switch to Draft-Only",
    autonomyLiveLocked: "Locked (Human Gate Only)",
    reconcileBtn: "Reconcile",
    reconcilingBtn: "Reconciling...",
    equityLabel: "Equity",
    availableLabel: "Available",
    pendingReserveLabel: "Pending Reserve",
    lockedMarginLabel: "Locked Margin",
    compositeLeverageLabel: "Composite Leverage",
    lossStreakLabel: "Loss Streak",
    activeRoundsTitle: "Position Rounds",
    emptyRounds: "No active or historical position rounds yet.",
    tightenStopBtn: "Adjust Stop",
    newStopPlaceholder: "New stop price",
    moveToBreakevenBtn: "Move to BE",
    reduceHalfBtn: "Reduce 50%",
    closeAllBtn: "Close All",
    cancelEntryBtn: "Cancel Entry",
    widenConfirmPrompt: "Widening stop-loss increases risk beyond original plan. Confirm manual risk-increase override?",
    confirmWidenBtn: "Confirm Widen Stop",
    cancelWidenBtn: "Cancel",
    ledgerTransfersTitle: "Two-Phase Ledger Transfers",
    emptyLedger: "No ledger reserves or postings yet.",
    journalSummaryTitle: "Compliant vs Violation Attribution",
    compliantLabel: "Compliant",
    violationLabel: "Violations",
    rLeakageLabel: "R Leakage",
    pendingEvaluation: "Pending evaluation",
    pendingViolations: (count) => `${count} pending`,
    compliantPnlLabel: "Compliant PnL",
    violationPnlLabel: "Violation PnL",
    emptyJournal: "No closed trade journal entries yet.",
    draftStaleTitle: "Market price drifted from draft reference",
    draftStaleAckBtn: "Acknowledge Drift & Approve",
    scanTab: "Historical Scan",
    backtestTab: "Full-Cost Backtest",
    backtestRunBtn: "Run Full-Cost Backtest",
    backtestRunningBtn: "Running Backtest...",
    backtestReplayBtn: "Replay Trades on Chart",
    backtestStopReplayBtn: "Exit Backtest Replay",
    waterfallTitle: "Six-Dimension Cost Waterfall",
    equityCurveTitle: "Equity vs Buy & Hold Curve",
    residualZeroLabel: "Waterfall Identity Residual",
    entryTypeLabel: "Entry Type",
    rUnitPctLabel: "Risk per Trade (R%)",
    stopLossPctLabel: "Stop Distance (%)",
    takeProfitRRLabel: "Take-Profit R:R",
    slippageBpsLabel: "Fixed Slippage (bps)",
    enableValidationLabel: "OOS + Embargo + Walk-Forward + Flatness",
    availabilityModeLabel: "Availability Mode",
    availabilityAssumptionLabel: "Assumption",
    availabilityModes: {
      event_clock: "Event Clock (event_clock)",
      strict_pit: "Strict PIT (strict_pit)",
    },
  },
  benchmarkUi: {
    workspaces: {
      trade: "Trade",
      lab: "Strategy Lab",
      audit: "Ledger & Journal",
    },
    dock: {
      positionsTab: "Positions",
      ordersTab: "Protective Orders",
      draftsTab: "Pending Plans",
      historyTab: "Round History",
      collapseBtn: "Collapse",
      expandBtn: "Expand Dock",
      beAllBtn: "BE All",
      openAuditBtn: "Audit Center →",
      zeroSumOk: "Zero-Sum",
      unrealizedLabel: "uPnL",
      compliantLabel: "Compliant",
      complianceAlertLabel: (count) => `Violation ${count}`,
      emptyPositions: "No active position rounds.",
      emptyOrders: "No active stop-loss or take-profit barriers.",
      emptyDrafts: "No pending trade plan drafts.",
      emptyHistory: "No closed round history yet.",
    },
    ticket: {
      tabLabel: "Sizing Ticket",
      title: "Risk-Unit Position Sizer Ticket",
      previewBtn: "Preview Sizing",
      riskPctLabel: "Risk per Trade (%)",
      entryLabel: "Entry Price",
      stopLossLabel: "Hard Stop (SL)",
      takeProfitLabel: "Target (TP)",
      leverageLabel: "Leverage",
      qtyLabel: "Sized Qty",
      marginLabel: "Initial Margin",
      liqLabel: "Est. Liquidation",
      netRrLabel: "Net R:R",
      createDraftBtn: "Create Trade Plan Draft",
      draftCreatedMsg: "Trade plan draft created in inbox for review.",
    },
    lab: {
      title: "Offline Research & Full-Cost Backtest Lab",
      deterministicModeBtn: "Deterministic Backtest",
      agentReplayModeBtn: "Agent Replay",
      startDateLabel: "Start Date (UTC)",
      endDateLabel: "End Date (UTC)",
      rangePresetAll: "All",
      overviewTab: "Overview & 6D Waterfall",
      tradesTab: "List of Trades",
      validationTab: "OOS & Anti-Lookahead",
      runBacktestBtn: "Run Full-Cost Backtest",
      cancelBtn: "Cancel Backtest",
      replayOnChartBtn: "Replay on Chart",
      noReportHint: "Configure strategy parameters and run a full-cost backtest to inspect the 6-dimension waterfall, equity curve, and trade list.",
      waterfallFormulaLabel: "Identity: Gross − Latency − Slippage − Fees + Net Funding − Liq Penalty ≡ Net PnL",
      splitsTitle: "Train / Validation / Holdout OOS Splits",
      sensitivityTitle: "Parameter Neighborhood Flatness (±5% / ±10%)",
      lookAheadLabel: "Look-Ahead Audit",
      warmupDriftLabel: "Warmup Drift",
      flatnessLabel: "Flatness",
    },
    agentReplay: {
      title: "Agent Historical Replay & Stochastic Distribution Lab",
      driverLabel: "Driver Mode",
      driverStochastic: "Built-in Stochastic (Monte Carlo)",
      driverExternalMcp: "External MCP Agent (Claude/Codex)",
      driverLlmEndpoint: "Built-in LLM API Endpoint",
      driverHintStochastic: "Zero-config PIT wakeup + temperature sampling across seeds vs static baseline.",
      driverHintExternalMcp: "External agent drives each historical wakeup via get/submit_agent_replay_decision.",
      driverHintLlmEndpoint: "Daemon calls OpenAI-compatible HTTP endpoint per wakeup; API key stays memory-only.",
      triggerModeLabel: "Wakeup Trigger",
      triggerHybrid: "Hybrid (Signal + Stride)",
      triggerKeyLevelAndSignal: "Key-Level Reaction + Signal & Position (PA)",
      triggerSignalAndPosition: "Signal + Position Checkpoint",
      triggerBarClose: "Bar Close Stride",
      triggerSignalPlugin: "Signal Plugin Only",
      strideBarsLabel: "Decision Stride (Bars)",
      runsLabel: "Monte Carlo Runs (N)",
      temperatureLabel: "Temperature",
      thinkingLatencyLabel: "Thinking Latency (ms)",
      anonymizeLabel: "Anti-Memorization Sandbox (ASSET-A + Time Shift + Price Norm)",
      baselineLabel: "Run Deterministic Baseline A/B",
      llmBaseUrlLabel: "API Base URL",
      llmModelLabel: "Model",
      llmApiKeyLabel: "API Key (Memory-only)",
      llmApiKeyNote: "Never stored in session history or audit logs.",
      llmPromptLabel: "System Persona Prompt",
      startReplayBtn: "Start Agent Replay",
      startingBtn: "Starting Replay...",
      cancelReplayBtn: "Cancel Replay",
      sessionsHistoryLabel: "Replay Sessions",
      emptyHint: "Choose a driver mode and start an Agent Historical Replay. Wakeups enforce ts_available <= cutoffTs and charge thinking latency.",
      driverKpiLabel: "Driver & Progress",
      medianP10P90Label: "Median Return (P10 ~ P90)",
      abAlphaLabel: "vs Baseline Alpha (Win Count)",
      medianWorstDdLabel: "Median / Worst MaxDD",
      agreementLatencyLabel: "Agreement / Mean Latency",
      sandboxResidualLabel: "Sandbox / Ledger Residual",
      sandboxOn: "Anonymized ON",
      sandboxOff: "Raw Symbol",
      overviewTab: "Waterfall & A/B",
      distributionTab: "Monte Carlo Distribution",
      tracesTab: "Decision Traces",
      tradesTab: "Trades",
      wakeupConsoleTitle: "Awaiting Decision — Point-in-Time Wakeup Packet",
      mcpHintLabel: "MCP: get_agent_replay_session → submit_agent_replay_decision",
      sandboxMcpHint: "Sandboxed MCP Endpoint (scoped strictly to this session)",
      stepActionLabel: "Action",
      stepDirectionLabel: "Side",
      stepRationaleLabel: "Rationale",
      stepLatencyLabel: "Thinking ms",
      stepSubmitBtn: "Submit Decision & Step",
      abComparisonTitle: "Agent Replay vs Deterministic Baseline A/B Comparison",
      distributionTitle: "Monte Carlo Return Spread (Worst / P10 / Median / P90 / Best)",
      runsTableTitle: "Individual Seed Runs",
      tracesTitle: "Agent Wakeup Decision Traces & Risk Outcomes",
      exportMarkdownBtn: "Export Markdown",
      exportJsonBtn: "Export JSON",
      fallbackBadge: "FALLBACK",
      jumpToChartBtn: "Chart",
      selectRunLabel: "Inspect Run",
      distBaseline: "Baseline",
      distMin: "Min",
      distMed: "Med",
      distMax: "Max",
      defaultStepRationale: "Manual checkpoint decision based on recent price structure",
      manualStepFallback: (actionLabel) => `Manual step (${actionLabel})`,
      errApiUnavailable: "Agent replay API unavailable",
      errInvalidDate: "Invalid start/end date (expected YYYY-MM-DD)",
      errDateOrder: "End date must be on or after start date",
      residualShort: "Res=",
      defaultPluginOption: "Default / Bar Close",
      autoPlaceholder: "auto",
      reducePctLabel: "Reduce %",
      wakeupMeta: {
        session: "Session",
        cutoff: "Cutoff",
        price: "Price",
        atr14: "ATR14",
        equity: "Equity",
        regime: "Regime",
        clean: "Clean",
        htf: "HTF",
      },
      sessionMeta: {
        session: "Session",
        instrument: "Instrument",
        testedAt: "Tested At",
        replayWindow: "Replay Window (UTC)",
      },
      driverModeShort: {
        built_in_stochastic: "Stochastic",
        external_mcp: "External MCP",
        llm_endpoint: "LLM Endpoint",
      },
      sessionStatuses: {
        queued: "Queued",
        running: "Running",
        awaiting_decision: "Awaiting Decision",
        completed: "Completed",
        cancelled: "Cancelled",
        failed: "Failed",
      },
      entryTypes: {
        MARKET: "Market",
        LIMIT: "Limit",
        POST_ONLY: "Post Only",
        STOP_MARKET: "Stop Market",
      },
      actionTypes: {
        HOLD: "Hold",
        OPEN_PLAN: "Open Plan",
        TIGHTEN_STOP: "Tighten Stop",
        MOVE_TO_BREAKEVEN: "Move to Breakeven",
        REDUCE_POSITION: "Reduce Position",
        CLOSE_POSITION: "Close Position",
      },
      directions: {
        long: "Long",
        short: "Short",
      },
      outcomes: {
        APPLIED: "Applied",
        HOLD: "Hold",
        RISK_DENIED: "Risk Denied",
        NO_ACTIVE_POSITION: "No Active Position",
        INVALID_STOP: "Invalid Stop",
        RESIZED: "Resized",
      },
      regimeLabels: {
        TREND_EXPANSION: "Trend Expansion",
        TREND_MODERATE: "Moderate Trend",
        WIDE_RANGE: "Wide Range",
        COMPRESSION: "Compression",
        WHIPSAW_CHOP: "Whipsaw Chop",
      },
      keyLevelRoles: {
        resistance: "Resistance",
        support: "Support",
        pivot: "Pivot",
      },
      exitReasons: {
        ENTRY: "Entry",
        ADD_ON: "Add-on",
        HARD_STOP: "Hard Stop",
        TAKE_PROFIT: "Take Profit",
        TRAILING_STOP: "Trailing Stop",
        TIME_STOP: "Time Stop",
        INTERVENTION_REDUCE: "Intervention Reduce",
        INTERVENTION_CLOSE: "Intervention Close",
        LIQUIDATION: "Liquidation",
        END_OF_BACKTEST: "End of Backtest",
      },
      runOptionLabel: (runNumber, seed, retPct) =>
        `Run #${runNumber} (seed=${seed}, ret=${retPct}%)`,
      waitingStepsLabel: (count) => `${count} step(s) recorded`,
      winVsBaselineBadge: (wins, total) => `Win vs Baseline: ${wins}/${total}`,
      abRowAgent: "Agent Replay (Median)",
      abRowBaseline: "Deterministic Baseline",
      abRowAlpha: "Alpha (Agent − Baseline)",
      recentBarsCols: {
        displayTs: "Display Ts",
        open: "Open",
        high: "High",
        low: "Low",
        close: "Close",
        vol: "Vol",
      },
      abCols: {
        cohort: "Cohort",
        netReturnPct: "Net Return %",
        netPnl: "Net PnL",
        maxDdPct: "MaxDD %",
        sharpe: "Sharpe",
        trades: "Trades",
        latencyCost: "Latency Cost",
      },
      runsCols: {
        run: "Run",
        seed: "Seed",
        returnPct: "Return %",
        netPnl: "Net PnL",
        maxDdPct: "MaxDD %",
        sharpe: "Sharpe",
        trades: "Trades",
        wakeups: "Wakeups",
        meanLatency: "Mean Latency",
        residual: "Residual",
      },
      tracesCols: {
        index: "#",
        trigger: "Trigger",
        price: "Price",
        action: "Action",
        conf: "Conf",
        latency: "Latency",
        outcome: "Outcome",
        rationale: "Rationale",
        chart: "Chart",
      },
      tradesCols: {
        round: "Round",
        side: "Side",
        qty: "Qty",
        entryExit: "Entry → Exit",
        reason: "Reason",
        feesSlipLat: "Fees / Slip / Lat",
        netPnlR: "Net PnL (R)",
        chart: "Chart",
      },
      exportMdTitle: (sessionId) => `# Agent Replay Traces: ${sessionId}`,
      exportMdInstrument: "Instrument",
      exportMdDriver: "Driver",
      exportMdStatus: "Status",
      exportMdMedianReturn: "Median Return",
      exportMdMedianMaxDd: "Median MaxDD",
      exportMdTrigger: "Trigger",
      exportMdOutcome: "Outcome",
      exportMdRationale: "Rationale",
      triggerReasonLabels: {
        barClose: "Bar Close",
        barCloseStride: (stride) => `Bar Close (stride ${stride})`,
        positionCheckpointStride: (stride) => `Position Checkpoint (stride ${stride})`,
        signalPrefix: (directionLabel, detail) => `Signal: ${directionLabel}${detail}`,
        keyLevelTouch: (detail) => `Key Level Touch (${detail})`,
        paSignalPrefix: (directionLabel, detail) => `PA Signal: ${directionLabel}${detail}`,
        paBarPrefix: (directionLabel, detail) => `PA Bar: ${directionLabel} (${detail})`,
        positionRejection: (directionLabel) => `Position Rejection (${directionLabel})`,
      },
    },
    audit: {
      title: "Two-Phase Ledger & Compliance Audit Center",
      journalTab: "Trade Journal",
      ledgerTab: "Double-Entry Ledger",
      securityTab: "Security Audit & Reconcile",
      conclusionsTab: "Analysis Conclusions",
      filterAll: "All",
      filterViolation: "Violations Only",
      filterCompliant: "Compliant Only",
      filterDenyOnly: "Denied Only",
      filterAllowOnly: "Allowed Only",
      principalAll: "All Principals",
      ledgerSectionTitle: "Two-Phase Double-Entry Ledger Transfers",
      journalSectionTitle: "Trade Journal: Compliant vs Violation R-Leakage",
      auditSectionTitle: "Permission Gateway Security Audit Log",
      conclusionsSectionTitle: "Immutable Analysis Conclusions Archive",
      conclusionsCountLabel: (shown, total) => `${shown} of ${total} loaded`,
      conclusionsSearchPlaceholder: "Search symbol, title, summary, or rationale...",
      conclusionsModeAll: "All Modes",
      conclusionsVerdictAll: "All Verdicts",
      conclusionsRefreshBtn: "Refresh",
      conclusionsExportMdBtn: "Export Markdown",
      conclusionsExportJsonBtn: "Export JSON",
      conclusionsLoadMoreBtn: "Load Older Conclusions",
      conclusionsLoading: "Loading...",
      emptyConclusions: "No analysis conclusions match the current filters.",
      reconcileSectionTitle: "Venue Reconciliation Reports (Fail-Closed)",
      emptyReconcile: "No venue reconciliation reports yet. Click 'Reconcile Venue' above.",
      emptyDenyHint: "No DENY blocks recorded yet.",
      showAllAuditsBtn: "Show All Audit Records",
      zeroSumBadge: "Double-Entry Sum = 0",
      blockedAttemptsLabel: "Blocked Calls (DENY)",
      triggerReconcileBtn: "Reconcile Venue",
      emptyAudit: "No audit records yet.",
      zeroSumSummary: (unbalanced, total) => `${unbalanced} unbalanced (${total} txns)`,
      denyTabBadge: (count) => `DENY ${count}`,
      unbalancedErrBadge: "ERR",
      zeroDiscrepancies: "0 discrepancies",
      marketWideAccount: "Market-wide / Account",
      directions: {
        long: "LONG",
        short: "SHORT",
      },
      complianceStatuses: {
        COMPLIANT: "Compliant",
        VIOLATION_WIDENED_STOP: "Widened Stop Violation",
        VIOLATION_PREMATURE_EXIT: "Premature Exit Violation",
        VIOLATION_OVER_RISK: "Over-Risk Violation",
        VIOLATION_MANUAL_OVERRIDE: "Manual Override Violation",
      },
      ledgerStatuses: {
        pending: "Pending",
        posted: "Posted",
        void: "Void",
        expired: "Expired",
      },
      ledgerPurposes: {
        INITIAL_DEPOSIT: "Initial Deposit",
        DEPOSIT: "Deposit",
        WITHDRAWAL: "Withdrawal",
        ENTRY_RESERVE: "Entry Reserve",
        ADD_ON_RESERVE: "Add-on Reserve",
        RELEASE_RESERVE: "Release Reserve",
        MARGIN_LOCK: "Margin Lock",
        MARGIN_UNLOCK: "Margin Unlock",
        REALIZED_PNL: "Realized PnL",
        TRADING_FEE: "Trading Fee",
        FEE_REBATE: "Fee Rebate",
        FUNDING: "Funding",
        LIQUIDATION_PENALTY: "Liquidation Penalty",
        SETTLEMENT: "Settlement",
        ENTRY: "Entry",
        ADD_ON: "Add-on",
        HARD_STOP: "Hard Stop",
        TAKE_PROFIT: "Take Profit",
        TRAILING_STOP: "Trailing Stop",
        TIME_STOP: "Time Stop",
        INTERVENTION_REDUCE: "Intervention Reduce",
        INTERVENTION_CLOSE: "Intervention Close",
        LIQUIDATION: "Liquidation",
        POSITION_CLOSE: "Position Close",
        FUNDING_SETTLEMENT: "Funding Settlement",
        PARTIAL_ENTRY_SLICE: "Partial Entry Fill",
      },
      ledgerAccountCodes: {
        EQUITY_CAPITAL: "Equity Capital",
        ASSET_AVAILABLE: "Available Balance",
        ASSET_PENDING_RESERVE: "Pending Reserve",
        ASSET_MARGIN_LOCKED: "Locked Margin",
        PNL_REALIZED: "Realized PnL",
        EXPENSE_TRADING_FEE: "Trading Fee Expense",
        REBATE_TRADING_FEE: "Trading Fee Rebate",
        INCOME_FUNDING: "Funding Income",
        EXPENSE_FUNDING: "Funding Expense",
        EXPENSE_LIQUIDATION_PENALTY: "Liquidation Penalty",
      },
      reconcileStatuses: {
        MATCHED: "Matched",
        REPAIRED: "Repaired",
        DISCREPANCY_LATCHED: "Discrepancy Latched",
        FAILED_CLOSED: "Failed Closed",
      },
      reconcileTriggers: {
        startup: "Startup",
        periodic: "Periodic",
        reconnect: "Reconnect",
        manual: "Manual",
      },
      discrepancyKinds: {
        UNKNOWN_VENUE_POSITION: "Unknown Venue Position",
        POSITION_QTY_MISMATCH: "Position Qty Mismatch",
        POSITION_SIDE_MISMATCH: "Position Side Mismatch",
        MISSING_PROTECTIVE_STOP: "Missing Protective Stop",
        STALE_LOCAL_PENDING_ORDER: "Stale Local Pending Order",
        ORPHAN_VENUE_ORDER: "Orphan Venue Order",
        UNKNOWN_OUTBOX_RESOLVED: "Unknown Outbox Resolved",
        BALANCE_DRIFT: "Balance Drift",
        VENUE_UNAVAILABLE: "Venue Unavailable",
      },
      conclusionScopeKinds: {
        single_instrument: "Single Instrument",
        multi_instrument: "Multi-Instrument",
        market_wide: "Market-Wide",
        account: "Account",
        research: "Research",
        replay: "Replay",
      },
      conclusionVerdicts: {
        bullish: "Bullish",
        bearish: "Bearish",
        neutral: "Neutral",
        stand_aside: "Stand Aside",
        action_proposed: "Action Proposed",
        action_executed: "Action Executed",
        risk_alert: "Risk Alert",
        review: "Review",
      },
      analysisModes: {
        LIVE: "LIVE",
        BACKTEST: "BACKTEST",
      },
      linkPrefixWakeup: "wakeup:",
      linkPrefixBriefing: "briefing:",
      linkPrefixDraft: "draft:",
      linkPrefixRound: "round:",
      linkPrefixReplay: "replay:",
      exportMdTitle: (dateSlug) => `# Talaria Analysis Conclusions (${dateSlug})`,
      exportMdIdLabel: "ID",
      exportMdMarketsLabel: "Markets",
      journalCols: {
        instrumentSide: "Instrument / Side",
        source: "Source",
        compliance: "Compliance",
        plannedR: "Planned R",
        actualR: "Actual R",
        rLeakage: "R Leakage",
        realizedNet: "Realized Net",
        interventions: "Interventions",
      },
      ledgerCols: {
        seq: "Seq",
        purpose: "Purpose",
        status: "Status",
        amount: "Amount",
        postings: "Double-Entry Account Postings (Sum = 0)",
        check: "Check",
        timestamp: "Timestamp",
      },
      securityCols: {
        timestamp: "Timestamp",
        principal: "Principal",
        action: "Action",
        decision: "Decision",
        reason: "Reason",
      },
      reconcileCols: {
        timestamp: "Timestamp",
        subAccount: "Sub-account",
        venueTrigger: "Venue / Trigger",
        status: "Status",
        modeRec: "Mode Rec",
        discrepancies: "Discrepancies",
      },
      auditTrajectory: {
        viewTrajectoryBtn: "Trajectory & Gates",
        viewCardsBtn: "Card List",
        blockedStageAll: "All Stages",
        blockedStagePrefix: "Blocked: ",
        pipelineTitle: "6-Gate Decision Pipeline",
        pipelineModeSingle: "Single Run",
        pipelineModeFunnel: "Rules & Funnel",
        singleLegacyNotice:
          "Legacy conclusion without structured decision trace; 6 gates display pending state while preserving summary, rationale, and snapshot links.",
        singleMissingStage: "Stage not reported",
        funnelSummary: (traced, legacy, total) =>
          `${total} conclusions: ${traced} traced, ${legacy} legacy pending`,
        funnelSurvivalLabel: (survived, traced, pct) =>
          `Survived ${survived}/${traced} (${pct}%)`,
        funnelStagePassLabel: (pct) => `Stage pass ${pct}%`,
        funnelBlockedFilterBtn: (count) => `Filter ${count} blocked`,
        funnelBlockedFilterActive: "Clear stage filter",
        funnelEmptyNotice:
          "No traced conclusions in this set yet. Funnel metrics populate automatically once decision traces are recorded.",
        conflictsTitle: (count) =>
          `${count} Sub-Account Rule Conflict${count === 1 ? "" : "s"} Detected`,
        conflictsAlignedNotice:
          "Active sub-account risk guardrails align with Talaria defaults and recorded conclusions",
        conflictSeverityWarn: "Deviation",
        conflictSeverityDanger: "Guardrail Breach",
        conflictAffectedCount: (count) =>
          `${count} conclusion${count === 1 ? "" : "s"} affected`,
        conflictMessages: {
          MAX_COMPOSITE_LEVERAGE_EXCEEDED: (actual, expected) =>
            `Max composite leverage is ${actual}x, exceeding default guardrail ${expected}x`,
          DEFAULT_R_UNIT_EXCEEDED: (actual, expected) =>
            `Default R unit is ${actual}%, exceeding baseline ${expected}%`,
          MAX_SINGLE_R_EXCEEDED: (actual, expected) =>
            `Max single-trade risk is ${actual}%, exceeding default guardrail ${expected}%`,
          MIN_NET_RR_BELOW_BASELINE: (actual, expected) =>
            `Minimum net R:R is ${actual}, below baseline ${expected}`,
          DAILY_LOSS_LIMIT_EXCEEDED: (actual, expected) =>
            `Daily loss limit is ${actual}%, exceeding baseline ${expected}%`,
          PEAK_DRAWDOWN_HARD_EXCEEDED: (actual, expected) =>
            `Peak drawdown hard stop is ${actual}%, exceeding baseline ${expected}%`,
          LIQ_SAFETY_BUFFER_BELOW_BASELINE: (actual, expected) =>
            `Liquidation safety buffer is ${actual}%, below baseline ${expected}%`,
          RECORDED_MIN_RR_MISMATCH: (actual, expected, count) =>
            `${count} recorded conclusion${count === 1 ? "" : "s"} used min R:R ${expected}, conflicting with active sub-account setting ${actual}`,
        },
        ruleContracts: {
          trigger: "Fires on valid wakeup events and closed-bar anchors",
          systemHealth: (modeLabel, dailyLoss, peakDd) =>
            `Mode: ${modeLabel} · Daily loss ≤ ${dailyLoss}% · Hard DD ≤ ${peakDd}%`,
          systemHealthNoAccount: (modeLabel, dailyLoss, peakDd) =>
            `Mode: ${modeLabel} · Default daily ≤ ${dailyLoss}% · Hard DD ≤ ${peakDd}%`,
          regime: (highVolPct, riskScale) =>
            `High-vol ≥ p${highVolPct} · Risk scale ×${riskScale}`,
          structure: (minRr) => `Candidate setup net R:R ≥ ${minRr}, otherwise ghost preview only`,
          sizing: (maxLev, defaultR, maxSingleR, liqBuffer) =>
            `Lev ≤ ${maxLev}x · Default ${defaultR}% / Max ${maxSingleR}% · Liq buf ≥ ${liqBuffer}%`,
          output: "Append-only immutable conclusions; overlays & alerts isolated by source",
        },
        matrixTitle: "6-LED Trajectory Matrix",
        matrixCols: {
          timeMarket: "Time / Market (TF)",
          conclusion: "Conclusion & Badges",
          gates: "6-Gate LEDs",
          artifacts: "Artifacts",
        },
        legacyGateBadge: "Pending",
        legacyGateTooltip: (stageLabel) => `${stageLabel} · Legacy record pending trace`,
        artifactsOverlayCount: (count) => `Overlays ${count}`,
        artifactsAlertCount: (count) => `Alerts ${count}`,
        artifactsGhostSetup: "Ghost",
        artifactsNone: "—",
        detailTitle: "Selected Conclusion Detail",
        detailEmpty: "Select a conclusion to inspect its details and zero-lookahead rulers.",
        jumpToTradeBtn: "Locate on Chart ↗",
        consideredSetupTitle: "Rejected Candidate Setup",
        opsSummaryTitle: "Operation Summary",
        counterfactualTitle: "Zero-Lookahead Counterfactual (+4h / +24h)",
        counterfactualNote:
          "Strictly starts at the first full bar open at or after the anchor timestamp (no intrabar lookahead).",
        counterfactualLoading: "Loading subsequent bars...",
        counterfactualDirectionLong: "Long basis",
        counterfactualDirectionShort: "Short basis",
        counterfactualHorizonLabel: (hours) => `+${hours}h`,
        counterfactualInsufficient: "Insufficient sample",
        counterfactualInsufficientHint:
          "Not enough closed bars after the anchor to cover the full window.",
        counterfactualEntryLabel: "Entry Open",
        counterfactualCloseLabel: "Window Close",
        counterfactualReturnLabel: "Return",
        counterfactualMfeLabel: "Max Favorable",
        counterfactualMaeLabel: "Max Drawdown",
        counterfactualBarsLabel: (count) => `${count} complete bars`,
        legendLabel: "LEDs: Green Pass · Amber Warn · Red Block · Gray Skip / Pending",
      },
    },
  },
  decisionTrace: {
    gateStages: {
      TRIGGER: "Trigger",
      SYSTEM_HEALTH: "System Health",
      REGIME: "Regime",
      STRUCTURE: "Structure",
      SIZING: "Sizing",
      OUTPUT: "Output",
    },
    gateStatuses: {
      PASS: "Pass",
      WARN: "Warn",
      BLOCK: "Block",
      SKIP: "Skip",
    },
    actionTags: {
      HOLD: "Hold",
      ENTER_LONG: "Enter Long",
      ENTER_SHORT: "Enter Short",
      REDUCE: "Reduce",
      TIGHTEN_STOP: "Tighten Stop",
      MOVE_TO_BREAKEVEN: "Breakeven",
      CLOSE_ALL: "Close All",
      ONBOARDED: "Onboarded",
      SKIPPED: "Skipped",
      ERROR: "Error",
    },
    markGroups: {
      agent_trajectory: "AI Trajectory",
      trade: "Trades & Interventions",
      gate: "Gate Blocks & Errors",
      setup: "Setups & Reviews",
      noise: "Routine Hold Noise",
    },
    systemModes: {
      ACTIVE: "Active",
      ANALYSIS_ONLY: "Analysis Only",
      REDUCING: "Reducing Only",
      LATCHED_STOP: "Latched Stop",
    },
  },
  annotationLabels: {
    clusterToggleTitle: (count) => `Expand all ${count} annotations here`,
    clusterMenuTitle: (count) => `${count} annotations in this cluster`,
    closeLabel: "Close annotation list",
    clampedVolumeHint: "Shifted above volume zone",
    sourceLabels: {
      HUMAN: "HUMAN",
      SCRIPT: "SCRIPT",
      AI: "AI",
    },
  },
  toolbarMenus: {
    layersLabel: "Layers",
    layersTitle: "Overlay Source Visibility",
    layersDisplayOnlyNote: "Controls visibility on the chart only; never deletes history. To manage AI outputs, open ⋯ More → Manage AI Outputs…",
    layersMenuAria: "Open overlay source layers menu",
    layersHiddenAria: (active, total) => `Layers (${active}/${total} sources visible)`,
    indicatorsShortLabel: "Indicators",
    indicatorsTooltipCount: (enabled, total) => `Indicators & Plugins (${enabled}/${total} enabled)`,
    replayLabel: "Replay",
    replayMenuTitle: "Replay & Evidence Snapshots",
    replayMenuAria: "Open replay menu",
    replayStartLabel: "Bar Replay",
    replayStopLabel: "Exit Replay",
    replayBarBannerBadge: "BAR REPLAY",
    replaySnapshotsLabel: "Evidence Snapshots",
    replaySnapshotsHint: (count) => `${count} snapshots`,
    wakeupSummaryCaretAria: "Open recent wakeups and Webhook summary",
    wakeupSummaryTitle: "Recent Wakeups & Webhook",
    wakeupSummaryEmpty: "No wakeups yet.",
    wakeupSummaryOpenComposer: "Open Wake AI Composer…",
    wakeupSummaryWebhookLabel: "Webhook Push",
    wakeupSummaryWebhookOn: "Enabled",
    wakeupSummaryWebhookOff: "Disabled",
    wakeupSummaryCountHint: (count) => `${count} total`,
    moreMenuAria: "More chart tools",
    moreMenuTitle: "More Tools",
    moreObjectTree: "Object Tree",
    moreDataWindow: "Data Window",
    moreChartSettings: "Chart Settings",
    moreTimezone: "Timezone…",
    moreExportPng: "Export PNG",
    moreExportPngShortcut: "⌘/Ctrl+Alt+S",
    moreManageAiOutputs: "Manage AI Outputs…",
    moreManageAiDisabledTooltip: "Cannot manage AI outputs during read-only snapshot replay",
    manageAiDialogTitle: "Manage AI Outputs",
    manageAiScopeText: (instrumentId) =>
      `Scope: ALL timeframes (not just the currently visible timeframe) of AI overlays and market briefings for ${instrumentId || "this instrument"}.`,
    manageAiSoftDeactivateNote:
      "Items will be soft-deactivated. Human and Script outputs remain untouched, and every change is traceable in the Audit log.",
    manageAiLoadingCounts: "Counting active AI outputs across all timeframes…",
    manageAiCountsLabel: (overlays, briefings, capped) =>
      `Active across all timeframes: ${overlays} AI overlays · ${briefings}${capped ? "+" : ""} AI briefings`,
    manageAiCountsUnavailable: "Exact all-timeframe counts are unavailable; confirming will still soft-deactivate all AI overlays and briefings for this instrument.",
    manageAiEmptyNote: "There are no active AI overlays or briefings across any timeframe for this instrument.",
    manageAiReplayBlocked: "Read-only snapshot replay is active. AI output deactivation is disabled.",
    manageAiConfirmBtn: "Soft-deactivate all AI outputs",
    manageAiConfirmingBtn: "Deactivating…",
    manageAiCancelBtn: "Cancel",
    manageAiCloseAria: "Close Manage AI Outputs dialog",
    freezeSnapshotLabel: "Freeze Evidence Snapshot",
    freezeSnapshotDisabledTooltip: "Cannot freeze snapshot during read-only snapshot replay",
    wakeupSummaryOpenCollab: (count) => `All ${count} / Webhook → Collab`,
    moreDownloads: "Data Downloads",
    moreFullscreen: "Full Screen",
    moreExitFullscreen: "Exit Full Screen",
    moreWatch: "Watch Instrument",
    moreUnwatch: "Unwatch Instrument",
    moreFreezeSnapshot: "Freeze Evidence Snapshot",
  },
  floatingMiniBar: {
    ariaLabel: "Floating quick actions",
    wakeupBtn: "Wake AI",
    wakeupAria: "Wake AI analysis",
    wakeupDisabledTooltip: "Cannot wake AI during read-only snapshot replay",
    alertsAria: (count) =>
      count > 0 ? `Alerts & Audit (${count} unread)` : "Open Alerts & Audit",
    exitFullscreenBtn: "Exit Full Screen",
    exitFullscreenAria: "Exit chart full screen",
  },
  collabPanel: {
    panelTitle: "Collaboration",
    tabsAria: "Collaboration panel tabs",
    tabWakeups: "Wakeups",
    tabExternalAi: "External AI",
    tabWebhook: "Webhook",
    viewConclusionBtn: "View Conclusion",
    inspectSnapshotBtn: "Snapshot",
    archiveBtn: "Archive",
    externalAiHeading: "External AI Summary",
    externalAiStatusOnline: "Online",
    externalAiStatusIdle: "Idle",
    externalAiTotalLabel: "Active Clients",
    externalAiMcpLabel: "MCP",
    externalAiWsLabel: "WS",
    externalAiLatestActivity: "Latest Activity",
    externalAiNoActivity: "No external AI activity yet",
    externalAiOpenModalBtn: "Manage External AI Connection…",
    summaryFooterExternalAi: (total, mcp, ws) => `External AI: ${total} (MCP ${mcp} · WS ${ws})`,
    summaryFooterWebhook: (status) => `Webhook ${status}`,
  },
  taskBanners: {
    moreCount: (count) => `+${count} more`,
    switcherAria: "Switch displayed task banner",
    viewingLabel: "Viewing",
    returnToTop: (badge) => `Back to highest (${badge})`,
  },
  trajectoryUi: {
    splitLabel: "AI Trajectory",
    masterToggleOnTitle: "Hide all AI trajectory layers (keeps overlay source filters & agent running)",
    masterToggleOffTitle: "Show AI trajectory layers",
    menuButtonAria: "Open AI trajectory groups and sub-layers menu",
    menuTitle: "AI Trajectory Display",
    groupsSectionTitle: "Timeline Mark Groups",
    subLayersSectionTitle: "Chart Sub-Layers",
    subLayers: {
      ghostSetup: "Ghost Setup Box",
      runAlerts: "Per-Run Alert Lines",
      floatingInspector: "Floating Inspector",
      modeBands: "Mode Outage Bands",
    },
    independentNote: "Independent of HUMAN / SCRIPT / AI overlay filters. Never stops agents or deletes history.",
    prevKeyEvent: "Previous key event",
    nextKeyEvent: "Next key event",
    noKeyEvents: "No visible key events",
    clusterPickerTitle: (count) => `${count} runs in this cluster`,
    closeLabel: "Close",
    inspector: {
      tabJudgment: "Judgment",
      tabOps: "Actions",
      tabJson: "Trace JSON",
      snapshotReplayBtn: "Snapshot Replay",
      snapshotReplayUnavailable: "No snapshot linked to this record",
      openInAuditBtn: "Open in Audit ↗",
      legacyNotice: "Legacy conclusion without structured decision trace; showing title, summary, and snapshot link only.",
      noOpsNotice: "No tool operation summary recorded.",
      noJsonNotice: "No structured decision trace payload.",
      keyFindingsLabel: "Key Findings",
      zeroCotNote: "Structured gates and outcomes only; raw CoT is never stored or displayed.",
      opsLabels: {
        readCalls: "Read Calls",
        snapshotFrozen: "Snapshot Frozen",
        overlaysUpserted: "Overlays Upserted",
        overlaysDeactivated: "Overlays Deactivated",
        alertsUpserted: "Alerts Upserted",
        alertsControlled: "Alerts Controlled",
        previewSizingCalled: "Sizing Previews",
        ordersSubmitted: "Orders Submitted",
        toolErrors: "Tool Errors",
      },
      boolYes: "Yes",
      boolNo: "No",
    },
    ghostSetup: {
      longLabel: "Ghost Long",
      shortLabel: "Ghost Short",
      rrLabel: (rr, minRr) => (minRr ? `R:R ${rr} (min ${minRr})` : `R:R ${rr}`),
      entryLabel: (price) => `Entry ${price}`,
      targetLabel: (price) => `TP ${price}`,
      stopLabel: (price) => `SL ${price}`,
      rejectedPrefix: "Rejected: ",
      readonlyHint: "Read-only preview · not persisted",
    },
    gateShield: {
      badgeLabel: "Gate Block",
      fallbackReason: "Blocked by hard gate",
    },
    modeBand: {
      reasonPrefix: "Reason: ",
      actorPrefix: "Actor: ",
    },
  },
  watchlist: {
    panelTitle: "Watchlist",
    currentSymbolLabel: "Active",
    watchCurrentBtn: "Watch",
    unwatchCurrentBtn: "Watching",
    sourceFilterAll: "All",
    sourceReadOnlyBadge: "Read-Only",
    createListBtn: "+ New List",
    newListPlaceholder: "New watchlist name...",
    createSubmitBtn: "Create",
    cancelBtn: "Cancel",
    deactivateListBtn: "Archive",
    searchAddPlaceholder: "Search symbol to watch (e.g. BTC, SOL)...",
    openPositionBadge: "OPEN",
    pinToggleTitle: "Toggle 7x24 Pinned Collector background stream",
    pinnedBadge: "Pinned",
    unpinnedBadge: "Pin",
    removeInstrumentTitle: "Remove from watchlist",
    emptyWatchlist: "No watched instruments yet. Click Watch in the topbar or search above.",
    pinnedSectionTitle: (count, max) => `Pinned Collectors (${count}/${max})`,
    pinnedEmpty: "No active pinned perpetual collectors.",
    viewOpportunities: "Opportunities",
    viewMyWatchlist: "My Watchlist",
    viewPermanentArchive: "Permanent Archive",
    viewingCacheBadge: "Temp Cache (Auto-Evict)",
    viewingCacheHint: "Watched symbols stay in the rolling viewing cache and are never promoted to permanent archive storage.",
    permanentArchiveBadge: "Permanent Archive",
    permanentArchiveHint: "Only perpetuals explicitly pinned here record 1m history into permanent cold storage. Open positions are kept alive automatically.",
    pinActionBtn: "Archive",
    unpinActionBtn: "Unpin",
    archiveCurrentBtn: "Pin current perpetual to archive",
    archiveOpenPosHint: "This symbol has an active position and is kept alive automatically.",
    scannerNextRefreshLabel: (seconds) => `Next refresh ${seconds}s`,
    scannerPausedLabel: "Scanner paused",
    scannerRefreshNowBtn: "Refresh",
    scannerConfigToggleBtn: "Scanner Rules",
    scannerUniverseSummary: (poolCount, totalCount) => `${poolCount} hot / ${totalCount} perps`,
    scannerSilentNote: "Full-market scan refreshes the pool silently without popups or AI wakeups.",
    scannerDisabledEmpty: "Market scanner is paused. Enable it to monitor Binance and OKX perpetuals.",
    scannerQuickEnableBtn: "Enable Scanner",
    scannerEmptyPool: "No perpetuals matched the current thresholds. Refresh or relax the filters.",
    attachPoolAlertBtn: "Alert Pool",
    attachWatchlistAlertBtn: "Alert List",
    defaultWatchlistName: "My Watchlist",
    defaultPoolAlertName: "Hot Pool Watchlist Alert",
    defaultWatchlistAlertSuffix: "Alert",
    addToWatchlistBtn: "+ Watch",
    inWatchlistBadge: "Watching",
    reasonLabels: {
      top_volume: "Top Volume",
      price_mover: "Price Mover",
      extreme_funding: "Extreme Funding",
      volume_spike: "Volume Spike",
      oi_mover: "OI Mover",
    },
    venueLabels: {
      binance: "Binance",
      okx: "OKX",
    },
    cfgEnabled: "Enable market scanner",
    cfgVenues: "Venues",
    cfgRefreshIntervalMin: "Refresh interval (min)",
    cfgTopVolumeCount: "Top volume count",
    cfgAnomalyCount: "Anomaly count",
    cfgMaxPoolSize: "Pool max size",
    cfgMinQuoteVolM: "Min 24h volume ($M)",
    cfgMinPriceChangePct: "Min 24h change (%)",
    cfgMinFundingPct: "Min funding rate (%)",
    cfgSaveBtn: "Save & Refresh",
    cfgSavingBtn: "Saving...",
    cfgSavedHint: "Saved",
    cfgVenuesRequiredError: "Select at least one venue.",
    cfgInvalidNumberError: "Enter a valid non-negative number.",
  },
  watchlistAlerts: {
    singleSymbolTab: "Single Symbol",
    watchlistAlertsTab: "Watchlist Alerts",
    storageBoundaryBadge: "Temp Cache (Auto-Evict)",
    storageBoundaryHint: "Watchlist and hot-pool alerts use rolling cache and bounded lazy warmup only—never promoting symbols into cold archive storage.",
    namePlaceholder: "Rule name (e.g. 15m breakout)",
    targetLabel: "Target",
    targetDynamicPool: "Dynamic Candidate Pool",
    targetWatchlistPrefix: "List",
    timeframeLabel: "Timeframe",
    conditionLabel: "Condition",
    cooldownMinLabel: "Cooldown (min)",
    batchWindowSecLabel: "Batch window (sec)",
    rateLimitMaxLabel: "Cap per 3m",
    createBtn: "Create Rule",
    emptyRules: "No watchlist alert rules yet. Bind one to a watchlist or the dynamic candidate pool to aggregate multi-symbol hits.",
    cooldownChip: (min) => `Cooldown ${min}m`,
    batchWindowChip: (sec) => `Batch ${sec}s`,
    rateCapChip: (max, min) => `Cap ${max}/${min}m`,
    targetPoolBadge: "Dynamic Pool",
    targetWatchlistBadge: (name) => `List: ${name}`,
    batchTriggersTitle: "Watchlist Batch Triggers & Replay",
    singleHitBadge: "Single Hit",
    multiHitBadge: (count) => `${count}-symbol batch`,
    suppressedBadge: (count) => `${count} suppressed`,
    replaySnapshotBtn: "Replay",
    emptyBatchTriggers: "No watchlist alert triggers yet.",
    noWatchlistsForTargetHint: "No active watchlists yet. Create one first or target the dynamic candidate pool.",
    prefillBadge: "Target prefilled from Watchlist",
    clearPrefillBtn: "Clear",
    requiredError: "Rule name and valid threshold are required.",
  },
  fundingRateShortLabel: "FR",
  nextFundingShortLabel: "Settle",
  fundingOverlayAria: "Funding rate & next settlement",
  priceTickLabel: "Tick",
  workspaceModesAria: "Workspace modes",
  fundingIntervalLabel: (hours) => ` · ${hours}h`,
  apiUnavailableError: (name) => (name ? `${name} API not configured` : "API not configured"),
  invalidStopPriceError: (raw) => `Invalid stop price: ${raw}`,
  snapshotReplayContextCount: (count) => `Snapshot Plugin Context (${count})`,
  snapshotReplayWarningsFallback: (count) => `${count} warning(s)`,
  passLabel: "PASS",
  failLabel: "FAIL",
  booleanLabels: {
    yes: "Yes",
    no: "No",
  },
  tradeDirections: {
    long: "Long",
    short: "Short",
  },
  marginModes: {
    isolated: "Isolated",
    cross: "Cross",
  },
  sizingModes: {
    r_unit: "Risk Unit",
    fixed_qty: "Fixed Qty",
    fixed_notional: "Fixed Notional",
    percent_equity: "% Equity",
  },
  positionRoundStatuses: {
    PENDING_ENTRY: "Pending Entry",
    OPEN: "Open",
    PARTIALLY_CLOSED: "Partially Closed",
    CLOSED: "Closed",
    CANCELLED: "Cancelled",
    LIQUIDATED: "Liquidated",
  },
  webhookDeliveryStatuses: {
    DELIVERED: "Delivered",
    FAILED: "Failed",
    QUEUED: "Queued",
    PENDING: "Pending",
  },
  externalAiModes: {
    live: "Live",
    demo: "Demo",
  },
  externalAgentFallbackLabel: "External Agent",
  bridgeUnavailableError: "Bridge unavailable",
  waterfallStepLabels: ["Gross", "Latency", "Slip", "Fees", "Fund", "Liq", "Net"],
  executionDock: {
    accountTooltip: (equity, avail, locked, lev) =>
      `Equity=${equity} Avail=${avail} Locked=${locked} Lev=${lev}x`,
    pnlFeeTooltip: (unrealized, fees) => `Unrealized=${unrealized} Fees=${fees}`,
    feeLabel: "Fee",
    positionsCols: {
      instrument: "Instrument",
      sideMargin: "Side / Margin",
      qtyPeak: "Qty (Peak)",
      entry: "Entry",
      hardSl: "Hard SL",
      pnlFees: "PnL / Fees",
      compliance: "Compliance",
      actions: "Inline Intervention",
    },
    ordersCols: {
      instrument: "Instrument",
      custody: "Custody",
      type: "Type",
      triggerPrice: "Trigger / Price",
      qtyRatio: "Qty / Ratio",
      round: "Round",
    },
    draftsCols: {
      title: "Title",
      instrument: "Instrument",
      plan: "Plan",
      sizing: "Sizing",
      action: "Action",
    },
    historyCols: {
      instrument: "Instrument",
      sideStatus: "Side / Status",
      entry: "Entry",
      finalSl: "Final SL",
      realizedPnl: "Realized PnL",
      feesFunding: "Fees / Funding",
      compliance: "Compliance",
      closed: "Closed",
    },
    custodyAlgoPlusCore: "Exchange Algo + Core",
    custodyCoreDual: "Core Dual Guard",
    custodyCoreTarget: (index) => `Core Target #${index}`,
    orderTypeHardStop: "Hard Stop (Stop Market)",
    orderTypeTakeProfit: "Take Profit",
    reduceOnlySuffix: " (reduce-only)",
  },
  executionRoundUi: {
    qtyLabel: "Qty",
    peakLabel: "Peak",
    entryLabel: "Entry",
    slLabel: "SL",
    realizedLabel: "Realized",
    unrealizedLabel: "Unrealized",
    feesLabel: "Fees",
    fundingLabel: "Funding",
    postingsCount: (count) => `${count} postings`,
    plannedLabel: "Planned",
    actualLabel: "Actual",
    leakageLabel: "Leakage",
    netLabel: "Net",
    ticketDraftTitle: (dirLabel, instrumentId, rUnit) =>
      `${dirLabel} ${instrumentId} (${rUnit}% R)`,
    ticketDraftRationale: "Created from Execution Sizing Ticket",
  },
  tradePlanPreview: {
    marketPrice: "Market",
    slLabel: "SL",
    tpLabel: "TP",
    noTp: "No TP",
    sizingLabel: "Sizing",
  },
  strategyLabUi: {
    errApiUnavailable: "Backtest API unavailable",
    errInvalidDate: "Invalid start/end date (expected YYYY-MM-DD)",
    errDateOrder: "End date must be on or after start date",
    equityPnlLabel: "Equity / PnL",
    winRateMaxDdLabel: "Win Rate / MaxDD",
    winLossShort: (wins, losses) => `${wins}W/${losses}L`,
    ddShortLabel: "DD",
    expRPfLabel: "ExpR / PF",
    pfShortLabel: "PF",
    residualShortLabel: "Res",
    defaultPluginOption: "Default / Condition Plan",
    waterfallBreakdown: {
      gross: "Gross",
      latency: "Latency",
      slippage: "Slippage",
      fees: "Fees",
      funding: "Funding",
      liq: "Liq",
      net: "Net",
      residual: "Residual",
    },
    tradesCols: {
      round: "Round",
      side: "Side",
      qty: "Qty",
      entryExit: "Entry → Exit",
      reason: "Reason",
      mfeMae: "MFE / MAE",
      feesSlip: "Fees / Slip",
      netPnlR: "Net PnL (R)",
      chart: "Chart",
    },
    splitsCols: {
      split: "Split",
      window: "Window",
      returnPct: "Return %",
      sharpe: "Sharpe",
      rounds: "Rounds",
    },
    splitNames: {
      train: "Train",
      validation: "Validation",
      oos: "OOS",
      holdout: "Holdout",
    },
    sensitivityCols: {
      neighbor: "Neighbor",
      perturbPct: "Perturb %",
      netReturnPct: "Net Return %",
      sharpe: "Sharpe",
    },
    flatnessBadge: (score) => `Flatness: ${score}`,
  },
  researchBacktestMetrics: {
    cagr: "CAGR",
    maxDd: "MaxDD",
    sharpe: "Sharpe",
    sortino: "Sortino",
    calmar: "Calmar",
    pf: "PF",
    expR: "ExpR",
    win: "Win",
    flatness: "Flatness",
    lookAhead: "LookAhead",
  },
};

const TIMEFRAME_TOOLTIPS_ZH: Readonly<Record<Timeframe, string>> = {
  "1m": "1 分钟 (1m)",
  "3m": "3 分钟 (3m)",
  "5m": "5 分钟 (5m)",
  "15m": "15 分钟 (15m)",
  "30m": "30 分钟 (30m)",
  "1h": "1 小时 (1h)",
  "2h": "2 小时 (2h)",
  "4h": "4 小时 (4h)",
  "6h": "6 小时 (6h)",
  "8h": "8 小时 (8h)",
  "12h": "12 小时 (12h)",
  "1d": "1 日 (1d)",
  "3d": "3 日 (3d)",
  "1w": "1 周 (1w)",
  "1M": "1 月 (1M)",
};

const TIMEFRAME_TOOLTIPS_EN: Readonly<Record<Timeframe, string>> = {
  "1m": "1 minute (1m)",
  "3m": "3 minutes (3m)",
  "5m": "5 minutes (5m)",
  "15m": "15 minutes (15m)",
  "30m": "30 minutes (30m)",
  "1h": "1 hour (1h)",
  "2h": "2 hours (2h)",
  "4h": "4 hours (4h)",
  "6h": "6 hours (6h)",
  "8h": "8 hours (8h)",
  "12h": "12 hours (12h)",
  "1d": "1 day (1d)",
  "3d": "3 days (3d)",
  "1w": "1 week (1w)",
  "1M": "1 month (1M)",
};

export const PLUGIN_NAME_ZH: Readonly<Record<string, string>> = {
  "indicator.orderflow-cvd": "CVD 主动买卖量与累计成交量差",
  "indicator.perp-derivatives": "永续衍生品异动信号 (OI / 费率)",
  "market-data.oi": "OI 持仓量 (USDT)",
  "market-data.rates": "基差 / 资金费率 (bps)",
  "market-data.ratio": "大户多空比",
  "structure.swing-key-level": "波段高低关键位",
  "structure.bos-choch": "BOS / CHoCH 结构破坏与趋势转换",
  "structure.confluence-band": "MTF 多周期共振带",
  "structure.fvg": "FVG 公允价值缺口",
  "structure.liquidation-clusters": "预估爆仓清算密集区",
  "signal.structure-touch": "结构触及与突破信号",
  "signal.bos-pullback": "BOS 回踩信号",
  "signal.pa-pullback": "均线回调 H1/H2 (L1/L2) 信号",
  "structure.nison-zones": "长实体支撑阻力与窗口 (Nison)",
  "signal.candlestick-patterns": "蜡烛反转形态 (Nison)",
  "signal.record-sessions": "迭创新高/新低 (酒田骨架)",
  "indicator.three-line-break": "三线反向突破状态",
  "indicator.renko-state": "砖形图状态 (Renko)",
  "indicator.kagi-state": "钥匙图状态 (Kagi)",
  "indicator.market-regime": "市场状态与突破延续率（BFTR）",
  "classic.bar-overlap-efficiency": "K 线重叠度与推进效率",
  "structure.trading-range": "二次测试箱体与中线",
  "signal.liquidity-sweep": "流动性扫损回收 (2B / 假突破)",
  "structure.auto-trendlines": "自动趋势线与平行通道",
  "structure.auto-fibonacci": "自动斐波那契与黄金口袋",
};

const PLUGIN_KIND_ZH: Readonly<Record<string, string>> = {
  indicator: "指标",
  structure: "市场结构",
  signal: "信号",
};

const PLUGIN_PARAM_LABEL_ZH: Readonly<Record<string, string>> = {
  period: "周期",
  fastPeriod: "快线周期",
  slowPeriod: "慢线周期",
  signalPeriod: "信号线周期",
  resetMode: "重置模式",
  confirmBars: "两侧确认 K 线数",
  showFollowThrough: "突破后 3 根跟随",
  maxPullbackBars: "最大回踩 K 线数",
  oversold: "超卖阈值",
  overbought: "超买阈值",
  maxLevels: "最大关键位数",
  maxEvents: "最大事件数",
  timeframeGroup: "周期组合",
  clusterTolerancePct: "聚类容差 %",
  minTimeframes: "最少共振周期数",
  maxBands: "最大共振带数",
  minGapPct: "最小缺口幅度 %",
  onlyUnfilled: "仅显示未回补",
  tolerancePct: "容差幅度 %",
  anchorBars: "锚定回看窗口",
  showDelta: "显示单根净主动 Delta",
  metric: "显示指标维度",
  lookbackBars: "爆仓参考回看 K 线数",
  bandWidthPct: "清算带半宽 %",
  maxClustersPerSide: "每侧最多显示区域",
  include100x: "包含 100x 杠杆",
  include50x: "包含 50x 杠杆",
  include25x: "包含 25x 杠杆",
  include10x: "包含 10x 杠杆",
  minPersistenceMinutes: "最小持续分钟数",
  wallMatchTolerancePct: "挂单墙价格容差 %",
  wallZoneBandPct: "挂单墙区间厚度 %",
  spreadAlertBps: "价差预警阈值 (bps)",
  depthDropPct: "深度骤降阈值 %",
  minMarkerNotional: "主图标记阈值 ($)",
  cascadeBarNotional: "连环强平K线阈值 ($)",
  binWidthPct: "分箱宽度 %",
  mmr: "维持保证金率",
  marketMode: "市场口径",
  enableLongBodyZones: "启用长实体 50% 支撑阻力带",
  enableWindows: "启用窗口 / 三窗口",
  bodyLookback: "实体基准回看根数",
  longBodyMult: "长实体倍数阈值",
  minBodyRangeRatio: "最小实体/振幅比",
  minAtrMult: "最小实体/ATR 倍数",
  atrLength: "ATR 过滤周期",
  minWindowPct: "最小窗口缺口 %",
  onlyActive: "仅显示尚未核销区间",
  maxActiveZones: "最多保留活跃区间数",
  threshold: "极值警示起点",
  maxThreshold: "极值警示上限",
  maxSidewaysBars: "容许横盘柱数",
  resetPullbackAtrMult: "回撤重置 ATR 倍数",
  requireTrend: "前置趋势过滤",
  emitCandidateSignals: "显示待确认候选信号",
  emitPatternLevels: "绘制形态止损临界线",
  enableSinglePatterns: "单根形态",
  enableDoublePatterns: "双根形态",
  enableTriplePatterns: "三根形态",
  enableVolumeSpinningTop: "放量纺锤线",
  enableGapOnlyPatterns: "跳空专属形态",
  gapTolerancePct: "连续盘跳空容差 %",
  trendEmaLength: "趋势均线周期 (EMA)",
  trendLookback: "趋势区间回看根数",
  volumeLookback: "成交量基准回看根数",
  highVolumeMult: "放量倍数门槛",
  breakLines: "反向突破线数 (N)",
  extremeStreak: "同色柱极值警戒",
  requireConfirmLine: "转向后再等 1 根确认",
  brickMode: "砖高计算模式",
  brickPct: "百分比砖高 %",
  atrMult: "ATR 倍数",
  brickFixed: "固定点数砖高",
  reversalMode: "转向值模式",
  reversalPct: "百分比转向值 %",
  reversalFixed: "固定点数转向值",
  breakoutLevel: "粗细突破级别 (1~3 级)",
  extremePivotCount: "连续抬高肩/下沉腰警戒",
  minTouchesPerSide: "每侧最少触碰次数",
  minRangePct: "最小箱体高度 %",
  maxBreakPct: "破位容差 %",
  maxRanges: "最多保留箱体数",
  maxReclaimBars: "最大收回 K 线数",
  maxBreakAtrMult: "最大允许破位 (ATR 倍数)",
  chochWindowBars: "CHoCH 确认窗口 K 线数",
  requireChochOnly: "仅限逆势 CHoCH 反转",
  erLength: "推进效率周期 (ER)",
  overlapLength: "K 线重叠统计期",
  chopLength: "混沌震荡指数期 (CHOP)",
  adxLength: "趋向指数周期 (ADX)",
  atrShort: "短期 ATR 窗口",
  atrLong: "长期 ATR 基准窗口",
  bftrSwingConfirm: "BFTR 摆动确认 K 线数",
  bftrHorizon: "突破延续观察窗",
  bftrWindow: "BFTR 滚动统计样本数",
  confirmPersist: "状态切换迟滞确认数",
  engine: "计算引擎",
  envelopeLookbackBars: "滚动包络回看 K 线数",
  swingLeft: "左侧摆动 K 线数",
  swingRight: "右侧确认 K 线数",
  fitMode: "贴合口径",
  priceScaleMode: "价格坐标模式",
  islandAtrMult: "跳空隔离阈值 (ATR 倍数)",
  toleranceAtrMult: "触及容差 (ATR 倍数)",
  toleranceBps: "触及容差 (bps)",
  maxTrendlines: "最多保留趋势线数",
  enableChannels: "启用平行通道检测",
  clusterSlopeTol: "聚类斜率容差",
  clusterPriceTolPct: "聚类当前价容差 %",
  minSwingAtrMult: "最小波段幅度 (ATR 倍数)",
  direction: "主波段方向",
  enableExtensions: "启用斐波那契延伸目标",
  goldenPocketMode: "黄金口袋区间模式",
  touchToleranceBps: "触及容差 (bps)",
  resetWindowBars: "重置窗口 K 线数",
  oiSurgePct: "持仓量激增阈值 (%)",
  fundingExtremeBps: "资金费率极端阈值 (bps)",
};

const PLUGIN_SERIES_LABEL_ZH: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "indicator.orderflow-cvd": {
    delta: "净主动成交差 (Delta)",
    cvd: "累计成交量差 (CVD)",
  },
  "indicator.perp-derivatives": {
    openInterestUsd: "持仓量 (USDT)",
    basisBps: "基差 (bps)",
    fundingBps: "资金费率 (bps)",
    topTraderLsRatio: "大户多空比",
  },
  "market-data.oi": {
    openInterestUsd: "持仓量 (USDT)",
  },
  "market-data.rates": {
    basisBps: "基差 (bps)",
    fundingBps: "资金费率 (bps)",
  },
  "market-data.ratio": {
    topTraderLsRatio: "大户多空比",
  },
  "signal.record-sessions": {
    recordHighCount: "连创新高计数",
    recordLowCount: "连创新低计数",
  },
  "indicator.three-line-break": {
    tlbTrend: "三线突破方向 (+1/-1)",
    tlbStreak: "三线连续同色柱数",
    tlbReversalLevel: "三线反转临界线",
  },
  "indicator.renko-state": {
    renkoTrend: "砖形图方向 (+1/-1)",
    renkoStreak: "连续同向砖数",
    renkoReversalLevel: "砖形图翻转触发线",
  },
  "indicator.kagi-state": {
    kagiState: "钥匙图粗阳/细阴 (+1/-1)",
    kagiPivotTrendCount: "抬高肩/下沉腰计数",
    kagiYangYinRatio: "阳/阴线段长度比",
  },
  "indicator.market-regime": {
    regimeCode: "市场状态编码 (+2 强趋势 ~ -2 锯齿)",
    bftr: "突破延续率 (BFTR 0..1)",
    cleanScore: "盘面流畅度综合分 (0..1)",
    volRatio: "短/长波动率比（ATR）",
  },
};

const PLUGIN_SUBPANE_GROUP_TITLE_ZH: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  "indicator.perp-derivatives": {
    oi: "OI 持仓量 (USDT)",
    rates: "基差 / 资金费率 (bps)",
    ratio: "大户多空比",
  },
};

const PLUGIN_SUBPANE_GROUP_TITLE_EN: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  "indicator.perp-derivatives": {
    oi: "Open Interest (USDT)",
    rates: "Basis / Funding (bps)",
    ratio: "Top Trader L/S Ratio",
  },
};

export function resolveInitialLocale(explicitLocale?: WorkbenchLocale): WorkbenchLocale {
  if (explicitLocale === "zh-CN" || explicitLocale === "en") {
    return explicitLocale;
  }
  try {
    const stored = globalThis.window?.localStorage?.getItem(LOCALE_STORAGE_KEY);
    if (stored === "zh-CN" || stored === "en") {
      return stored;
    }
  } catch {
    // Ignore storage access restrictions
  }
  return "zh-CN";
}

export function persistLocalePreference(locale: WorkbenchLocale): void {
  try {
    globalThis.window?.localStorage?.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore storage access restrictions
  }
}

export function syncDocumentLocale(locale: WorkbenchLocale, title: string): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = locale;
  document.title = title;
}

export function getWorkbenchMessages(locale: WorkbenchLocale): WorkbenchMessages {
  return locale === "zh-CN" ? ZH_CN_MESSAGES : EN_MESSAGES;
}

export const PLUGIN_NAME_EN: Readonly<Record<string, string>> = {
  "indicator.orderflow-cvd": "Orderflow Delta & CVD",
  "indicator.perp-derivatives": "Perp Derivatives Signals (OI / Funding)",
  "market-data.oi": "Open Interest (USDT)",
  "market-data.rates": "Basis / Funding (bps)",
  "market-data.ratio": "Top Trader L/S Ratio",
  "structure.swing-key-level": "Swing Key Levels",
  "structure.bos-choch": "BOS / CHoCH",
  "structure.confluence-band": "MTF Confluence Bands",
  "structure.fvg": "Fair Value Gap (FVG)",
  "structure.liquidation-clusters": "Estimated Liquidation Clusters",
  "signal.structure-touch": "Structure Touch & Breakout Signals",
  "signal.bos-pullback": "BOS Pullback Signals",
  "signal.pa-pullback": "PA EMA20 Pullback (H1/H2 & L1/L2)",
  "structure.nison-zones": "Nison Long-Body Zones & Windows",
  "signal.candlestick-patterns": "Nison Candlestick Patterns",
  "signal.record-sessions": "Record Sessions (Sakata Count)",
  "indicator.three-line-break": "Three-Line Break State",
  "indicator.renko-state": "Renko State",
  "indicator.kagi-state": "Kagi State",
  "indicator.market-regime": "Market Regime & BFTR",
  "classic.bar-overlap-efficiency": "Bar Overlap & Push Efficiency",
  "structure.trading-range": "Trading Range (Double-Test Box)",
  "signal.liquidity-sweep": "Liquidity Sweep Reclaim & CHoCH",
  "structure.auto-trendlines": "Auto Trendlines & Channels",
  "structure.auto-fibonacci": "Auto Fibonacci Retracement & Extensions",
};

function kebabToCamel(value: string): string {
  return value.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

let cachedVelaTitleToId: Map<string, string> | null = null;
function getVelaTitleToIndicatorId(): Map<string, string> {
  if (cachedVelaTitleToId) return cachedVelaTitleToId;
  const map = new Map<string, string>();
  const enMsgs = enVelaLocale.messages as Readonly<Record<string, string>>;
  for (const [key, val] of Object.entries(enMsgs)) {
    const m = /^indicator\.([A-Za-z0-9]+)\.title$/.exec(key);
    if (m && typeof val === "string") {
      map.set(val, m[1]!);
      map.set(val.toLowerCase(), m[1]!);
    }
  }
  cachedVelaTitleToId = map;
  return map;
}

function resolveVelaIndicatorId(
  pluginId: string | undefined,
  fallbackDisplayName?: string,
): string | null {
  const enMsgs = enVelaLocale.messages as Readonly<Record<string, string>>;
  if (pluginId && pluginId.startsWith("classic.")) {
    const camel = kebabToCamel(pluginId.slice("classic.".length));
    if (`indicator.${camel}.title` in enMsgs) {
      return camel;
    }
  }
  if (fallbackDisplayName) {
    const byTitle = getVelaTitleToIndicatorId();
    return byTitle.get(fallbackDisplayName) ?? byTitle.get(fallbackDisplayName.toLowerCase()) ?? null;
  }
  return null;
}

export function localizePluginDisplayName(
  locale: WorkbenchLocale,
  pluginId: string,
  fallbackDisplayName: string,
): string {
  if (locale === "en") {
    if (
      fallbackDisplayName === pluginId ||
      pluginId.startsWith("market-data.") ||
      RAW_MARKET_DATA_PLUGIN_IDS.has(pluginId)
    ) {
      return PLUGIN_NAME_EN[pluginId] ?? fallbackDisplayName;
    }
    return fallbackDisplayName;
  }
  const explicit = PLUGIN_NAME_ZH[pluginId];
  if (explicit) return explicit;
  if (pluginId.startsWith("classic.")) {
    const velaId = resolveVelaIndicatorId(pluginId, fallbackDisplayName);
    if (velaId) {
      const zhMsgs = zhHansVelaLocale.messages as Readonly<Record<string, string>>;
      const translated = zhMsgs[`indicator.${velaId}.title`];
      if (translated) return translated;
    }
  }
  return fallbackDisplayName;
}

const PLUGIN_SIGNAL_LABEL_ZH: Readonly<Record<string, string>> = {
  trendline_breakout_bullish: "趋势线向上突破",
  trendline_breakout_bearish: "趋势线向下跌破",
  trendline_touch_support: "回踩支撑趋势线",
  trendline_touch_resistance: "触及阻力趋势线",
  channel_breakout_bullish: "平行通道上轨突破",
  channel_breakout_bearish: "平行通道下轨跌破",
  fib_golden_pocket_touch_bullish: "看涨黄金口袋触及企稳",
  fib_golden_pocket_touch_bearish: "看跌黄金口袋触及受阻",
  fib_level_bounce_bullish: "斐波那契回撤支撑反弹",
  fib_level_bounce_bearish: "斐波那契回撤阻力回落",
  fib_extension_reached_bullish: "达成多头斐波那契延伸目标",
  fib_extension_reached_bearish: "达成空头斐波那契延伸目标",
  kagi_yang_buy: "卡吉转阳买入",
  kagi_yin_sell: "卡吉转阴卖出",
  kagi_multi_level_breakout_bullish: "卡吉多级向上突破买入",
  kagi_multi_level_breakout_bearish: "卡吉多级向下跌破卖出",
  kagi_midpoint_hold_buy: "卡吉中点承接买入",
  kagi_midpoint_hold_sell: "卡吉中点受阻卖出",
  kagi_double_window_bottom_bullish: "卡吉双窗口看涨底部",
  kagi_double_window_top_bearish: "卡吉双窗口看跌顶部",
  kagi_extreme_shoulders_overbought: "卡吉连续抬高肩超买警示",
  kagi_extreme_waists_oversold: "卡吉连续下沉腰超卖警示",
  regime_trend_expansion: "市场状态切换为趋势扩张 (+2)",
  regime_trend_moderate: "市场状态切换为温和趋势 (+1)",
  regime_wide_range: "市场状态切换为宽幅震荡 (0)",
  regime_whipsaw_chop: "市场状态切换为双向扫盘 (-2)",
  regime_compression: "市场状态切换为波动率收敛 (-1)",
  regime_bftr_low: "突破延续率跌破 0.38",
  regime_bftr_healthy: "突破延续率回升至 0.45 以上",
  oi_breakout_long: "持仓量激增看多突破",
  oi_breakout_short: "持仓量激增看空突破",
  crowded_funding_warning: "资金费率拥挤警示",
  renko_white_brick_buy: "砖形图转阳买入",
  renko_black_brick_sell: "砖形图转阴卖出",
  tlb_turn_bullish: "三线反转看涨转白",
  tlb_turn_bearish: "三线反转看跌转黑",
  tlb_black_shoe_white_suit_neck_buy: "黑鞋白衣过颈买入",
  tlb_neck_black_suit_black_shoe_sell: "破颈黑衣黑鞋卖出",
  tlb_extreme_overbought: "三线反转连续阳柱极值超买",
  tlb_extreme_oversold: "三线反转连续阴柱极值超卖",
  bos_pullback_bullish: "看涨结构突破回踩",
  bos_pullback_bearish: "看跌结构突破回踩",
  spinning_top_accumulation: "纺锤线吸筹",
  spinning_top_distribution: "纺锤线派发",
  hammer_bullish: "锤子线",
  hanging_man_candidate: "上吊线（待确认）",
  hanging_man_confirmed_bearish: "上吊线（已确认）",
  shooting_star_bearish: "流星线",
  gravestone_doji_bearish: "墓碑十字星",
  high_wave_caution: "风高浪大 / 长腿十字星",
  doji_caution: "十字星警示（待确认）",
  dark_cloud_cover_bearish: "乌云盖顶",
  piercing_bullish: "刺透形态",
  bullish_engulfing: "看涨吞没",
  bearish_engulfing: "看跌吞没",
  last_engulfing_bottom_candidate: "末位吞没底（待确认）",
  last_engulfing_bottom_confirmed_bullish: "末位吞没底（已确认）",
  last_engulfing_top_candidate: "末位吞没顶（待确认）",
  last_engulfing_top_confirmed_bearish: "末位吞没顶（已确认）",
  harami_bullish_candidate: "看涨孕线（待确认）",
  harami_bearish_candidate: "看跌孕线（待确认）",
  morning_star_bullish: "启明之星",
  morning_doji_star_bullish: "十字启明星",
  abandoned_baby_bullish: "看涨弃婴",
  evening_star_bearish: "黄昏之星",
  evening_doji_star_bearish: "十字黄昏星",
  collapsing_doji_star_bearish: "坍塌十字星",
  opening_vs_prev_mid_bullish: "开盘高于前阴中点",
  opening_vs_prev_mid_bearish: "开盘低于前阳中点",
  two_black_gapping_bearish: "双黑跳空",
  gapping_doji_candidate: "跳空十字星（待确认）",
  gapping_doji_confirmed_bullish: "向上跳空十字星（已确认）",
  gapping_doji_confirmed_bearish: "向下跳空十字星（已确认）",
  sweep_reclaim: "流动性扫损收回（唤醒）",
  sweep_choch_bullish: "看涨扫损并结构反转",
  sweep_choch_bearish: "看跌扫损并结构反转",
  record_highs_extreme: "连创新高极值 (8-10)",
  record_lows_extreme: "连创新低极值 (8-10)",
  structure_break_up: "结构向上突破",
  structure_touch_resistance: "触及阻力结构",
  structure_break_down: "结构向下跌破",
  structure_touch_support: "触及支撑结构",
  fvg_break_bearish: "FVG 向下跌破",
  fvg_touch_bullish: "回踩看涨 FVG",
  fvg_break_bullish: "FVG 向上突破",
  fvg_touch_bearish: "反抽看跌 FVG",
  bos_bullish: "看涨 BOS",
  bos_bearish: "看跌 BOS",
  choch_bullish: "看涨 CHoCH",
  choch_bearish: "看跌 CHoCH",
  long_body_zone_broken_bearish: "长阳实体区间被跌破",
  long_body_zone_broken_bullish: "长阴实体区间被突破",
  window_confirmed_3bar_bullish: "向上跳空窗口 3 根确认",
  window_confirmed_3bar_bearish: "向下跳空窗口 3 根确认",
  three_windows_overbought: "三升窗口超买",
  three_windows_oversold: "三降窗口超卖",
  window_closed_reversal_bullish: "下降窗口回补转多",
  window_closed_reversal_bearish: "上升窗口回补转空",
};

const PLUGIN_SIGNAL_LABEL_EN: Readonly<Record<string, string>> = {
  trendline_breakout_bullish: "Bullish Trendline Breakout",
  trendline_breakout_bearish: "Bearish Trendline Breakdown",
  trendline_touch_support: "Support Trendline Touch",
  trendline_touch_resistance: "Resistance Trendline Touch",
  channel_breakout_bullish: "Bullish Channel Breakout",
  channel_breakout_bearish: "Bearish Channel Breakdown",
  fib_golden_pocket_touch_bullish: "Bullish Golden Pocket Touch",
  fib_golden_pocket_touch_bearish: "Bearish Golden Pocket Touch",
  fib_level_bounce_bullish: "Bullish Fib Retracement Bounce",
  fib_level_bounce_bearish: "Bearish Fib Retracement Rejection",
  fib_extension_reached_bullish: "Bullish Fib Extension Reached",
  fib_extension_reached_bearish: "Bearish Fib Extension Reached",
  kagi_yang_buy: "Kagi Turn Yang (Buy)",
  kagi_yin_sell: "Kagi Turn Yin (Sell)",
  kagi_multi_level_breakout_bullish: "Kagi Multi-Level Breakout Buy",
  kagi_multi_level_breakout_bearish: "Kagi Multi-Level Breakout Sell",
  kagi_midpoint_hold_buy: "Kagi Midpoint Hold Buy",
  kagi_midpoint_hold_sell: "Kagi Midpoint Hold Sell",
  kagi_double_window_bottom_bullish: "Kagi Double Window Bottom",
  kagi_double_window_top_bearish: "Kagi Double Window Top",
  kagi_extreme_shoulders_overbought: "Kagi Rising Shoulders Extreme",
  kagi_extreme_waists_oversold: "Kagi Falling Waists Extreme",
  regime_trend_expansion: "Regime -> Trend Expansion (+2)",
  regime_trend_moderate: "Regime -> Moderate Trend (+1)",
  regime_wide_range: "Regime -> Wide Range (0)",
  regime_whipsaw_chop: "Regime -> Whipsaw Chop (-2)",
  regime_compression: "Regime -> Volatility Compression (-1)",
  regime_bftr_low: "BFTR Dropped Below 0.38",
  regime_bftr_healthy: "BFTR Recovered >= 0.45",
  oi_breakout_long: "OI Surge Bullish Breakout",
  oi_breakout_short: "OI Surge Bearish Breakout",
  crowded_funding_warning: "Crowded Funding Warning",
  renko_white_brick_buy: "Renko White Brick Flip (Buy)",
  renko_black_brick_sell: "Renko Black Brick Flip (Sell)",
  tlb_turn_bullish: "TLB Turn Bullish (White)",
  tlb_turn_bearish: "TLB Turn Bearish (Black)",
  tlb_black_shoe_white_suit_neck_buy: "Black Shoe + White Suit + Neck",
  tlb_neck_black_suit_black_shoe_sell: "Neck + Black Suit + Black Shoe",
  tlb_extreme_overbought: "TLB Extreme White Streak",
  tlb_extreme_oversold: "TLB Extreme Black Streak",
  bos_pullback_bullish: "Bullish BOS Pullback",
  bos_pullback_bearish: "Bearish BOS Pullback",
  spinning_top_accumulation: "Spinning Top Accumulation",
  spinning_top_distribution: "Spinning Top Distribution",
  hammer_bullish: "Hammer",
  hanging_man_candidate: "Hanging Man (Candidate)",
  hanging_man_confirmed_bearish: "Hanging Man (Confirmed)",
  shooting_star_bearish: "Shooting Star",
  gravestone_doji_bearish: "Gravestone Doji",
  high_wave_caution: "High Wave / Long-Legged Doji",
  doji_caution: "Doji Caution (Candidate)",
  dark_cloud_cover_bearish: "Dark Cloud Cover",
  piercing_bullish: "Piercing Pattern",
  bullish_engulfing: "Bullish Engulfing",
  bearish_engulfing: "Bearish Engulfing",
  last_engulfing_bottom_candidate: "Last Engulfing Bottom (Candidate)",
  last_engulfing_bottom_confirmed_bullish: "Last Engulfing Bottom (Confirmed)",
  last_engulfing_top_candidate: "Last Engulfing Top (Candidate)",
  last_engulfing_top_confirmed_bearish: "Last Engulfing Top (Confirmed)",
  harami_bullish_candidate: "Bullish Harami (Candidate)",
  harami_bearish_candidate: "Bearish Harami (Candidate)",
  morning_star_bullish: "Morning Star",
  morning_doji_star_bullish: "Morning Doji Star",
  abandoned_baby_bullish: "Bullish Abandoned Baby",
  evening_star_bearish: "Evening Star",
  evening_doji_star_bearish: "Evening Doji Star",
  collapsing_doji_star_bearish: "Collapsing Doji Star",
  opening_vs_prev_mid_bullish: "Open Above Prior Black Midpoint",
  opening_vs_prev_mid_bearish: "Open Below Prior White Midpoint",
  two_black_gapping_bearish: "Two Black Gapping",
  gapping_doji_candidate: "Gapping Doji (Candidate)",
  gapping_doji_confirmed_bullish: "Upward Gapping Doji (Confirmed)",
  gapping_doji_confirmed_bearish: "Downward Gapping Doji (Confirmed)",
  sweep_reclaim: "Sweep Reclaim (Wake-up)",
  sweep_choch_bullish: "Bullish Sweep + CHoCH",
  sweep_choch_bearish: "Bearish Sweep + CHoCH",
  record_highs_extreme: "Record Highs Extreme (8-10)",
  record_lows_extreme: "Record Lows Extreme (8-10)",
  structure_break_up: "Structure Break Up",
  structure_touch_resistance: "Structure Touch Resistance",
  structure_break_down: "Structure Break Down",
  structure_touch_support: "Structure Touch Support",
  fvg_break_bearish: "FVG Break Bearish",
  fvg_touch_bullish: "FVG Touch Bullish",
  fvg_break_bullish: "FVG Break Bullish",
  fvg_touch_bearish: "FVG Touch Bearish",
  bos_bullish: "Bullish BOS",
  bos_bearish: "Bearish BOS",
  choch_bullish: "Bullish CHoCH",
  choch_bearish: "Bearish CHoCH",
  long_body_zone_broken_bearish: "Long White Zone Broken",
  long_body_zone_broken_bullish: "Long Black Zone Broken",
  window_confirmed_3bar_bullish: "Rising Window 3-Bar Confirmed",
  window_confirmed_3bar_bearish: "Falling Window 3-Bar Confirmed",
  three_windows_overbought: "Three Rising Windows Overbought",
  three_windows_oversold: "Three Falling Windows Oversold",
  window_closed_reversal_bullish: "Falling Window Closed Bullish",
  window_closed_reversal_bearish: "Rising Window Closed Bearish",
};

export function localizePluginSignalLabel(
  locale: WorkbenchLocale,
  signalName: string,
  fallbackLabel?: string,
): string {
  const table = locale === "zh-CN" ? PLUGIN_SIGNAL_LABEL_ZH : PLUGIN_SIGNAL_LABEL_EN;
  return table[signalName] ?? fallbackLabel ?? signalName;
}

const PLUGIN_KIND_EN: Readonly<Record<string, string>> = {
  indicator: "Indicator",
  structure: "Structure",
  signal: "Signal",
};

export function localizePluginKind(locale: WorkbenchLocale, kind: string): string {
  if (locale === "en") return PLUGIN_KIND_EN[kind] ?? kind;
  return PLUGIN_KIND_ZH[kind] ?? kind;
}

export function localizePluginParamLabel(
  locale: WorkbenchLocale,
  paramKey: string,
  fallbackLabel?: string,
  pluginId?: string,
): string {
  if (locale === "en") return fallbackLabel ?? paramKey;
  const explicit = PLUGIN_PARAM_LABEL_ZH[paramKey];
  if (explicit) return explicit;
  const zhMsgs = zhHansVelaLocale.messages as Readonly<Record<string, string>>;
  if (pluginId && pluginId.startsWith("classic.")) {
    const velaId = resolveVelaIndicatorId(pluginId);
    if (velaId) {
      const candidate = zhMsgs[`indicator.${velaId}.${paramKey}`];
      if (candidate) return candidate;
    }
  }
  const commonCandidate =
    zhMsgs[`indicator.common.${paramKey}`] ?? zhMsgs[`indicator.option.${paramKey}`];
  if (commonCandidate) return commonCandidate;
  return fallbackLabel ?? paramKey;
}

const PLUGIN_PARAM_OPTION_ZH: Readonly<Record<string, string>> = {
  close: "收盘价",
  open: "开盘价",
  high: "最高价",
  low: "最低价",
  hl2: "高低中价 (HL2)",
  hlc3: "典型价 (HLC3)",
  ohlc4: "均价 (OHLC4)",
  volume: "成交量",
  bullish: "看涨",
  bearish: "看跌",
  both: "双向",
  all: "全部",
  auto: "自动",
  fixed: "固定值",
  percent: "百分比",
  atr: "ATR 倍数",
  ticks: "跳动点",
  points: "点数",
  linear: "线性",
  log: "对数",
  perp: "永续",
  spot: "现货",
  session: "交易时段",
  daily: "每日",
  weekly: "每周",
  monthly: "每月",
  none: "无",
  off: "关",
  on: "开",
  true: "是",
  false: "否",
  oi: "持仓量",
  rates: "费率与基差",
  ratio: "多空比",
};

export function localizePluginParamOption(
  locale: WorkbenchLocale,
  value: string,
): string {
  if (locale !== "zh-CN") return value;
  const direct = PLUGIN_PARAM_OPTION_ZH[value];
  if (direct) return direct;
  const lower = PLUGIN_PARAM_OPTION_ZH[value.toLowerCase()];
  if (lower) return lower;
  const zhMsgs = zhHansVelaLocale.messages as Readonly<Record<string, string>>;
  const velaOpt = zhMsgs[`indicator.option.${value}`] ?? zhMsgs[`indicator.option.${value.toLowerCase()}`];
  if (velaOpt) return velaOpt;
  return value;
}

export function localizePluginSeriesLabel(
  locale: WorkbenchLocale,
  pluginId: string,
  field: string,
  fallbackLabel?: string,
): string {
  if (locale === "en") return fallbackLabel ?? field;
  const explicit = PLUGIN_SERIES_LABEL_ZH[pluginId]?.[field];
  if (explicit) return explicit;
  if (pluginId.startsWith("classic.")) {
    const velaId = resolveVelaIndicatorId(pluginId);
    if (velaId) {
      const zhMsgs = zhHansVelaLocale.messages as Readonly<Record<string, string>>;
      const candidate = zhMsgs[`indicator.${velaId}.plot.${field}`];
      if (candidate) return candidate;
    }
  }
  return fallbackLabel ?? field;
}

export function localizePluginSubpaneTitle(
  locale: WorkbenchLocale,
  pluginId: string,
  subpaneGroup: string | undefined,
  fallbackDisplayName: string,
): string {
  if (!subpaneGroup) {
    return localizePluginDisplayName(locale, pluginId, fallbackDisplayName);
  }
  const table =
    locale === "en" ? PLUGIN_SUBPANE_GROUP_TITLE_EN : PLUGIN_SUBPANE_GROUP_TITLE_ZH;
  return (
    table[pluginId]?.[subpaneGroup] ??
    `${localizePluginDisplayName(locale, pluginId, fallbackDisplayName)} (${subpaneGroup})`
  );
}

export function formatLocalizedDraftPayloadSummary(
  draft: ProposalDraft,
  locale: WorkbenchLocale,
): string {
  const payload = draft.payload as Record<string, unknown>;
  const t = getWorkbenchMessages(locale);

  if (draft.kind === "chart_overlay" && typeof payload.kind === "string") {
    const kindLabel =
      (t.overlayKinds as Record<string, string>)[payload.kind] ?? payload.kind;
    if (payload.kind === "key_level" && typeof payload.price === "string") {
      return locale === "zh-CN"
        ? `几何图元：${kindLabel} @ ${payload.price}`
        : `Geometry: ${kindLabel} @ ${payload.price}`;
    }
    if (
      (payload.kind === "zone" || payload.kind === "confluence_band") &&
      typeof payload.lowerPrice === "string" &&
      typeof payload.upperPrice === "string"
    ) {
      return locale === "zh-CN"
        ? `几何图元：${kindLabel} [${payload.lowerPrice} – ${payload.upperPrice}]`
        : `Geometry: ${kindLabel} [${payload.lowerPrice} – ${payload.upperPrice}]`;
    }
    return locale === "zh-CN" ? `几何图元：${kindLabel}` : `Geometry: ${kindLabel}`;
  }

  if (draft.kind === "trade_plan") {
    const direction =
      payload.direction === "long"
        ? t.tradeDirections.long
        : payload.direction === "short"
          ? t.tradeDirections.short
          : String(payload.direction ?? "");
    const entryType =
      typeof payload.entryType === "string"
        ? (t.benchmarkUi.agentReplay.entryTypes as Readonly<Record<string, string>>)[
            payload.entryType
          ] ?? payload.entryType
        : "";
    const entryPrice =
      typeof payload.entryPrice === "string"
        ? payload.entryPrice
        : t.tradePlanPreview.marketPrice;
    const stopLoss = typeof payload.stopLossPrice === "string" ? payload.stopLossPrice : "—";
    return locale === "zh-CN"
      ? `${direction} ${entryType} @ ${entryPrice} · ${t.tradePlanPreview.slLabel} ${stopLoss}`
      : `${direction} ${entryType} @ ${entryPrice} · ${t.tradePlanPreview.slLabel} ${stopLoss}`;
  }

  if (draft.kind === "market_brief" && typeof payload.summary === "string") {
    if (locale === "zh-CN") {
      const findings = Array.isArray(payload.keyFindings)
        ? `（${payload.keyFindings.length} 条要点）`
        : "";
      return `简报${findings}：${payload.summary}`;
    }
    const findings = Array.isArray(payload.keyFindings)
      ? ` (${payload.keyFindings.length} findings)`
      : "";
    return `Brief${findings}: ${payload.summary}`;
  }

  return JSON.stringify(payload);
}

export function formatIndicatorOperandSummary(
  operand: IndicatorOperand,
  pluginById: ReadonlyMap<string, PluginDescriptor>,
  locale: WorkbenchLocale,
  t: WorkbenchMessages,
): string {
  if (operand.kind === "constant") {
    return operand.value;
  }
  if (operand.kind === "price") {
    return t.indicatorAlert.priceFields[operand.field] ?? operand.field;
  }
  const plugin = pluginById.get(operand.pluginId);
  const displayName = localizePluginDisplayName(
    locale,
    operand.pluginId,
    plugin?.manifest.displayName ?? operand.pluginId,
  );
  const paramPairs = Object.entries(operand.params ?? {}).filter(
    ([, val]) => val !== undefined && val !== "",
  );
  const paramText =
    paramPairs.length > 0
      ? `(${paramPairs
          .map(
            ([k, v]) =>
              `${localizePluginParamLabel(locale, k, k, operand.pluginId)}=${String(v)}`,
          )
          .join(", ")})`
      : "";
  const seriesMeta = plugin?.manifest.seriesSchema?.[operand.seriesKey];
  const seriesKeysCount = Object.keys(plugin?.manifest.seriesSchema ?? {}).length;
  const seriesLabel = localizePluginSeriesLabel(
    locale,
    operand.pluginId,
    operand.seriesKey,
    seriesMeta?.label ?? operand.seriesKey,
  );
  const showSeriesSuffix = seriesKeysCount > 1 || seriesKeysCount === 0;
  return `${displayName}${paramText}${showSeriesSuffix ? ` · ${seriesLabel}` : ""}`;
}

export function formatIndicatorConditionSummary(
  condition: IndicatorAlertCondition,
  pluginById: ReadonlyMap<string, PluginDescriptor>,
  locale: WorkbenchLocale,
  t: WorkbenchMessages,
): string {
  const lhs = formatIndicatorOperandSummary(condition.lhs, pluginById, locale, t);
  const rhs = formatIndicatorOperandSummary(condition.rhs, pluginById, locale, t);
  return `${lhs} ${t.indicatorAlert.operators[condition.op]} ${rhs}`;
}

export function localizeLedgerPurpose(t: WorkbenchMessages, purpose: string): string {
  return t.benchmarkUi.audit.ledgerPurposes[purpose] ?? purpose;
}

export function localizeLedgerAccountCode(t: WorkbenchMessages, accountCode: string): string {
  const codes = t.benchmarkUi.audit.ledgerAccountCodes as Readonly<Record<string, string>>;
  return codes[accountCode] ?? accountCode;
}

export function localizeReplayExitReason(t: WorkbenchMessages, reason: string): string {
  const reasons = t.benchmarkUi.agentReplay.exitReasons as Readonly<Record<string, string>>;
  return reasons[reason] ?? reason;
}

export function localizeReplayTriggerReason(t: WorkbenchMessages, reason: string): string {
  const labels = t.benchmarkUi.agentReplay.triggerReasonLabels;
  const dirs = t.benchmarkUi.agentReplay.directions;
  if (reason === "bar_close") {
    return labels.barClose;
  }
  const barCloseMatch = /^BAR_CLOSE\s*\(stride=(\d+)\)$/.exec(reason);
  if (barCloseMatch) {
    return labels.barCloseStride(barCloseMatch[1]!);
  }
  const posMatch = /^POSITION_CHECKPOINT\s*\(stride=(\d+)\)$/.exec(reason);
  if (posMatch) {
    return labels.positionCheckpointStride(posMatch[1]!);
  }
  const signalMatch = /^SIGNAL:(LONG|SHORT)(.*)$/.exec(reason);
  if (signalMatch) {
    const dir = signalMatch[1] === "LONG" ? dirs.long : dirs.short;
    return labels.signalPrefix(dir, signalMatch[2] ?? "");
  }
  const keyLevelMatch = /^KEY_LEVEL_TOUCH\s*\((.+)\)$/.exec(reason);
  if (keyLevelMatch) {
    return labels.keyLevelTouch(keyLevelMatch[1]!);
  }
  const paSignalMatch = /^PA_SIGNAL:([A-Z_]+)(.*)$/.exec(reason);
  if (paSignalMatch) {
    const rawDir = paSignalMatch[1]!;
    const dir = rawDir === "LONG" || rawDir === "BULLISH" ? dirs.long : rawDir === "SHORT" || rawDir === "BEARISH" ? dirs.short : rawDir;
    return labels.paSignalPrefix(dir, paSignalMatch[2] ?? "");
  }
  const paBarMatch = /^PA_BAR:(BULLISH|BEARISH)\s*\((.+)\)$/.exec(reason);
  if (paBarMatch) {
    const dir = paBarMatch[1] === "BULLISH" ? dirs.long : dirs.short;
    return labels.paBarPrefix(dir, paBarMatch[2]!);
  }
  const posRejMatch = /^POSITION_REJECTION\s*\((LONG|SHORT)\)$/.exec(reason);
  if (posRejMatch) {
    const dir = posRejMatch[1] === "LONG" ? dirs.long : dirs.short;
    return labels.positionRejection(dir);
  }
  return reason;
}
