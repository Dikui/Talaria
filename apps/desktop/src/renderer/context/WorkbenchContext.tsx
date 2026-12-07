import { createContext, useContext } from "react";
import type {
  AlertRule,
  AlertTriggerEvent,
  AuditRecord,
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
  EvidenceSnapshot,
  FeedStreamStatus,
  IncrementalSyncResult,
  Instrument,
  LiquidationRecord,
  LocalDatasetSummary,
  MicrostructureCoverageNotice,
  OrderBookSummaryRecord,
  OutputSource,
  PluginSeriesRenderMeta,
  ProposalDraft,
  ResearchScanJobRecord,
  ResearchScanJobRequest,
  ResearchScanJobSummary,
  SnapshotReplayParameterSource,
  SystemTradingMode,
  Timeframe,
  VenueDataCapability,
  VenueDescriptor,
  ViewingCacheStats,
} from "@talaria/types";
import type {
  CreateCanvasOverlayInput,
  DrawingBridge,
} from "../../chart/drawing-bridge.js";
import type {
  HumanOverlayEditInput,
  PluginDescriptor,
  WsConnectionStatus,
} from "../lib/gateway-client.js";
import type { WorkbenchLocale, WorkbenchMessages } from "../lib/i18n.js";
import type { ChartPriceScaleMode } from "../../chart/ChartSurfaceAdapter.js";
import type {
  ChartLinkageKey,
  ChartLinkageSettings,
  ChartSyncHub,
} from "../../chart/chart-sync-hub.js";
import type { MarketDataSubpaneKey } from "../lib/market-data-subpanes.js";

export type { ChartPriceScaleMode, MarketDataSubpaneKey };

export type WorkbenchTheme = "dark" | "light";

export type RightInspectorTab = "plugins" | "overlays" | "drafts" | "orderbook" | "research";

export type BottomConsoleTab = "alerts" | "triggers" | "snapshots" | "audit";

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
    };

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

export interface ChartPaneSlot {
  readonly id: string;
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly priceScaleMode?: ChartPriceScaleMode;
  readonly showVolume?: boolean;
  readonly marketDataSubpanes?: readonly MarketDataSubpaneKey[];
}

export interface ChartPaneBinding {
  readonly paneId: string;
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly isFocused: boolean;
  readonly isMultiPane: boolean;
  readonly loading: boolean;
  readonly loadingMoreHistory: boolean;
  readonly hasMoreHistory: boolean;
  readonly loadedMarket: { readonly instrumentId: string; readonly timeframe: Timeframe } | null;
  readonly bars: readonly BarRecord[];
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByPlugin: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly filteredOverlays: readonly ChartOverlay[];
  readonly selectedOverlayIds?: readonly string[];
  readonly latestDerivatives: Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>;
  readonly derivatives?: readonly DerivativeRecord[];
  readonly orderBookSummaries?: readonly OrderBookSummaryRecord[];
  readonly liquidations?: readonly LiquidationRecord[];
  readonly replay?: ChartPaneReplayBinding | null;
  readonly freezingSnapshot?: boolean;
  readonly onFreezeSnapshot?: () => Promise<EvidenceSnapshot | null>;
  readonly onExitReplay?: () => void;
  readonly onFocus: () => void;
  readonly onSetTimeframe: (tf: Timeframe) => void;
  readonly priceScaleMode?: ChartPriceScaleMode;
  readonly onSetPriceScaleMode?: (mode: ChartPriceScaleMode) => void;
  readonly showVolume?: boolean;
  readonly onSetShowVolume?: (visible: boolean) => void;
  readonly marketDataSubpanes?: readonly MarketDataSubpaneKey[];
  readonly onToggleMarketDataSubpane?: (key: MarketDataSubpaneKey) => void;
  readonly onClearMarketDataSubpanes?: () => void;
  readonly onOpenSymbolPicker: () => void;
  readonly onLoadMoreHistory: (beforeTs?: number) => Promise<void>;
  readonly onRefreshPane: () => Promise<void>;
  readonly onClosePane?: () => void;
  readonly onCreateCanvasOverlay?: (input: CreateCanvasOverlayInput) => Promise<ChartOverlay | null>;
  readonly onEditOverlayGeometry?: (
    overlayId: string,
    geometry: ChartOverlayGeometry,
    title?: string,
  ) => Promise<ChartOverlay | null>;
  readonly onDeactivateCanvasOverlay?: (overlayId: string) => Promise<ChartOverlay | null>;
  readonly onRestoreCanvasOverlay?: (overlay: ChartOverlay) => Promise<ChartOverlay | null>;
  readonly onProtectedDeleteBlocked?: (overlay: ChartOverlay) => void;
  readonly onRegisterDrawingBridge?: (bridge: DrawingBridge, focusChart: () => void) => () => void;
  readonly onSelectionChanged?: (overlayIds: readonly string[]) => void;
}

export type OverlayKindFilterGroup =
  | "KEY_LEVEL"
  | "MARKET_STRUCTURE"
  | "TRENDLINE"
  | "CHANNEL"
  | "ANNOTATION"
  | "DRAWING";

export const OVERLAY_KIND_GROUP_MAP: Record<OverlayKindFilterGroup, readonly ChartOverlayKind[]> = {
  KEY_LEVEL: ["key_level"],
  MARKET_STRUCTURE: ["zone", "confluence_band"],
  TRENDLINE: ["trendline"],
  CHANNEL: ["channel"],
  ANNOTATION: ["annotation"],
  DRAWING: ["drawing"],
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
  readonly keepDaemonOnClose: boolean;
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
  readonly orderBookSummaries?: readonly OrderBookSummaryRecord[];
  readonly liquidations?: readonly LiquidationRecord[];
  readonly latestOrderBook: OrderBookSummaryRecord | null;
  readonly recentLiquidations: readonly LiquidationRecord[];
  readonly microstructureCoverage: MicrostructureCoverageNotice | null;
  readonly pinnedCollectors: readonly string[];
  readonly feedStatuses: readonly FeedStreamStatus[];
  readonly downloadJobs: readonly DownloadJob[];
  readonly localDatasets: readonly LocalDatasetSummary[];
  readonly viewingCacheStats: ViewingCacheStats | null;
  readonly overlays: readonly ChartOverlay[];
  readonly filteredOverlays: readonly ChartOverlay[];
  readonly activeSources: readonly OutputSource[];
  readonly activeKindGroups: readonly OverlayKindFilterGroup[];
  readonly plugins: readonly PluginDescriptor[];
  readonly drafts: readonly ProposalDraft[];
  readonly alerts: readonly AlertRule[];
  readonly triggers: readonly AlertTriggerEvent[];
  readonly snapshots?: readonly EvidenceSnapshot[];
  readonly freezingSnapshot?: boolean;
  readonly audits: readonly AuditRecord[];
  readonly inspectedSnapshot: EvidenceSnapshot | null;
  readonly focusedReplay?: ChartPaneReplayBinding | null;
  readonly paneReplayByPaneId?: Readonly<Record<string, ChartPaneReplayBinding>>;
  readonly rightInspectorTab?: RightInspectorTab | null;
  readonly openSideTabs?: readonly RightInspectorTab[];
  readonly bottomConsoleTab?: BottomConsoleTab | null;
  readonly focusedPluginId?: string | null;
  readonly chartSyncHub?: ChartSyncHub;
  readonly linkageSettings?: ChartLinkageSettings;
  readonly selectedOverlayIds?: readonly string[];

  toggleLinkage?(key: ChartLinkageKey): void;
  selectOverlay?(overlayId: string | null): void;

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
  selectInstrumentFromVenue(venue: string, instrumentId: string): Promise<void>;
  setLocale(locale: WorkbenchLocale): void;
  toggleLocale(): void;
  toggleTheme(): void;
  toggleKeepDaemonOnClose(): Promise<void>;
  toggleSourceFilter(source: OutputSource): void;
  toggleKindGroupFilter(group: OverlayKindFilterGroup): void;
  togglePlugin(pluginId: string, enabled: boolean, params: Record<string, unknown>): Promise<void>;
  addHumanKeyLevel(title: string, price: DecimalStr): Promise<void>;
  editOverlayAsHuman(
    overlayId: string,
    titleOrPatch: string | HumanOverlayEditInput,
    price?: DecimalStr,
  ): Promise<void>;
  reviewDraft(draftId: string, decision: "APPROVED" | "REJECTED"): Promise<void>;
  createAlertRule(input: CreateAlertRuleInput): Promise<void>;
  disableAlertRule(alertId: string): Promise<void>;
  freezeCurrentSnapshot?(paneId?: string): Promise<EvidenceSnapshot | null>;
  inspectSnapshot(snapshotId: string, triggerMeta?: SnapshotReplayTriggerMeta): Promise<void>;
  exitSnapshotReplay?(paneId?: string): void;
  clearInspectedSnapshot(): void;
  triggerLatchingStop(reason: string): Promise<void>;
  releaseLatchingStop(): Promise<void>;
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
  refreshAll(): Promise<void>;
  loadMoreHistory?(beforeTs?: number): Promise<void>;
  openRightInspector?(tab: RightInspectorTab, focusPluginId?: string): void;
  toggleRightInspector?(tab: RightInspectorTab): void;
  openBottomConsole?(tab: BottomConsoleTab): void;
  toggleBottomConsole?(tab: BottomConsoleTab): void;
  submitResearchJob?(request: ResearchScanJobRequest): Promise<ResearchScanJobRecord>;
  listResearchJobs?(limit?: number): Promise<readonly ResearchScanJobSummary[]>;
  getResearchJob?(jobId: string): Promise<ResearchScanJobRecord>;
  cancelResearchJob?(jobId: string): Promise<ResearchScanJobRecord>;
  navigateToTimestamp?(
    ts: number,
    options?: { readonly instrumentId?: string; readonly timeframe?: Timeframe },
  ): Promise<void>;
}

export const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) {
    throw new Error("useWorkbench must be used inside WorkbenchContext.Provider");
  }
  return ctx;
}
