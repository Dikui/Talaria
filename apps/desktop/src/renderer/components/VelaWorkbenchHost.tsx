import {
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { isWhitespaceGapBar, sharedBarStore } from "@talaria/vela";
import { VelaWorkspace, type VelaWorkspaceOptions } from "@talaria/vela/workspace";
import { registerLocale } from "@talaria/vela/plugin";
import enLocale from "@talaria/vela/locales/en";
import zhHansLocale from "@talaria/vela/locales/zh-Hans";
import type {
  AlertRule,
  AnalysisConclusion,
  AnalysisMode,
  BarRecord,
  ChartOverlay,
  EvidenceSnapshot,
  Instrument,
  OutputSource,
  ProposalDraft,
  SystemTradingModeInterval,
  Timeframe,
  VenueDataCapability,
  VenueDescriptor,
  WakeupEvent,
  WakeupFocusState,
  WebhookState,
} from "@talaria/types";
import {
  AGENT_TRAJECTORY_PARENT_GROUP_ID,
  DEFAULT_TRAJECTORY_FOCUS_SPAN_MS,
  buildAgentTrajectoryMarkGroups,
  buildGhostSetupDrawing,
  buildGhostSetupPriceLines,
  countConclusionsByTrajectoryGroup,
  filterTrajectoryConclusionsForInstrument,
  getVisibleOrderedTrajectoryConclusions,
  loadAgentTrajectoryPrefs,
  mapConclusionsToTimelineMarks,
  resolveConclusionTimestamp,
  resolveFloatingInspectorDockSide,
  saveAgentTrajectoryPrefs,
  stepTrajectoryConclusion,
  type AgentTrajectoryGroupId,
  type AgentTrajectoryPrefs,
  type AgentTrajectorySubLayers,
} from "../../chart/agent-trajectory.js";
import { projectSystemModeBands } from "../../chart/system-mode-bands.js";
import {
  DEFAULT_VELA_TIMEFRAME_FAVORITES,
  VELA_WORKSPACE_TIMEFRAMES,
  TalariaGatewayProvider,
  createTalariaGatewayProviders,
  talariaTimeframeToVela,
  velaTimeframeToTalaria,
} from "../../chart/talaria-data-provider.js";
import {
  ALL_OUTPUT_SOURCES,
  ALL_OVERLAY_KIND_GROUPS,
  attachVelaCoreBridge,
  resolveInstrumentForSymbol,
  type ChartWakeupSelection,
  type OverlayFilterCriteria,
  type SnapshotReplayState,
  type SnapshotReplayTriggerMeta,
  type VelaCoreBridgeHandle,
  type WakeupPickMode,
} from "../../chart/vela-cell-bridge.js";
import type { DesktopNotificationPanel } from "../../shared/bridge.js";
import {
  bindTalariaWorkspaceChrome,
  ensureTalariaWorkspaceChromeRegistered,
  getTalariaTopbarActionAnchor,
  getTalariaWidgetContext,
  notifyTalariaAlertTrigger,
  openTalariaSidePanel,
  setTalariaAlertsDockOpen,
  setTalariaChartFullscreen,
  setTalariaIntradayRangeActive,
  updateTalariaWorkspaceChrome,
  TALARIA_ACTION_IDS,
  TALARIA_SIDE_PANEL_IDS,
  type TalariaAlertsDockState,
  type TalariaChromeCallbacks,
  type TalariaChromePortals,
  type TalariaChromeSnapshot,
  type TalariaIntradayRangePreset,
  type TalariaTopbarMenuId,
} from "../../chart/vela-workspace-chrome.js";
import { WorkbenchContext } from "../context/WorkbenchContext.js";
import {
  formatFundingPct,
  formatLocalMinuteLabel,
  formatLocalTimestamp,
  formatSignedReadableDecimal,
  timeframeToMs,
} from "../lib/format.js";
import {
  isPluginDescriptorEnabled,
  type ExternalAgentActivitySummary,
  type PluginDescriptor,
  type TalariaGatewayClient,
} from "../lib/gateway-client.js";
import { getWorkbenchMessages } from "../lib/i18n.js";
import type { MarketDataSubpaneKey } from "../lib/market-data-subpanes.js";
import {
  AgentTrajectoryControls,
} from "./AgentTrajectoryControls.js";
import {
  AgentTrajectoryClusterPicker,
  AgentTrajectoryInspector,
  AgentTrajectoryModeBandLabels,
  AgentTrajectoryOverlayBadges,
} from "./AgentTrajectoryInspector.js";
import { AnnotationLabelOverlay } from "./AnnotationLabelOverlay.js";
import { CanvasCollaboration } from "./CanvasCollaboration.js";
import { MultiTfClimateHudOverlay } from "./MultiTfClimateHudOverlay.js";
import { AlertsAuditPanel } from "./AlertsAuditPanel.js";
import { ExecutionAccountPanel } from "./ExecutionAccountPanel.js";
import { ExecutionTerminalDock } from "./ExecutionTerminalDock.js";
import { ExternalAiConnectModal } from "./ExternalAiConnectModal.js";
import { CollabSidePanel, type CollabPanelTab } from "./CollabSidePanel.js";
import { PerpMicrostructurePanel } from "./PerpMicrostructurePanel.js";
import { ProposalDraftInboxPanel } from "./ProposalDraftInboxPanel.js";
import { ResearchPanel } from "./ResearchPanel.js";
import { TaskBannerStack, type TaskBannerItem, type TaskBannerKind } from "./TaskBannerStack.js";
import {
  LayersPopover,
  ManageAiOutputsDialog,
  MoreMenuPopover,
  ReplayMenuPopover,
  WakeupSummaryPopover,
} from "./ToolbarPopovers.js";
import {
  ActiveWakeupBanner,
  WakeupComposerPopover,
  WakeupPickBanner,
  type WakeupFeedback,
} from "./WakeupComposer.js";
import { WatchlistPanel } from "./WatchlistPanel.js";
import { ChevronDown, Sparkles } from "lucide-react";

export type HostLocale = "zh-CN" | "en";
export type HostTheme = "dark" | "light";

export interface VelaWorkspaceLike {
  readonly root: HTMLElement;
  readonly replay: VelaWorkspace["replay"];
  cells(): ReturnType<VelaWorkspace["cells"]>;
  readonly active: VelaWorkspace["active"];
  readonly chart: VelaWorkspace["chart"];
  setTheme: VelaWorkspace["setTheme"];
  setLocale: VelaWorkspace["setLocale"];
  setLayout: VelaWorkspace["setLayout"];
  on: VelaWorkspace["on"];
  getState?: VelaWorkspace["getState"];
  applyState?: VelaWorkspace["applyState"];
  toast?: VelaWorkspace["toast"];
  setActiveCell?: VelaWorkspace["setActiveCell"];
  downloadScreenshot?: VelaWorkspace["downloadScreenshot"];
  setTimezone?: VelaWorkspace["setTimezone"];
  destroy: VelaWorkspace["destroy"];
}

export interface VelaSnapshotReplayRequest {
  readonly snapshotId?: string;
  readonly snapshot?: EvidenceSnapshot;
  readonly triggerMeta?: SnapshotReplayTriggerMeta;
}

export interface VelaWorkbenchHostHandle {
  setExternalReplayLocked(locked: boolean): void;
}

export interface VelaWorkbenchHostProps {
  readonly gatewayClient: TalariaGatewayClient;
  readonly venues: readonly VenueDescriptor[];
  readonly venueCapabilities?: readonly VenueDataCapability[];
  readonly instruments: readonly Instrument[];
  readonly theme: HostTheme;
  readonly locale: HostLocale;
  readonly initialSymbol?: string;
  readonly initialTimeframe?: Timeframe;
  readonly initialLayout?: string;
  readonly plugins?: readonly PluginDescriptor[];
  readonly drafts?: readonly ProposalDraft[];
  readonly conclusions?: readonly AnalysisConclusion[];
  readonly systemModeIntervals?: readonly SystemTradingModeInterval[];
  readonly onOpenConclusionInAudit?: (conclusionId: string) => void;
  readonly overlayFilter?: OverlayFilterCriteria;
  readonly marketDataSubpanes?: readonly MarketDataSubpaneKey[];
  readonly snapshotReplay?: VelaSnapshotReplayRequest | null;
  readonly onExitSnapshotReplay?: () => void;
  readonly onAlertCreated?: (rule: AlertRule) => void;
  readonly onPluginConfigSynced?: (
    pluginId: string,
    enabled: boolean,
    params: Record<string, unknown>,
  ) => void;
  readonly onProtectedDeleteBlocked?: (overlay: ChartOverlay) => void;
  readonly onOpenDownloads?: () => void;
  readonly onRegisterNavigator?: (
    navigator: (
      ts: number,
      options?: { readonly instrumentId?: string; readonly timeframe?: Timeframe },
    ) => Promise<void>,
  ) => () => void;
  readonly onRegisterPanelNavigator?: (
    panelNavigator: (panel: DesktopNotificationPanel) => void,
  ) => () => void;
  readonly onRegisterChartReloader?: (
    reloader: (target?: { readonly instrumentId: string; readonly timeframe: Timeframe }) => Promise<void>,
  ) => () => void;
  readonly onRegisterFullscreenExit?: (exitFn: () => void) => () => void;
  readonly onRegisterWakeupOpener?: (openFn: () => void) => () => void;
  readonly onRegisterReplayExiter?: (exitFn: () => Promise<void>) => () => void;
  readonly isReplayLocked?: boolean;
  readonly onRegisterExternalReplayLock?: (setLocked: (locked: boolean) => void) => () => void;
  readonly onBarReplayStateChange?: (active: boolean) => void;
  readonly onSnapshotReplayPhaseChange?: (phase: "idle" | "entering" | "active" | "exiting") => void;
  readonly onReplayExitFailed?: (message: string) => void;
  readonly onChartFullscreenChange?: (isFullscreen: boolean) => void;
  readonly isNarrowViewport?: boolean;
  readonly onAlertsUnreadCountChange?: (count: number) => void;
  readonly onActiveBarsLoaded?: (info: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly bars: readonly BarRecord[];
  }) => void;
  readonly onWorkspaceLifecycle?: (ws: VelaWorkspaceLike) => (() => void) | void;
  readonly canMountWorkspace?: () => boolean;
  readonly createWorkspace?: (
    container: HTMLElement,
    options: VelaWorkspaceOptions,
  ) => VelaWorkspaceLike;
}

const EMPTY_PLUGINS: readonly PluginDescriptor[] = [];
const EMPTY_DRAFTS: readonly ProposalDraft[] = [];
const EMPTY_CONCLUSIONS: readonly AnalysisConclusion[] = [];
const EMPTY_MODE_INTERVALS: readonly SystemTradingModeInterval[] = [];
const EMPTY_SUBPANES: readonly MarketDataSubpaneKey[] = [];
const BACKFILL_RELOAD_DEBOUNCE_MS = 350;
const BACKFILL_RELOAD_MIN_INTERVAL_MS = 1_000;
const BACKFILL_HISTORY_COMPLETE_TIMEOUT_MS = 15_000;

const EMPTY_SNAPSHOT_REPLAY_STATE: SnapshotReplayState = {
  active: false,
  cellId: null,
  snapshotId: null,
  snapshot: null,
  parameterSource: null,
  pluginContext: [],
  pluginWarnings: [],
  triggerBarTs: null,
  triggerPrice: null,
  triggerLabel: null,
  locked: false,
  previousContext: null,
};

let localesRegistered = false;

function ensureVelaLocalesRegistered(): void {
  if (!localesRegistered) {
    registerLocale(enLocale);
    registerLocale(zhHansLocale);
    localesRegistered = true;
  }
  ensureTalariaWorkspaceChromeRegistered();
}

export function toVelaLocale(locale: HostLocale): "zh-Hans" | "en" {
  return locale === "zh-CN" ? "zh-Hans" : "en";
}

function toVelaWorkspaceTimeframe(timeframe: Timeframe): string {
  switch (timeframe) {
    case "1d":
      return "D";
    case "1w":
      return "W";
    case "1M":
      return "M";
    default:
      return talariaTimeframeToVela(timeframe);
  }
}

function defaultCanMountVelaWorkspace(): boolean {
  if (typeof document === "undefined" || typeof ResizeObserver === "undefined") {
    return false;
  }
  if (typeof navigator !== "undefined" && navigator.userAgent.includes("jsdom")) {
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    return canvas.getContext("2d") !== null || canvas.getContext("webgl2") !== null;
  } catch {
    return false;
  }
}

function resolveInitialSymbols(
  instruments: readonly Instrument[],
  venues: readonly VenueDescriptor[],
  preferredSymbol?: string,
): { readonly primary?: string; readonly secondary?: string } {
  if (instruments.length === 0) {
    return {};
  }
  const activeVenueSet = new Set(
    venues.filter((v) => v.status === "ACTIVE").map((v) => v.venue.trim().toLowerCase()),
  );
  const eligible =
    activeVenueSet.size > 0
      ? instruments.filter(
          (inst) =>
            inst.active !== false && activeVenueSet.has(inst.venue.trim().toLowerCase()),
        )
      : instruments.filter((inst) => inst.active !== false);

  if (eligible.length === 0) {
    return {};
  }

  const preferredMatch = preferredSymbol
    ? eligible.find((inst) => inst.instrumentId === preferredSymbol)
    : undefined;
  const primary = preferredMatch?.instrumentId ?? eligible[0]!.instrumentId;
  const secondary = eligible.find((inst) => inst.instrumentId !== primary)?.instrumentId;
  return { primary, secondary };
}

function defaultCreateWorkspace(
  container: HTMLElement,
  options: VelaWorkspaceOptions,
): VelaWorkspaceLike {
  return new VelaWorkspace(container, options);
}

export const VelaWorkbenchHost = forwardRef<VelaWorkbenchHostHandle, VelaWorkbenchHostProps>(
  function VelaWorkbenchHost(
    {
      gatewayClient,
      venues,
      venueCapabilities = [],
      instruments,
      theme,
      locale,
      initialSymbol,
      initialTimeframe = "1h",
      initialLayout = "1",
      plugins: pluginsProp,
      drafts: draftsProp,
      conclusions: conclusionsProp,
      systemModeIntervals: systemModeIntervalsProp,
      onOpenConclusionInAudit,
      overlayFilter: overlayFilterProp,
      marketDataSubpanes: marketDataSubpanesProp,
      snapshotReplay: snapshotReplayProp,
      onExitSnapshotReplay,
      onAlertCreated,
      onPluginConfigSynced,
      onProtectedDeleteBlocked,
      onOpenDownloads,
      onRegisterNavigator,
      onRegisterPanelNavigator,
      onRegisterChartReloader,
      onRegisterFullscreenExit,
      onRegisterWakeupOpener,
      onRegisterReplayExiter,
      isReplayLocked = false,
      onRegisterExternalReplayLock,
      onBarReplayStateChange,
      onSnapshotReplayPhaseChange,
      onReplayExitFailed,
      onChartFullscreenChange,
      isNarrowViewport = false,
      onAlertsUnreadCountChange,
      onActiveBarsLoaded,
      onWorkspaceLifecycle,
      canMountWorkspace = defaultCanMountVelaWorkspace,
      createWorkspace = defaultCreateWorkspace,
    }: VelaWorkbenchHostProps,
    ref,
  ) {
  const workbenchCtx = useContext(WorkbenchContext);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef<VelaWorkspaceLike | null>(null);
  const bridgeRef = useRef<VelaCoreBridgeHandle | null>(null);
  const providersRef = useRef<Map<string, TalariaGatewayProvider>>(new Map());
  const intradayRangeByCellRef = useRef<Map<string, string | null>>(new Map());
  const applyingIntradayCellRef = useRef<Map<string, number>>(new Map());
  const intradaySeqCounterRef = useRef<number>(0);
  const onWorkspaceLifecycleRef = useRef(onWorkspaceLifecycle);
  onWorkspaceLifecycleRef.current = onWorkspaceLifecycle;
  const onExitSnapshotReplayRef = useRef(onExitSnapshotReplay);
  onExitSnapshotReplayRef.current = onExitSnapshotReplay;
  const onAlertCreatedRef = useRef(onAlertCreated);
  onAlertCreatedRef.current = onAlertCreated;
  const onPluginConfigSyncedRef = useRef(onPluginConfigSynced);
  onPluginConfigSyncedRef.current = onPluginConfigSynced;
  const onProtectedDeleteBlockedRef = useRef(onProtectedDeleteBlocked);
  onProtectedDeleteBlockedRef.current = onProtectedDeleteBlocked;
  const onRegisterNavigatorRef = useRef(onRegisterNavigator);
  onRegisterNavigatorRef.current = onRegisterNavigator;
  const onRegisterPanelNavigatorRef = useRef(onRegisterPanelNavigator);
  onRegisterPanelNavigatorRef.current = onRegisterPanelNavigator;
  const onRegisterChartReloaderRef = useRef(onRegisterChartReloader);
  onRegisterChartReloaderRef.current = onRegisterChartReloader;
  const onRegisterFullscreenExitRef = useRef(onRegisterFullscreenExit);
  onRegisterFullscreenExitRef.current = onRegisterFullscreenExit;
  const onRegisterWakeupOpenerRef = useRef(onRegisterWakeupOpener);
  onRegisterWakeupOpenerRef.current = onRegisterWakeupOpener;
  const onChartFullscreenChangeRef = useRef(onChartFullscreenChange);
  onChartFullscreenChangeRef.current = onChartFullscreenChange;
  const onAlertsUnreadCountChangeRef = useRef(onAlertsUnreadCountChange);
  onAlertsUnreadCountChangeRef.current = onAlertsUnreadCountChange;
  const onActiveBarsLoadedRef = useRef(onActiveBarsLoaded);
  onActiveBarsLoadedRef.current = onActiveBarsLoaded;
  const onSnapshotReplayPhaseChangeRef = useRef(onSnapshotReplayPhaseChange);
  onSnapshotReplayPhaseChangeRef.current = onSnapshotReplayPhaseChange;
  const onReplayExitFailedRef = useRef(onReplayExitFailed);
  onReplayExitFailedRef.current = onReplayExitFailed;
  const onRegisterExternalReplayLockRef = useRef(onRegisterExternalReplayLock);
  onRegisterExternalReplayLockRef.current = onRegisterExternalReplayLock;
  const externalReplayLockedRef = useRef<boolean>(Boolean(isReplayLocked));
  useImperativeHandle(
    ref,
    () => ({
      setExternalReplayLocked: (locked: boolean) => {
        externalReplayLockedRef.current = locked;
        bridgeRef.current?.setExternalReplayLocked(locked);
      },
    }),
    [],
  );
  const scheduleBackfillReloadRef = useRef<
    ((instrumentId: string, timeframe: Timeframe, delayMs?: number) => void) | null
  >(null);

  const effectivePlugins = pluginsProp ?? workbenchCtx?.plugins ?? EMPTY_PLUGINS;
  const effectiveDrafts = draftsProp ?? workbenchCtx?.drafts ?? EMPTY_DRAFTS;
  const effectiveConclusions =
    conclusionsProp ?? workbenchCtx?.conclusions ?? EMPTY_CONCLUSIONS;
  const effectiveModeIntervals =
    systemModeIntervalsProp ?? workbenchCtx?.systemModeIntervals ?? EMPTY_MODE_INTERVALS;
  const activeInstrumentId =
    workbenchCtx?.instrumentId ?? initialSymbol ?? instruments[0]?.instrumentId ?? "";
  const activeTimeframe = workbenchCtx?.timeframe ?? initialTimeframe;
  const effectiveOverlayFilter = useMemo<OverlayFilterCriteria>(
    () =>
      overlayFilterProp ?? {
        view: workbenchCtx?.overlayView,
        sources: workbenchCtx?.activeSources ?? ALL_OUTPUT_SOURCES,
        kindGroups: workbenchCtx?.activeKindGroups ?? ALL_OVERLAY_KIND_GROUPS,
      },
    [overlayFilterProp, workbenchCtx?.overlayView, workbenchCtx?.activeSources, workbenchCtx?.activeKindGroups],
  );
  const effectiveSnapshotReplayRequest =
    snapshotReplayProp !== undefined
      ? snapshotReplayProp
      : (workbenchCtx?.focusedReplay ?? null);
  const effectiveSnapshotId = effectiveSnapshotReplayRequest
    ? ("snapshotId" in effectiveSnapshotReplayRequest
        ? effectiveSnapshotReplayRequest.snapshotId
        : undefined) ??
      effectiveSnapshotReplayRequest.snapshot?.snapshotId ??
      null
    : null;
  const effectiveTriggerMeta = effectiveSnapshotReplayRequest?.triggerMeta;
  const activeBacktestReplay = workbenchCtx?.activeBacktestReplay ?? null;

  const [activeCellId, setActiveCellId] = useState<string>("c1");
  const [cleanSignalMode, setCleanSignalMode] = useState<boolean>(false);
  const handleToggleCleanSignalMode = useCallback(() => {
    setCleanSignalMode((prev) => {
      const next = !prev;
      (
        bridgeRef.current as { setCleanSignalMode?: (clean: boolean) => void } | null
      )?.setCleanSignalMode?.(next);
      return next;
    });
  }, []);
  const [cellTopologyVersion, setCellTopologyVersion] = useState(0);
  const [enabledSubpanesByCell, setEnabledSubpanesByCell] = useState<
    Readonly<Record<string, readonly MarketDataSubpaneKey[]>>
  >({});
  const [snapshotReplayState, setSnapshotReplayState] = useState<SnapshotReplayState>(
    EMPTY_SNAPSHOT_REPLAY_STATE,
  );
  const snapshotReplayStateRef = useRef<SnapshotReplayState>(snapshotReplayState);
  snapshotReplayStateRef.current = snapshotReplayState;
  const activeMarketSubpanes =
    marketDataSubpanesProp ?? enabledSubpanesByCell[activeCellId] ?? EMPTY_SUBPANES;

  const [portals, setPortals] = useState<TalariaChromePortals>({
    watchlist: null,
    drafts: null,
    research: null,
    microstructure: null,
    execution: null,
    collab: null,
    alertsDockBody: null,
    trajectorySlot: null,
    wakeupSlot: null,
    topbarMenuHost: null,
  });
  const [openTopbarMenu, setOpenTopbarMenu] = useState<TalariaTopbarMenuId | null>(null);
  const [manageAiOpen, setManageAiOpen] = useState<boolean>(false);
  const [isChartFullscreen, setIsChartFullscreen] = useState<boolean>(false);
  const [activeTaskBannerKind, setActiveTaskBannerKind] = useState<TaskBannerKind | null>(null);
  const [canvasInsets, setCanvasInsets] = useState<{
    readonly top: number;
    readonly left: number;
  }>({ top: 46, left: 52 });
  const [alertsDockState, setAlertsDockState] = useState<TalariaAlertsDockState>({
    open: false,
    section: "all",
    highlighted: false,
    unreadCount: 0,
    covered: false,
  });
  const [terminalDockExpanded, setTerminalDockExpanded] = useState(false);
  const prevAlertsDockOpenRef = useRef(false);
  const handleTerminalDockExpandedChange = useCallback((nextExpanded: boolean) => {
    setTerminalDockExpanded(nextExpanded);
    if (nextExpanded && workspaceRef.current) {
      setTalariaAlertsDockOpen(workspaceRef.current.root, false);
    }
  }, []);

  const [mountError, setMountError] = useState<string | null>(null);
  const [mountedMode, setMountedMode] = useState<"vela" | "fallback">("vela");
  const [localExternalAiConnectOpen, setLocalExternalAiConnectOpen] = useState<boolean>(false);
  const [localExternalAgentActivity, setLocalExternalAgentActivity] =
    useState<ExternalAgentActivitySummary | null>(null);
  const [fundingOverlayOffset, setFundingOverlayOffset] = useState<{
    readonly left: number;
    readonly top: number;
  }>({ left: 52, top: 100 });
  const hasHostExternalAiModal = workbenchCtx?.openExternalAiConnect !== undefined;
  const externalAgentActivity =
    workbenchCtx?.externalAgentActivity !== undefined
      ? workbenchCtx.externalAgentActivity
      : localExternalAgentActivity;
  const [wakeupSelection, setWakeupSelection] = useState<ChartWakeupSelection | null>(null);
  const [wakeupPickMode, setWakeupPickMode] = useState<WakeupPickMode>("off");
  const [wakeupComposerOpen, setWakeupComposerOpen] = useState<boolean>(false);
  const [wakeupPickBannerOpen, setWakeupPickBannerOpen] = useState<boolean>(false);
  const [wakeupPickKind, setWakeupPickKind] = useState<"single" | "range">("single");
  const [wakeupAnalysisMode, setWakeupAnalysisMode] = useState<AnalysisMode>("LIVE");
  const [wakeupNote, setWakeupNote] = useState<string>("");
  const [wakeupFeedback, setWakeupFeedback] = useState<WakeupFeedback | null>(null);
  const [wakeupAckMismatchKey, setWakeupAckMismatchKey] = useState<string | null>(null);
  const [localWakeupFocus, setLocalWakeupFocus] = useState<WakeupFocusState>({
    status: "IDLE",
    activeWakeup: null,
    waitingCount: 0,
  });
  const [localRecentWakeups, setLocalRecentWakeups] = useState<readonly WakeupEvent[]>([]);
  const [localWebhookState, setLocalWebhookState] = useState<WebhookState | null>(null);
  const [collabTab, setCollabTab] = useState<CollabPanelTab>("wakeups");
  const wakeupTriggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const wakeupSummaryBtnRef = useRef<HTMLButtonElement | null>(null);
  const wakeupSelectionRef = useRef<ChartWakeupSelection | null>(null);
  wakeupSelectionRef.current = wakeupSelection;
  const wakeupPickPrevSelectionRef = useRef<ChartWakeupSelection | null>(null);
  const wakeupPickBannerOpenRef = useRef<boolean>(false);
  wakeupPickBannerOpenRef.current = wakeupPickBannerOpen;
  const effectiveSnapshotIdRef = useRef<string | null>(null);
  effectiveSnapshotIdRef.current = effectiveSnapshotId;
  const [bridgeVersion, setBridgeVersion] = useState<number>(0);
  const [focusedMarketVersion, setFocusedMarketVersion] = useState<number>(0);
  const [trajectoryPrefs, setTrajectoryPrefs] = useState<AgentTrajectoryPrefs>(() =>
    loadAgentTrajectoryPrefs(),
  );
  const [selectedConclusionId, setSelectedConclusionId] = useState<string | null>(null);
  const [clusterPickerIds, setClusterPickerIds] = useState<readonly string[] | null>(null);
  const [trajectoryVisibleRange, setTrajectoryVisibleRange] = useState<{
    readonly from: number;
    readonly to: number;
  } | null>(null);
  const updateTrajectoryPrefs = useCallback((next: AgentTrajectoryPrefs) => {
    setTrajectoryPrefs(next);
    saveAgentTrajectoryPrefs(next);
  }, []);
  const [loadingCount, setLoadingCount] = useState<number>(0);
  const [lastBarsLoaded, setLastBarsLoaded] = useState<{
    readonly instrumentId: string;
    readonly barCount: number;
  } | null>(null);
  const [replayState, setReplayState] = useState<{
    readonly active: boolean;
    readonly playing: boolean;
    readonly cursorTime: number | null;
    readonly remaining: number;
    readonly hasBounds: boolean;
  }>({
    active: false,
    playing: false,
    cursorTime: null,
    remaining: 0,
    hasBounds: false,
  });

  const isZh = locale === "zh-CN";
  const hostMessages = useMemo(() => getWorkbenchMessages(locale), [locale]);
  const wakeupT = hostMessages.wakeup;
  const copy = useMemo(
    () => ({
      loading: isZh ? "正在加载历史 K 线…" : "Loading historical bars…",
      emptyInstrumentsTitle: isZh ? "暂无可用交易标的" : "No active instruments available",
      emptyInstrumentsBody: isZh
        ? "请先同步或选择交易所标的，或通过历史数据下载导入行情。"
        : "Sync or select venue markets, or open Data Downloads to import market history.",
      emptyBarsTitle: isZh ? "当前标的无历史 K 线" : "No historical bars for this market",
      emptyBarsBody: isZh
        ? "本地缓存与网关暂无该周期的 K 线数据，可打开下载管理补全历史。"
        : "No bars returned from Permission Gateway for this timeframe. Use Data Downloads to fetch history.",
      openDownloads: isZh ? "历史数据下载" : "Data Downloads",
      replayStart: isZh ? "K 线推演" : "Bar Replay",
      replayStop: isZh ? "退出推演" : "Exit Replay",
      replayPlay: isZh ? "播放" : "Play",
      replayPause: isZh ? "暂停" : "Pause",
      replayStep: isZh ? "步进" : "Step",
      replayBlockedTooltip: isZh
        ? "只读快照回放激活时禁止 K 线推演"
        : "Bar Replay is blocked while Snapshot Chart Replay is active",
      replayBlockedByBacktestTooltip: isZh
        ? "回测复盘激活时禁止 K 线推演，请先退出回测复盘"
        : "Bar Replay is blocked while Backtest Replay is active; exit Backtest Replay first",
      snapshotReplayBadge: isZh ? "只读快照回放" : "READ-ONLY REPLAY",
      snapshotReplayLocked: isZh
        ? "画线编辑与标的/周期切换已锁定"
        : "Drawings & Symbol/Timeframe Locked",
      snapshotReplayCutoff: isZh ? "截断" : "Cutoff",
      snapshotReplayReason: isZh ? "原因" : "Reason",
      snapshotReplayTriggerBar: isZh ? "触发 K 线高亮" : "Trigger Bar",
      snapshotReplayFallback: isZh
        ? "当前配置回退（无快照插件上下文）"
        : "Current Config Fallback",
      snapshotReplayExit: isZh ? "退出回放" : "Exit Replay",
      backtestReplayBadge: isZh ? "回测复盘" : "BACKTEST REPLAY",
      backtestReplayTradesCount: (count: number) => (isZh ? `${count} 笔成交` : `${count} trades`),
      backtestReplayNetReturn: (formattedPct: string) =>
        isZh ? `净收益 ${formattedPct}%` : `Net ${formattedPct}%`,
      backtestReplayOpenLab: isZh ? "返回回测报告" : "Back to Report",
      backtestReplayExit: isZh ? "退出回测复盘" : "Exit Backtest Replay",
      fallbackTitle: isZh
        ? "当前运行环境不支持画布渲染（无头模式），已保留权限网关数据源与工作台配置"
        : "Canvas rendering is unavailable in this environment; Permission Gateway providers remain wired",
    }),
    [isZh],
  );

  const syncFocusedStreams = useCallback(() => {
    const ws = workspaceRef.current;
    if (!ws || !gatewayClient.setFocusedStreams) return;
    const snapState = snapshotReplayStateRef.current;
    const targets: Array<{ readonly instrumentId: string; readonly timeframe: Timeframe }> = [];
    const seen = new Set<string>();
    for (const cell of ws.cells()) {
      if (snapState.active && snapState.cellId === cell.id) {
        continue;
      }
      const symbol = cell.symbol;
      const tf = velaTimeframeToTalaria(cell.timeframe);
      if (!symbol || !tf) continue;
      const key = `${symbol}|${tf}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ instrumentId: symbol, timeframe: tf });
    }
    if (targets.length > 0) {
      void gatewayClient.setFocusedStreams(targets).catch(() => {});
    }
  }, [gatewayClient]);

  const refreshReplaySnapshot = useCallback(() => {
    const ws = workspaceRef.current;
    if (!ws) return;
    const state = ws.replay.state;
    const bounds = ws.replay.bounds;
    setReplayState({
      active: state.active,
      playing: state.playing,
      cursorTime: state.cursorTime,
      remaining: state.remaining,
      hasBounds: bounds !== null && bounds.last > bounds.first,
    });
  }, []);

  useEffect(() => {
    onBarReplayStateChange?.(replayState.active);
  }, [onBarReplayStateChange, replayState.active]);

  useEffect(() => {
    if (!onRegisterReplayExiter) return;
    return onRegisterReplayExiter(async () => {
      const ws = workspaceRef.current;
      if (ws?.replay.state.active) {
        ws.replay.stop();
        refreshReplaySnapshot();
      }
      const bridge = bridgeRef.current;
      if (bridge) {
        const snapState = bridge.getSnapshotReplayState();
        if (
          snapState.active ||
          snapState.phase === "entering" ||
          snapState.phase === "exiting" ||
          snapState.snapshotId !== null
        ) {
          await bridge.exitSnapshotReplay();
          refreshReplaySnapshot();
        }
      }
    });
  }, [onRegisterReplayExiter, refreshReplaySnapshot]);

  const watchedHumanInstrumentIds = useMemo(() => {
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const wl of workbenchCtx?.watchlists ?? []) {
      if (!wl.active || wl.source !== "HUMAN") continue;
      for (const id of wl.instrumentIds) {
        if (!seen.has(id)) {
          seen.add(id);
          ordered.push(id);
        }
      }
    }
    return ordered;
  }, [workbenchCtx?.watchlists]);

  const chromeSnapshot: TalariaChromeSnapshot = useMemo(() => {
    const pendingDraftCount =
      effectiveDrafts.filter((d) => d.status === "PENDING_REVIEW").length +
      (workbenchCtx?.aiUnreadCount ?? 0);
    const alerts = workbenchCtx?.alerts ?? [];
    const watchlistAlerts = workbenchCtx?.watchlistAlerts ?? [];
    const activeAlertCount =
      alerts.filter((a) => a.enabled).length +
      watchlistAlerts.filter((r) => r.status !== "deactivated" && r.enabled).length;
    const bars = workbenchCtx?.bars ?? [];
    const latestPrice =
      workbenchCtx?.latestDerivatives?.mark_price?.value ??
      bars[bars.length - 1]?.close ??
      null;
    const activeRoundCount = (workbenchCtx?.executionRounds ?? []).filter(
      (r) =>
        r.status !== "CLOSED" && r.status !== "CANCELLED" && r.status !== "LIQUIDATED",
    ).length;
    const wakeupList = workbenchCtx?.recentWakeups ?? localRecentWakeups;
    const wakeupFocusState = workbenchCtx?.wakeupFocus ?? localWakeupFocus;
    const nonCompletedIds = new Set<string>();
    for (const item of wakeupList) {
      if (item.status !== "COMPLETED") {
        nonCompletedIds.add(item.wakeupId);
      }
    }
    if (
      wakeupFocusState.activeWakeup &&
      wakeupFocusState.activeWakeup.status !== "COMPLETED"
    ) {
      nonCompletedIds.add(wakeupFocusState.activeWakeup.wakeupId);
    }
    const pendingWakeupCount = Math.max(nonCompletedIds.size, wakeupFocusState.waitingCount);
    const currentInstrumentId = workbenchCtx?.instrumentId ?? initialSymbol ?? "";

    return {
      locale,
      theme,
      instrumentId: currentInstrumentId,
      activeInstrument: workbenchCtx?.activeInstrument ?? null,
      systemMode: workbenchCtx?.systemMode ?? "ANALYSIS_ONLY",
      pendingDraftCount,
      activeAlertCount,
      triggerCount:
        (workbenchCtx?.triggers.length ?? 0) +
        (workbenchCtx?.watchlistAlertBatches?.length ?? 0),
      snapshotCount: workbenchCtx?.snapshots?.length ?? 0,
      auditCount: workbenchCtx?.audits.length ?? 0,
      plugins: effectivePlugins,
      marketDataSubpanes: activeMarketSubpanes,
      latestPrice,
      inSnapshotReplay: snapshotReplayState.active || Boolean(effectiveSnapshotId),
      freezingSnapshot: Boolean(workbenchCtx?.freezingSnapshot),
      activeRoundCount,
      pendingWakeupCount,
      watchedInstrumentIds: watchedHumanInstrumentIds,
      isCurrentInstrumentWatched:
        currentInstrumentId.length > 0 &&
        watchedHumanInstrumentIds.includes(currentInstrumentId),
      activeSourceCount: (workbenchCtx?.activeSources ?? ALL_OUTPUT_SOURCES).length,
      totalSourceCount: ALL_OUTPUT_SOURCES.length,
      inBarReplay: replayState.active,
      openTopbarMenu,
    };
  }, [
    activeMarketSubpanes,
    effectiveDrafts,
    effectivePlugins,
    effectiveSnapshotId,
    initialSymbol,
    localRecentWakeups,
    localWakeupFocus,
    locale,
    openTopbarMenu,
    replayState.active,
    snapshotReplayState.active,
    theme,
    watchedHumanInstrumentIds,
    workbenchCtx,
  ]);

  const chromeSnapshotRef = useRef<TalariaChromeSnapshot>(chromeSnapshot);
  chromeSnapshotRef.current = chromeSnapshot;

  const workbenchCtxRef = useRef(workbenchCtx);
  workbenchCtxRef.current = workbenchCtx;

  const onOpenDownloadsRef = useRef(onOpenDownloads);
  onOpenDownloadsRef.current = onOpenDownloads;

  const chromeCallbacksRef = useRef<TalariaChromeCallbacks>({});
  chromeCallbacksRef.current = {
    onOpenDownloads: () => {
      if (onOpenDownloadsRef.current) {
        onOpenDownloadsRef.current();
        return;
      }
      const ctx = workbenchCtxRef.current;
      ctx?.openDownloadsModal(ctx.activeInstrument ?? undefined);
    },
    onToggleWatchCurrent: async () => {
      const targetId =
        chromeSnapshotRef.current.instrumentId ||
        workspaceRef.current?.active?.symbol ||
        workbenchCtxRef.current?.instrumentId ||
        "";
      if (!targetId) return;
      await workbenchCtxRef.current?.toggleWatchInstrument?.(targetId);
    },
    onFreezeSnapshot: async () => {
      const ctx = workbenchCtxRef.current;
      if (ctx?.freezeCurrentSnapshot) {
        return ctx.freezeCurrentSnapshot();
      }
      return null;
    },
    onTogglePlugin: async (pluginId, enabled, params) => {
      await workbenchCtxRef.current?.togglePlugin(pluginId, enabled, params);
    },
    onTogglePluginsBatch: async (updates) => {
      const wb = workbenchCtxRef.current;
      if (!wb || updates.length === 0) return;
      if (wb.togglePluginsBatch) {
        await wb.togglePluginsBatch(updates);
        return;
      }
      for (const upd of updates) {
        await wb.togglePlugin(upd.pluginId, upd.enabled, upd.params);
      }
    },
    onRemoveUserPlugin: async (pluginId) => {
      await workbenchCtxRef.current?.removeUserPlugin?.(pluginId);
    },
    onReloadPlugins: async () => {
      await workbenchCtxRef.current?.reloadPlugins?.();
    },
    onToggleMarketDataSubpane: (key) => {
      const targetCellId =
        workspaceRef.current?.active?.id ?? workspaceRef.current?.cells()[0]?.id ?? activeCellId;
      setEnabledSubpanesByCell((prev) => {
        const current = prev[targetCellId] ?? marketDataSubpanesProp ?? [];
        const nextKeys = current.includes(key)
          ? current.filter((item) => item !== key)
          : [...current, key];
        bridgeRef.current?.setEnabledMarketSubpanes(targetCellId, nextKeys);
        return { ...prev, [targetCellId]: nextKeys };
      });
    },
    onCreatePriceAlert: async (input) => {
      await workbenchCtxRef.current?.createAlertRule(input);
    },
    onCreateIndicatorAlert: (prefill) => {
      workbenchCtxRef.current?.openIndicatorAlertComposer?.(prefill);
      if (workspaceRef.current) {
        setTalariaAlertsDockOpen(workspaceRef.current.root, true, "alerts");
      }
    },
    resolveCharts: () => (workspaceRef.current ? workspaceRef.current.cells().map((c) => c.chart) : []),
    onApplyIntradayRange: async (preset: TalariaIntradayRangePreset) => {
      const ws = workspaceRef.current;
      if (!ws || snapshotReplayStateRef.current.active) return;
      const activeCell = ws.active ?? ws.cells()[0];
      if (!activeCell) return;

      const seq = ++intradaySeqCounterRef.current;
      applyingIntradayCellRef.current.set(activeCell.id, seq);
      (activeCell as { activeRangeId?: string | null }).activeRangeId = null;
      intradayRangeByCellRef.current.set(activeCell.id, preset.id);
      setTalariaIntradayRangeActive(ws.root, preset.id);

      try {
        const readBars = () => {
          const chartWithBars = activeCell.chart as unknown as {
            bars?: () => ReadonlyArray<{ readonly time: number }>;
          };
          return typeof chartWithBars.bars === "function" ? chartWithBars.bars() : [];
        };

        const currentBars = readBars();
        if (activeCell.timeframe !== preset.tf || currentBars.length < preset.bars) {
          if (typeof activeCell.chart.setMarket === "function") {
            await activeCell.chart.setMarket({ timeframe: preset.tf, bars: preset.bars });
          } else if (typeof activeCell.setTimeframe === "function") {
            activeCell.setTimeframe(preset.tf);
          }
        }
        if (
          workspaceRef.current !== ws ||
          applyingIntradayCellRef.current.get(activeCell.id) !== seq ||
          snapshotReplayStateRef.current.active
        ) {
          return;
        }
        const loaded = readBars();
        if (loaded.length > 0) {
          const first = loaded[0]!.time;
          const last = loaded[loaded.length - 1]!.time;
          const visibleRange = { from: Math.max(first, last - preset.spanMs), to: last };
          const chartWithRenderer = activeCell.chart as unknown as {
            renderer?: {
              setVisibleRange?: (
                range: { readonly from: number; readonly to: number },
                opts?: { readonly rightMargin?: boolean },
              ) => void;
            };
          };
          if (typeof chartWithRenderer.renderer?.setVisibleRange === "function") {
            chartWithRenderer.renderer.setVisibleRange(visibleRange, { rightMargin: true });
          } else if (typeof activeCell.chart.setVisibleRange === "function") {
            activeCell.chart.setVisibleRange(visibleRange);
          }
        }
        setTalariaIntradayRangeActive(ws.root, preset.id);
      } finally {
        if (applyingIntradayCellRef.current.get(activeCell.id) === seq) {
          applyingIntradayCellRef.current.delete(activeCell.id);
        }
      }
    },
    onPortalsChange: (nextPortals) => {
      setPortals(nextPortals);
    },
    onAlertsDockStateChange: (nextDockState) => {
      const wasOpen = prevAlertsDockOpenRef.current;
      prevAlertsDockOpenRef.current = nextDockState.open;
      setAlertsDockState(nextDockState);
      if (!wasOpen && nextDockState.open) {
        setTerminalDockExpanded(false);
      }
      onAlertsUnreadCountChangeRef.current?.(nextDockState.unreadCount);
    },
    onSelectWakeupBar: (ts: number) => {
      if (snapshotReplayStateRef.current.active || effectiveSnapshotIdRef.current) {
        return;
      }
      const selected = bridgeRef.current?.selectBar(ts);
      if (selected) {
        setOpenTopbarMenu(null);
        setWakeupPickBannerOpen(false);
        bridgeRef.current?.setWakeupPickMode("off");
        setWakeupComposerOpen(true);
      }
    },
    onToggleTopbarMenu: (menu: TalariaTopbarMenuId) => {
      setWakeupComposerOpen(false);
      setOpenTopbarMenu((prev) => (prev === menu ? null : menu));
    },
    onExportPng: () => {
      workspaceRef.current?.downloadScreenshot?.();
    },
    onOpenManageAiDialog: () => {
      if (snapshotReplayStateRef.current.active || effectiveSnapshotIdRef.current) {
        return;
      }
      setOpenTopbarMenu(null);
      setWakeupComposerOpen(false);
      setManageAiOpen(true);
    },
    onFullscreenChange: (on: boolean) => {
      setIsChartFullscreen(on);
      onChartFullscreenChangeRef.current?.(on);
    },
  };

  useEffect(() => {
    if (workbenchCtx?.externalAgentActivity !== undefined) return;
    if (!gatewayClient.getExternalAgentActivity) return;
    let active = true;
    const poll = () => {
      void gatewayClient
        .getExternalAgentActivity!()
        .then((summary) => {
          if (active) {
            setLocalExternalAgentActivity(summary);
          }
        })
        .catch(() => {});
    };
    poll();
    const timer = setInterval(poll, 10_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [gatewayClient, workbenchCtx?.externalAgentActivity]);

  const notifyActiveBarsFromProvider = useCallback(
    (venueName: string, instrumentId: string, timeframe: Timeframe) => {
      const ws = workspaceRef.current;
      const latestInstruments = initialConfigRef.current.instruments;
      if (ws?.active) {
        const resolvedActive = resolveInstrumentForSymbol(ws.active.symbol, latestInstruments);
        const activeInstId = resolvedActive?.instrumentId ?? ws.active.symbol;
        const activeTf = velaTimeframeToTalaria(ws.active.timeframe);
        if ((activeInstId && activeInstId !== instrumentId) || (activeTf && activeTf !== timeframe)) {
          return;
        }
      }
      const cachedRecords = providersRef.current
        .get(venueName)
        ?.getCachedBarRecords(instrumentId, timeframe);
      if (cachedRecords !== undefined) {
        onActiveBarsLoadedRef.current?.({
          instrumentId,
          timeframe,
          bars: cachedRecords,
        });
      }
    },
    [],
  );

  const syncActiveMarketToContext = useCallback(() => {
    const ws = workspaceRef.current;
    const ctx = workbenchCtxRef.current;
    if (!ws || !ctx || ctx.focusedReplay || snapshotReplayStateRef.current.active) return;
    const activeCell = ws.active;
    if (!activeCell) return;
    const tf = velaTimeframeToTalaria(activeCell.timeframe);
    if (activeCell.symbol && tf) {
      const resolvedActive = resolveInstrumentForSymbol(
        activeCell.symbol,
        initialConfigRef.current.instruments,
      );
      const activeInstId = resolvedActive?.instrumentId ?? activeCell.symbol;
      const venueName =
        resolvedActive?.venue.trim().toLowerCase() ??
        (activeInstId.includes(":") ? activeInstId.split(":")[0]!.toLowerCase() : "");
      if (venueName) {
        const cachedRecords = providersRef.current
          .get(venueName)
          ?.getCachedBarRecords(activeInstId, tf);
        if (cachedRecords !== undefined) {
          onActiveBarsLoadedRef.current?.({
            instrumentId: activeInstId,
            timeframe: tf,
            bars: cachedRecords,
          });
        }
      }
    }
    if (activeCell.symbol && activeCell.symbol !== ctx.instrumentId) {
      ctx.setInstrumentId(activeCell.symbol);
    }
    if (tf && tf !== ctx.timeframe) {
      ctx.setTimeframe(tf);
    }
  }, []);

  const providerVenuesKey = useMemo(() => {
    const activeNames = Array.from(
      new Set(
        venues
          .filter((v) => v.status === "ACTIVE")
          .map((v) => v.venue.trim().toLowerCase())
          .filter(Boolean),
      ),
    );
    const resolved =
      activeNames.length > 0
        ? activeNames
        : Array.from(
            new Set(
              instruments
                .map((inst) => inst.venue.trim().toLowerCase())
                .filter(Boolean),
            ),
          );
    return resolved.sort().join(",");
  }, [instruments, venues]);

  const isWaitingForInitialBootstrap =
    Boolean(workbenchCtx?.loading) && providerVenuesKey.length === 0;
  const mountUnlockedRef = useRef<boolean>(false);
  if (!mountUnlockedRef.current && !isWaitingForInitialBootstrap) {
    mountUnlockedRef.current = true;
  }
  const mountUnlocked = mountUnlockedRef.current;

  // Keep latest initial props in refs for one-time mount.
  const initialConfigRef = useRef({
    venues,
    venueCapabilities,
    instruments,
    theme,
    locale,
    initialSymbol,
    initialTimeframe,
    initialLayout,
    plugins: effectivePlugins,
    drafts: effectiveDrafts,
    overlayFilter: effectiveOverlayFilter,
    marketDataSubpanes: marketDataSubpanesProp ?? EMPTY_SUBPANES,
    canMountWorkspace,
    createWorkspace,
  });
  initialConfigRef.current = {
    venues,
    venueCapabilities,
    instruments,
    theme,
    locale,
    initialSymbol,
    initialTimeframe,
    initialLayout,
    plugins: effectivePlugins,
    drafts: effectiveDrafts,
    overlayFilter: effectiveOverlayFilter,
    marketDataSubpanes: marketDataSubpanesProp ?? EMPTY_SUBPANES,
    canMountWorkspace,
    createWorkspace,
  };

  useEffect(() => {
    if (!mountUnlocked) return;
    ensureVelaLocalesRegistered();
    const host = containerRef.current;
    const boot = initialConfigRef.current;

    let disposed = false;
    let ws: VelaWorkspaceLike | null = null;
    const backfillTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const backfillInFlightByCell = new Map<string, Promise<void>>();
    const lastBackfillReloadAtByCell = new Map<string, number>();
    const queuedBackfillInfoByMarket = new Map<
      string,
      {
        readonly instrumentId: string;
        readonly timeframe: Timeframe;
        readonly unconditional: boolean;
        readonly minTs?: number;
        readonly maxTs?: number;
        readonly cellIds?: ReadonlySet<string>;
      }
    >();

    const resolveCellMarket = (
      cell: {
        readonly symbol: string;
        readonly timeframe: string;
        readonly chart?: unknown;
      },
      instruments: readonly Instrument[],
    ): {
      readonly rawSym: string;
      readonly rawTf: string;
      readonly instrumentId: string;
      readonly timeframe: Timeframe | null;
    } => {
      const chartMarket = (
        cell.chart as { market?: { symbol?: string; timeframe?: string } } | undefined
      )?.market;
      const rawSym = chartMarket?.symbol ?? cell.symbol;
      const rawTf = chartMarket?.timeframe ?? cell.timeframe;
      const resolved = resolveInstrumentForSymbol(rawSym, instruments);
      return {
        rawSym,
        rawTf,
        instrumentId: resolved?.instrumentId ?? rawSym,
        timeframe: velaTimeframeToTalaria(rawTf),
      };
    };

    const clearMarketBackfillTimer = (marketKey: string): void => {
      const timer = backfillTimers.get(marketKey);
      if (timer !== undefined) {
        clearTimeout(timer);
        backfillTimers.delete(marketKey);
      }
      queuedBackfillInfoByMarket.delete(marketKey);
    };

    const clearAllBackfillTimers = (): void => {
      for (const timer of backfillTimers.values()) {
        clearTimeout(timer);
      }
      backfillTimers.clear();
      queuedBackfillInfoByMarket.clear();
    };

    const scheduleMarketBackfillReload = (
      instrumentId: string,
      timeframe: Timeframe,
      delayMs = BACKFILL_RELOAD_DEBOUNCE_MS,
      range?: { readonly minTs: number; readonly maxTs: number },
      cellIds?: ReadonlySet<string>,
    ): void => {
      if (disposed || !ws || snapshotReplayStateRef.current.active || ws.replay.state.active) {
        return;
      }
      const marketKey = `${instrumentId}|${timeframe}`;
      const prev = queuedBackfillInfoByMarket.get(marketKey);
      const unconditional = prev?.unconditional === true || range === undefined;
      const nextMinTs =
        unconditional || range === undefined
          ? undefined
          : prev?.minTs !== undefined
            ? Math.min(prev.minTs, range.minTs)
            : range.minTs;
      const nextMaxTs =
        unconditional || range === undefined
          ? undefined
          : prev?.maxTs !== undefined
            ? Math.max(prev.maxTs, range.maxTs)
            : range.maxTs;
      let nextCellIds: ReadonlySet<string> | undefined;
      if (!prev) {
        nextCellIds = cellIds ? new Set(cellIds) : undefined;
      } else if (prev.cellIds === undefined || cellIds === undefined) {
        nextCellIds = undefined;
      } else {
        nextCellIds = new Set([...prev.cellIds, ...cellIds]);
      }
      queuedBackfillInfoByMarket.set(marketKey, {
        instrumentId,
        timeframe,
        unconditional,
        ...(nextMinTs !== undefined ? { minTs: nextMinTs } : {}),
        ...(nextMaxTs !== undefined ? { maxTs: nextMaxTs } : {}),
        ...(nextCellIds !== undefined ? { cellIds: nextCellIds } : {}),
      });
      const existingTimer = backfillTimers.get(marketKey);
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
      }
      const timer = setTimeout(() => {
        backfillTimers.delete(marketKey);
        void flushMarketBackfillReload(marketKey);
      }, delayMs);
      backfillTimers.set(marketKey, timer);
    };
    scheduleBackfillReloadRef.current = scheduleMarketBackfillReload;

    const invalidateMarketBarStore = (instrumentId: string, timeframe: Timeframe): void => {
      sharedBarStore.invalidateSeries(instrumentId, talariaTimeframeToVela(timeframe));
      if (!ws) return;
      const latestInstruments = initialConfigRef.current.instruments;
      for (const cell of ws.cells()) {
        const market = resolveCellMarket(cell, latestInstruments);
        if (market.instrumentId === instrumentId && market.timeframe === timeframe) {
          sharedBarStore.invalidateSeries(market.rawSym, market.rawTf);
        }
      }
    };

    const reloadWorkspaceCells = async (
      cells: ReturnType<VelaWorkspaceLike["cells"]>,
      options: {
        readonly targetMarket?: { readonly instrumentId: string; readonly timeframe: Timeframe };
        readonly invalidateAll?: boolean;
        readonly syncAllBridge?: boolean;
        readonly clearPendingTimer?: boolean;
        readonly waitForInFlight?: boolean;
      },
    ): Promise<void> => {
      if (
        disposed ||
        !ws ||
        snapshotReplayStateRef.current.active ||
        ws.replay.state.active ||
        cells.length === 0
      ) {
        return;
      }
      if (options.clearPendingTimer !== false) {
        if (options.targetMarket) {
          clearMarketBackfillTimer(
            `${options.targetMarket.instrumentId}|${options.targetMarket.timeframe}`,
          );
        } else if (options.invalidateAll) {
          clearAllBackfillTimers();
        }
      }
      let targetCells = cells;
      if (options.waitForInFlight) {
        const inFlightTasks = targetCells
          .map((cell) => backfillInFlightByCell.get(cell.id))
          .filter((task): task is Promise<void> => task !== undefined);
        if (inFlightTasks.length > 0) {
          await Promise.allSettled(inFlightTasks);
          if (disposed || !ws || snapshotReplayStateRef.current.active || ws.replay.state.active) {
            return;
          }
          if (options.clearPendingTimer !== false) {
            if (options.targetMarket) {
              clearMarketBackfillTimer(
                `${options.targetMarket.instrumentId}|${options.targetMarket.timeframe}`,
              );
            } else if (options.invalidateAll) {
              clearAllBackfillTimers();
            }
          }
          const latestInstrumentsAfterWait = initialConfigRef.current.instruments;
          const wantedIds = new Set(targetCells.map((cell) => cell.id));
          targetCells = ws.cells().filter((cell) => {
            if (!wantedIds.has(cell.id)) {
              return false;
            }
            if (!options.targetMarket) {
              return true;
            }
            const market = resolveCellMarket(cell, latestInstrumentsAfterWait);
            return (
              market.instrumentId === options.targetMarket.instrumentId &&
              market.timeframe === options.targetMarket.timeframe
            );
          });
          if (targetCells.length === 0) {
            return;
          }
        }
      }
      const latestInstruments = initialConfigRef.current.instruments;
      const readyCells = targetCells.filter((cell) => !backfillInFlightByCell.has(cell.id));
      if (readyCells.length === 0) {
        return;
      }
      const snapshots = readyCells.map((cell) => {
        const market = resolveCellMarket(cell, latestInstruments);
        const chartLike = cell.chart as {
          bars?: () => ReadonlyArray<{
            readonly time: number;
            readonly high: number;
            readonly low: number;
            readonly volume?: number | null;
          }>;
          market?: { readonly symbol?: string; readonly timeframe?: string; readonly bars?: number };
          getVisibleRange?: () => { readonly from: number; readonly to: number } | null;
          setVisibleRange?: (range: { readonly from: number; readonly to: number }) => unknown;
          historyComplete?: () => Promise<void>;
          setMarket?: (next: { readonly force?: boolean; readonly bars?: number }) => Promise<void>;
          resetPanBackfillCooldown?: () => void;
        };
        const bars = typeof chartLike.bars === "function" ? chartLike.bars() : [];
        const realBarsCount = bars.filter((b) => !isWhitespaceGapBar(b)).length;
        const prevDepth = Math.max(chartLike.market?.bars ?? 500, realBarsCount);
        const tfMs = market.timeframe ? timeframeToMs(market.timeframe) : timeframeToMs("1h");
        const prevRange =
          typeof chartLike.getVisibleRange === "function" ? chartLike.getVisibleRange() : null;
        const wasViewingHistory = Boolean(
          prevRange &&
            bars.length > 0 &&
            prevRange.to < bars[bars.length - 1]!.time - tfMs * 3,
        );
        return { cell, market, chartLike, prevDepth, prevRange, wasViewingHistory };
      });

      if (options.invalidateAll) {
        sharedBarStore.clear();
      } else {
        for (const { market } of snapshots) {
          sharedBarStore.invalidateSeries(market.rawSym, market.rawTf);
        }
        if (options.targetMarket) {
          sharedBarStore.invalidateSeries(
            options.targetMarket.instrumentId,
            talariaTimeframeToVela(options.targetMarket.timeframe),
          );
        }
      }

      await Promise.all(
        snapshots.map(({ cell, chartLike, prevDepth, prevRange, wasViewingHistory }) => {
          const task = (async () => {
            lastBackfillReloadAtByCell.set(cell.id, Date.now());
            if (typeof chartLike.setMarket === "function") {
              await chartLike
                .setMarket({
                  force: true,
                  ...(prevDepth > 500 ? { bars: prevDepth } : {}),
                })
                .catch(() => {});
            }
            if (disposed || snapshotReplayStateRef.current.active || ws?.replay.state.active) {
              return;
            }
            if (prevDepth > 500 && typeof chartLike.historyComplete === "function") {
              let hcTimer: ReturnType<typeof setTimeout> | null = null;
              await Promise.race([
                chartLike.historyComplete().catch(() => {}),
                new Promise<void>((resolve) => {
                  hcTimer = setTimeout(resolve, BACKFILL_HISTORY_COMPLETE_TIMEOUT_MS);
                }),
              ]).finally(() => {
                if (hcTimer !== null) clearTimeout(hcTimer);
              });
            }
            if (disposed || snapshotReplayStateRef.current.active || ws?.replay.state.active) {
              return;
            }
            if (
              wasViewingHistory &&
              prevRange &&
              typeof chartLike.setVisibleRange === "function"
            ) {
              chartLike.setVisibleRange(prevRange);
            }
            chartLike.resetPanBackfillCooldown?.();
            if (!options.syncAllBridge) {
              await bridgeRef.current?.syncCell(cell.id).catch(() => {});
            }
          })().finally(() => {
            backfillInFlightByCell.delete(cell.id);
          });
          backfillInFlightByCell.set(cell.id, task);
          return task;
        }),
      );
      if (
        options.syncAllBridge &&
        !disposed &&
        !snapshotReplayStateRef.current.active &&
        !ws?.replay.state.active
      ) {
        await bridgeRef.current?.refreshAll().catch(() => {});
      }
    };

    const cellNeedsBackfillRangeReload = (
      cell: { readonly chart?: unknown },
      minTs?: number,
      maxTs?: number,
    ): boolean => {
      const chartLike = cell.chart as {
        bars?: () => ReadonlyArray<{
          readonly time: number;
          readonly high: number;
          readonly low: number;
          readonly volume?: number | null;
        }>;
      };
      if (typeof chartLike.bars !== "function") return false;
      const bars = chartLike.bars();
      if (bars.length === 0) return true;
      if (minTs === undefined || maxTs === undefined) return true;
      if (
        bars.some(
          (b) => isWhitespaceGapBar(b) && b.time >= minTs && b.time <= maxTs,
        )
      ) {
        return true;
      }
      let latestRealTime = -Infinity;
      for (let i = bars.length - 1; i >= 0; i -= 1) {
        if (!isWhitespaceGapBar(bars[i]!)) {
          latestRealTime = bars[i]!.time;
          break;
        }
      }
      return latestRealTime < maxTs;
    };

    const flushMarketBackfillReload = async (marketKey: string): Promise<void> => {
      const target = queuedBackfillInfoByMarket.get(marketKey);
      queuedBackfillInfoByMarket.delete(marketKey);
      if (!target || disposed || !ws || snapshotReplayStateRef.current.active || ws.replay.state.active) {
        return;
      }

      const latestInstruments = initialConfigRef.current.instruments;
      const matchingCells = ws.cells().filter((cell) => {
        if (target.cellIds && !target.cellIds.has(cell.id)) {
          return false;
        }
        const market = resolveCellMarket(cell, latestInstruments);
        return (
          market.instrumentId === target.instrumentId &&
          market.timeframe === target.timeframe &&
          cellNeedsBackfillRangeReload(
            cell,
            target.unconditional ? undefined : target.minTs,
            target.unconditional ? undefined : target.maxTs,
          )
        );
      });
      if (matchingCells.length === 0) {
        return;
      }

      const nowTs = Date.now();
      let minRemainingCooldownMs = 0;
      const deferredCellIds = new Set<string>();
      const readyCells: typeof matchingCells = [];
      for (const cell of matchingCells) {
        if (backfillInFlightByCell.has(cell.id)) {
          deferredCellIds.add(cell.id);
          minRemainingCooldownMs =
            minRemainingCooldownMs === 0
              ? BACKFILL_RELOAD_DEBOUNCE_MS
              : Math.min(minRemainingCooldownMs, BACKFILL_RELOAD_DEBOUNCE_MS);
          continue;
        }
        const lastAt = lastBackfillReloadAtByCell.get(cell.id) ?? 0;
        const elapsed = nowTs - lastAt;
        if (elapsed < BACKFILL_RELOAD_MIN_INTERVAL_MS) {
          const waitMs = BACKFILL_RELOAD_MIN_INTERVAL_MS - elapsed;
          deferredCellIds.add(cell.id);
          minRemainingCooldownMs =
            minRemainingCooldownMs === 0 ? waitMs : Math.min(minRemainingCooldownMs, waitMs);
          continue;
        }
        readyCells.push(cell);
      }

      if (minRemainingCooldownMs > 0 && deferredCellIds.size > 0) {
        scheduleMarketBackfillReload(
          target.instrumentId,
          target.timeframe,
          Math.max(BACKFILL_RELOAD_DEBOUNCE_MS, minRemainingCooldownMs),
          target.unconditional || target.minTs === undefined || target.maxTs === undefined
            ? undefined
            : { minTs: target.minTs, maxTs: target.maxTs },
          deferredCellIds,
        );
      }
      if (readyCells.length === 0) {
        return;
      }

      await reloadWorkspaceCells(readyCells, {
        targetMarket: { instrumentId: target.instrumentId, timeframe: target.timeframe },
        clearPendingTimer: minRemainingCooldownMs === 0,
      });
    };

    const loadingByVenue = new Map<string, number>();
    const bundle = createTalariaGatewayProviders({
      venues: boot.venues,
      venueCapabilities: boot.venueCapabilities,
      instruments: boot.instruments,
      gatewayClient,
      onLoadingChange: (venueName, count) => {
        loadingByVenue.set(venueName, count);
        let total = 0;
        for (const c of loadingByVenue.values()) total += c;
        setLoadingCount(total);
      },
      onBarsLoaded: ({ venue, instrumentId, timeframe, barCount, isPartialRange }) => {
        if (barCount > 0) {
          setLastBarsLoaded({ instrumentId, barCount });
        } else if (!isPartialRange) {
          const activeChart = ws?.active?.chart as { bars?: () => readonly unknown[] } | undefined;
          const existingCount = typeof activeChart?.bars === "function" ? activeChart.bars().length : 0;
          if (existingCount === 0) {
            setLastBarsLoaded({ instrumentId, barCount: 0 });
          }
        }
        notifyActiveBarsFromProvider(venue, instrumentId, timeframe);
        refreshReplaySnapshot();
      },
      onBackfillNeedsReload: ({ instrumentId, timeframe }) => {
        invalidateMarketBarStore(instrumentId, timeframe);
        scheduleMarketBackfillReload(instrumentId, timeframe);
      },
      onBackfillBarsApplied: ({ instrumentId, timeframe }) => {
        invalidateMarketBarStore(instrumentId, timeframe);
      },
      onLiveGapDetected: ({ instrumentId, timeframe }) => {
        invalidateMarketBarStore(instrumentId, timeframe);
      },
    });
    providersRef.current = bundle.instances;

    if (!host || !boot.canMountWorkspace()) {
      setMountedMode("fallback");
      return () => {
        disposed = true;
        scheduleBackfillReloadRef.current = null;
        clearAllBackfillTimers();
        for (const p of providersRef.current.values()) p.destroy();
        providersRef.current.clear();
      };
    }

    const { primary, secondary } = resolveInitialSymbols(
      boot.instruments,
      boot.venues,
      boot.initialSymbol,
    );
    const bootVelaTf = toVelaWorkspaceTimeframe(boot.initialTimeframe);

    const wsOptions: VelaWorkspaceOptions = {
      layout: boot.initialLayout,
      ...(primary ? { symbol: primary } : {}),
      timeframe: bootVelaTf,
      timeframes: [...VELA_WORKSPACE_TIMEFRAMES],
      ...(primary
        ? {
            cells: {
              c1: { symbol: primary, timeframe: bootVelaTf },
              c2: { symbol: secondary ?? primary, timeframe: "15" },
              c3: { symbol: primary, timeframe: "240" },
              c4: { symbol: primary, timeframe: "D" },
            },
          }
        : {}),
      providers: bundle.factories,
      live: true,
      theme: boot.theme,
      locale: toVelaLocale(boot.locale),
      timezone: "Asia/Shanghai",
      sidebar: true,
      drawingToolbar: true,
      drawings: { clearOnSymbolChange: true },
      sync: {
        crosshair: true,
        drawings: true,
      },
      layoutMode: "auto",
      autofocus: false,
      persist: false,
    };

    try {
      ws = boot.createWorkspace(host, wsOptions);
      if (typeof ws.getState === "function" && typeof ws.applyState === "function") {
        const currentState = ws.getState();
        if (!currentState.timeframeFavorites || currentState.timeframeFavorites.length === 0) {
          ws.applyState({
            ...currentState,
            timeframeFavorites: [...DEFAULT_VELA_TIMEFRAME_FAVORITES],
          });
        }
      }
      workspaceRef.current = ws;
      setMountedMode("vela");
      setMountError(null);
    } catch (err) {
      setMountedMode("fallback");
      setMountError(err instanceof Error ? err.message : String(err));
      return () => {
        disposed = true;
        clearAllBackfillTimers();
        for (const p of providersRef.current.values()) p.destroy();
        providersRef.current.clear();
      };
    }

    const stableChromeCallbacks: TalariaChromeCallbacks = {
      onOpenDownloads: () => chromeCallbacksRef.current.onOpenDownloads?.(),
      onToggleWatchCurrent: () =>
        chromeCallbacksRef.current.onToggleWatchCurrent?.() ?? Promise.resolve(),
      onFreezeSnapshot: () =>
        chromeCallbacksRef.current.onFreezeSnapshot?.() ?? Promise.resolve(null),
      onTogglePlugin: (pluginId, enabled, params) =>
        chromeCallbacksRef.current.onTogglePlugin?.(pluginId, enabled, params) ??
        Promise.resolve(),
      onTogglePluginsBatch: (updates) =>
        chromeCallbacksRef.current.onTogglePluginsBatch?.(updates) ??
        Promise.resolve(),
      onRemoveUserPlugin: (pluginId) =>
        chromeCallbacksRef.current.onRemoveUserPlugin?.(pluginId) ?? Promise.resolve(),
      onReloadPlugins: () =>
        chromeCallbacksRef.current.onReloadPlugins?.() ?? Promise.resolve(),
      onToggleMarketDataSubpane: (key) => chromeCallbacksRef.current.onToggleMarketDataSubpane?.(key),
      onCreatePriceAlert: (input) =>
        chromeCallbacksRef.current.onCreatePriceAlert?.(input) ?? Promise.resolve(),
      onCreateIndicatorAlert: (prefill) =>
        chromeCallbacksRef.current.onCreateIndicatorAlert?.(prefill),
      resolveCharts: () => chromeCallbacksRef.current.resolveCharts?.() ?? [],
      onApplyIntradayRange: (preset) =>
        chromeCallbacksRef.current.onApplyIntradayRange?.(preset) ?? Promise.resolve(),
      onPortalsChange: (nextPortals) => chromeCallbacksRef.current.onPortalsChange?.(nextPortals),
      onAlertsDockStateChange: (nextDockState) =>
        chromeCallbacksRef.current.onAlertsDockStateChange?.(nextDockState),
      onSelectWakeupBar: (ts) => chromeCallbacksRef.current.onSelectWakeupBar?.(ts),
      onToggleTopbarMenu: (menu) => chromeCallbacksRef.current.onToggleTopbarMenu?.(menu),
      onExportPng: () => chromeCallbacksRef.current.onExportPng?.(),
      onOpenManageAiDialog: () => chromeCallbacksRef.current.onOpenManageAiDialog?.(),
      onFullscreenChange: (on) => chromeCallbacksRef.current.onFullscreenChange?.(on),
    };
    const unbindChrome = bindTalariaWorkspaceChrome(
      ws.root,
      chromeSnapshotRef.current,
      stableChromeCallbacks,
    );
    const bridge = attachVelaCoreBridge(ws, {
      gatewayClient,
      instruments: boot.instruments,
      plugins: boot.plugins,
      defaultTimeframe: boot.initialTimeframe,
      locale: boot.locale,
      enabledMarketSubpanes: boot.marketDataSubpanes,
      initialOverlayFilter: boot.overlayFilter,
      suppressInlineKeyLevelLabels: true,
      onSnapshotReplayChange: (nextState) => {
        snapshotReplayStateRef.current = nextState;
        setSnapshotReplayState(nextState);
        onSnapshotReplayPhaseChangeRef.current?.(
          nextState.phase ?? (nextState.active ? "active" : "idle"),
        );
        refreshReplaySnapshot();
      },
      onWorkspaceReplayBlocked: () => {
        refreshReplaySnapshot();
      },
      onMarketSubpaneToggle: (cellId, key, visible) => {
        setEnabledSubpanesByCell((prev) => {
          const current = prev[cellId] ?? [];
          const next = visible
            ? current.includes(key)
              ? current
              : [...current, key]
            : current.filter((item) => item !== key);
          return { ...prev, [cellId]: next };
        });
      },
      onPluginConfigSynced: (pluginId, enabled, params) => {
        void bridgeRef.current?.refreshAll();
        onPluginConfigSyncedRef.current?.(pluginId, enabled, params);
      },
      onAlertCreated: (rule) => {
        onAlertCreatedRef.current?.(rule);
      },
      onProtectedDeleteBlocked: (overlay) => {
        onProtectedDeleteBlockedRef.current?.(overlay);
      },
      onWakeAiDrawingRequest: () => {
        if (snapshotReplayStateRef.current.active || effectiveSnapshotIdRef.current) {
          return;
        }
        setWakeupPickBannerOpen(false);
        bridgeRef.current?.setWakeupPickMode("off");
        setWakeupComposerOpen(true);
      },
      onError: (err) => {
        ws?.toast?.(err.message, "error");
      },
    });
    bridgeRef.current = bridge;
    bridge.setExternalReplayLocked(externalReplayLockedRef.current);
    const externalReplayLockCleanup = onRegisterExternalReplayLockRef.current?.(
      (locked: boolean) => {
        externalReplayLockedRef.current = locked;
        bridgeRef.current?.setExternalReplayLocked(locked);
      },
    );
    setBridgeVersion((v) => v + 1);
    setActiveCellId(ws.active?.id ?? ws.cells()[0]?.id ?? "c1");
    bridge.setDrafts(boot.drafts);
    if (ws.cells().some((cell) => Boolean(cell.symbol))) {
      void bridge.refreshAll();
    }
    const lifecycleCleanup = onWorkspaceLifecycleRef.current?.(ws);
    const navigatorCleanup = onRegisterNavigatorRef.current?.(
      async (
        targetTs: number,
        options?: { readonly instrumentId?: string; readonly timeframe?: Timeframe },
      ) => {
        if (snapshotReplayStateRef.current.active) return;
        const cell = ws?.active ?? ws?.cells()[0];
        if (!cell) return;
        const targetInstrumentId = options?.instrumentId?.trim() || cell.symbol;
        const currentTf = velaTimeframeToTalaria(cell.timeframe) ?? initialConfigRef.current.initialTimeframe;
        const targetTimeframe = options?.timeframe ?? currentTf;
        if (targetInstrumentId && targetInstrumentId !== cell.symbol && typeof cell.setSymbol === "function") {
          cell.setSymbol(targetInstrumentId);
        }
        const targetVelaTf = toVelaWorkspaceTimeframe(targetTimeframe);
        if (targetVelaTf !== cell.timeframe && typeof cell.setTimeframe === "function") {
          cell.setTimeframe(targetVelaTf);
        }
        if (typeof cell.chart.ready === "function") {
          await cell.chart.ready().catch(() => {});
        }
        const tfMs = timeframeToMs(targetTimeframe);
        const span = tfMs * 60;
        const from = targetTs - Math.round(span * 0.35);
        const to = targetTs + Math.round(span * 0.65);
        if (typeof cell.chart.setVisibleRange === "function") {
          cell.chart.setVisibleRange({ from, to });
        }
      },
    );

    const panelNavigatorCleanup = onRegisterPanelNavigatorRef.current?.(
      (panel: DesktopNotificationPanel) => {
        if (panel === "triggers" || panel === "alerts") {
          setTalariaAlertsDockOpen(ws.root, true, panel);
        } else {
          openTalariaSidePanel(ws.root, TALARIA_SIDE_PANEL_IDS.drafts, true);
        }
      },
    );
    const chartReloaderCleanup = onRegisterChartReloaderRef.current?.(async (target) => {
      if (disposed || snapshotReplayStateRef.current.active || !ws || ws.replay.state.active) {
        return;
      }
      const latestInstruments = initialConfigRef.current.instruments;
      const targetCells = target
        ? ws.cells().filter((cell) => {
            const market = resolveCellMarket(cell, latestInstruments);
            return market.instrumentId === target.instrumentId && market.timeframe === target.timeframe;
          })
        : ws.cells();
      if (targetCells.length === 0) {
        return;
      }
      await reloadWorkspaceCells(targetCells, {
        ...(target ? { targetMarket: target } : { invalidateAll: true }),
        syncAllBridge: true,
        clearPendingTimer: true,
        waitForInFlight: true,
      });
    });
    const fullscreenExitCleanup = onRegisterFullscreenExitRef.current?.(() => {
      setTalariaChartFullscreen(ws.root, false);
    });
    const wakeupOpenerCleanup = onRegisterWakeupOpenerRef.current?.(() => {
      if (snapshotReplayStateRef.current.active || effectiveSnapshotIdRef.current) {
        return;
      }
      setOpenTopbarMenu(null);
      setWakeupComposerOpen((prev) => !prev);
    });
    const cellMarketUnsubs = new Map<string, () => void>();
    const bindCellEvents = (cellId: string) => {
      const cell = ws?.cells().find((c) => c.id === cellId);
      if (!cell || cellMarketUnsubs.has(cellId)) return;
      const offMarket = cell.chart.on("market:changed", () => {
        if (!applyingIntradayCellRef.current.has(cellId)) {
          intradayRangeByCellRef.current.set(cellId, null);
          if (ws?.active?.id === cellId) {
            setTalariaIntradayRangeActive(ws.root, null);
          }
        }
        syncFocusedStreams();
        syncActiveMarketToContext();
        setFocusedMarketVersion((v) => v + 1);
        refreshReplaySnapshot();
      });
      const offLoaded = cell.chart.on("data:loaded", () => {
        refreshReplaySnapshot();
      });
      cellMarketUnsubs.set(cellId, () => {
        offMarket();
        offLoaded();
      });
    };

    for (const cell of ws.cells()) {
      bindCellEvents(cell.id);
    }

    const unsubs: Array<() => void> = [
      ...(externalReplayLockCleanup ? [externalReplayLockCleanup] : []),
      ...(panelNavigatorCleanup ? [panelNavigatorCleanup] : []),
      ...(chartReloaderCleanup ? [chartReloaderCleanup] : []),
      ...(fullscreenExitCleanup ? [fullscreenExitCleanup] : []),
      ...(wakeupOpenerCleanup ? [wakeupOpenerCleanup] : []),
      ws.on("cell:created", ({ id }) => {
        bindCellEvents(id);
        setCellTopologyVersion((v) => v + 1);
        syncFocusedStreams();
      }),
      ws.on("cell:destroyed", ({ id }) => {
        cellMarketUnsubs.get(id)?.();
        cellMarketUnsubs.delete(id);
        setCellTopologyVersion((v) => v + 1);
        syncFocusedStreams();
      }),
      ws.on("cell:active", () => {
        const nextActiveId = ws?.active?.id;
        if (nextActiveId) {
          setActiveCellId(nextActiveId);
          setTalariaIntradayRangeActive(
            ws.root,
            intradayRangeByCellRef.current.get(nextActiveId) ?? null,
          );
        }
        syncFocusedStreams();
        syncActiveMarketToContext();
        setFocusedMarketVersion((v) => v + 1);
        refreshReplaySnapshot();
      }),
      ws.replay.on("replay:start", refreshReplaySnapshot),
      ws.replay.on("replay:step", refreshReplaySnapshot),
      ws.replay.on("replay:play", refreshReplaySnapshot),
      ws.replay.on("replay:pause", refreshReplaySnapshot),
      ws.replay.on("replay:end", refreshReplaySnapshot),
      bridge.subscribeChartWakeupSelection((nextSel) => {
        setWakeupSelection(nextSel);
      }),
      bridge.subscribeWakeupPickMode((mode) => {
        setWakeupPickMode(mode);
      }),
      ...(typeof gatewayClient.subscribeEvents === "function"
        ? [
            gatewayClient.subscribeEvents((event) => {
              if (event.type === "download.updated" && event.job.state === "COMPLETED") {
                for (const tf of event.job.timeframes) {
                  scheduleMarketBackfillReload(event.job.instrumentId, tf, 0);
                }
              } else if (event.type === "market.bars_backfilled") {
                const validBars = event.bars.filter(
                  (b) => b.instrumentId === event.instrumentId && b.timeframe === event.timeframe,
                );
                if (validBars.length === 0) return;
                invalidateMarketBarStore(event.instrumentId, event.timeframe);
                let minBackfilledTs = validBars[0]!.tsEvent;
                let maxBackfilledTs = validBars[0]!.tsEvent;
                for (let i = 1; i < validBars.length; i += 1) {
                  const ts = validBars[i]!.tsEvent;
                  if (ts < minBackfilledTs) minBackfilledTs = ts;
                  if (ts > maxBackfilledTs) maxBackfilledTs = ts;
                }
                queueMicrotask(() => {
                  if (
                    disposed ||
                    !ws ||
                    snapshotReplayStateRef.current.active ||
                    ws.replay.state.active
                  ) {
                    return;
                  }
                  const latestInstruments = initialConfigRef.current.instruments;
                  const matchingCells = ws.cells().filter((cell) => {
                    const market = resolveCellMarket(cell, latestInstruments);
                    return (
                      market.instrumentId === event.instrumentId &&
                      market.timeframe === event.timeframe
                    );
                  });
                  if (matchingCells.length === 0) return;
                  const needsReload = matchingCells.some((cell) =>
                    cellNeedsBackfillRangeReload(cell, minBackfilledTs, maxBackfilledTs),
                  );
                  if (needsReload) {
                    scheduleMarketBackfillReload(
                      event.instrumentId,
                      event.timeframe,
                      BACKFILL_RELOAD_DEBOUNCE_MS,
                      { minTs: minBackfilledTs, maxTs: maxBackfilledTs },
                    );
                  }
                });
              }
            }),
          ]
        : []),
    ];

    syncFocusedStreams();
    refreshReplaySnapshot();

    return () => {
      disposed = true;
      scheduleBackfillReloadRef.current = null;
      clearAllBackfillTimers();
      for (const off of unsubs) off();
      for (const off of cellMarketUnsubs.values()) off();
      cellMarketUnsubs.clear();
      backfillInFlightByCell.clear();
      lastBackfillReloadAtByCell.clear();
      if (typeof navigatorCleanup === "function") {
        navigatorCleanup();
      }
      if (typeof lifecycleCleanup === "function") {
        lifecycleCleanup();
      }
      bridge.detach();
      bridgeRef.current = null;
      setWakeupSelection(null);
      setWakeupPickMode("off");
      setWakeupPickBannerOpen(false);
      setWakeupComposerOpen(false);
      snapshotReplayStateRef.current = EMPTY_SNAPSHOT_REPLAY_STATE;
      setSnapshotReplayState(EMPTY_SNAPSHOT_REPLAY_STATE);
      setIsChartFullscreen(false);
      onChartFullscreenChangeRef.current?.(false);
      unbindChrome();
      intradayRangeByCellRef.current.clear();
      applyingIntradayCellRef.current.clear();
      setPortals({
        watchlist: null,
        drafts: null,
        research: null,
        microstructure: null,
        execution: null,
        collab: null,
        alertsDockBody: null,
        trajectorySlot: null,
        wakeupSlot: null,
        topbarMenuHost: null,
      });
      ws?.destroy();
      workspaceRef.current = null;
      for (const p of providersRef.current.values()) p.destroy();
      providersRef.current.clear();
      host.replaceChildren();
    };
  }, [
    gatewayClient,
    mountUnlocked,
    notifyActiveBarsFromProvider,
    refreshReplaySnapshot,
    syncActiveMarketToContext,
    syncFocusedStreams,
  ]);

  // Sync live chrome snapshot (badges, systemMode, locale, theme, plugins, alert counts).
  useEffect(() => {
    const ws = workspaceRef.current;
    if (!ws) return;
    updateTalariaWorkspaceChrome(ws.root, chromeSnapshot);
  }, [chromeSnapshot]);

  // Register active Vela chart indicator instances getter for manual EvidenceSnapshot freezes.
  useEffect(() => {
    const register = workbenchCtx?.registerChartIndicatorInstancesGetter;
    if (!register) return;
    return register(() => bridgeRef.current?.collectActivePluginInstances() ?? []);
  }, [workbenchCtx?.registerChartIndicatorInstancesGetter]);

  // Highlight collapsed bottom Alerts & Audit dockStrip when a new alert trigger arrives.
  const seenTriggerIdsRef = useRef<Set<string> | null>(null);
  const wasLoadingTriggersRef = useRef<boolean>(Boolean(workbenchCtx?.loading));
  useEffect(() => {
    const triggers = workbenchCtx?.triggers ?? [];
    const isLoading = Boolean(workbenchCtx?.loading);
    if (seenTriggerIdsRef.current === null) {
      seenTriggerIdsRef.current = new Set(triggers.map((t) => t.triggerId));
      wasLoadingTriggersRef.current = isLoading;
      return;
    }
    if (wasLoadingTriggersRef.current && !isLoading) {
      seenTriggerIdsRef.current = new Set(triggers.map((t) => t.triggerId));
      wasLoadingTriggersRef.current = false;
      return;
    }
    wasLoadingTriggersRef.current = isLoading;

    let newCount = 0;
    for (const trig of triggers) {
      if (!seenTriggerIdsRef.current.has(trig.triggerId)) {
        seenTriggerIdsRef.current.add(trig.triggerId);
        newCount += 1;
      }
    }
    if (newCount > 0 && workspaceRef.current) {
      notifyTalariaAlertTrigger(workspaceRef.current.root, newCount);
    }
  }, [workbenchCtx?.loading, workbenchCtx?.triggers]);

  // Sync theme live without rebuilding the workspace.
  useEffect(() => {
    workspaceRef.current?.setTheme(theme);
  }, [theme]);

    // Sync locale live without rebuilding the workspace.
  useEffect(() => {
    ensureVelaLocalesRegistered();
    workspaceRef.current?.setLocale(toVelaLocale(locale));
    bridgeRef.current?.setLocale?.(locale);
    for (const provider of providersRef.current.values()) {
      provider.setLocale?.(locale);
    }
  }, [locale]);

  // Propagate asynchronously loaded venues/instruments into registered providers.
  useEffect(() => {
    const capByVenue = new Map<string, VenueDataCapability>();
    for (const cap of venueCapabilities) {
      capByVenue.set(cap.venue.trim().toLowerCase(), cap);
    }

    const activeVenues = venues.filter((v) => v.status === "ACTIVE");
    const ws = workspaceRef.current;

    for (const v of activeVenues) {
      const venueName = v.venue.trim().toLowerCase();
      if (!venueName) continue;
      const cap = capByVenue.get(venueName);
      let provider = providersRef.current.get(venueName);

      if (!provider) {
        provider = new TalariaGatewayProvider({
          venue: venueName,
          displayName: v.displayName,
          gatewayClient,
          instruments,
          supportedTimeframes: cap?.bars.supportedTimeframes,
          onLoadingChange: (count) => setLoadingCount(count),
          onBarsLoaded: ({ instrumentId, timeframe, barCount, isPartialRange }) => {
            if (barCount > 0) {
              setLastBarsLoaded({ instrumentId, barCount });
            } else if (!isPartialRange) {
              const activeChart = workspaceRef.current?.active?.chart as
                | { bars?: () => readonly unknown[] }
                | undefined;
              const existingCount =
                typeof activeChart?.bars === "function" ? activeChart.bars().length : 0;
              if (existingCount === 0) {
                setLastBarsLoaded({ instrumentId, barCount: 0 });
              }
            }
            notifyActiveBarsFromProvider(venueName, instrumentId, timeframe);
            refreshReplaySnapshot();
          },
          onBackfillNeedsReload: ({ instrumentId, timeframe }) => {
            scheduleBackfillReloadRef.current?.(instrumentId, timeframe);
          },
        });
        providersRef.current.set(venueName, provider);
      } else {
        provider.setInstruments(instruments);
        if (cap?.bars.supportedTimeframes) {
          provider.setSupportedTimeframes(cap.bars.supportedTimeframes);
        }
      }
    }

    bridgeRef.current?.setInstruments(instruments);

    // If cells started empty because instruments hadn't arrived yet, seed active cell.
    if (ws && instruments.length > 0) {
      const { primary } = resolveInitialSymbols(instruments, venues, initialSymbol);
      if (primary && ws.cells().every((cell) => !cell.symbol)) {
        try {
          ws.active.setSymbol(primary);
          void bridgeRef.current?.refreshAll();
        } catch {
          // Ignore if cell cannot accept symbol yet.
        }
      }
    }
  }, [
    gatewayClient,
    initialSymbol,
    instruments,
    notifyActiveBarsFromProvider,
    refreshReplaySnapshot,
    venueCapabilities,
    venues,
  ]);

  // Sync Output Source × kind filter into VelaCellBridgeCoordinator.
  useEffect(() => {
    bridgeRef.current?.setOverlayFilter(effectiveOverlayFilter);
  }, [effectiveOverlayFilter]);

  // Sync pending Category 5 ProposalDrafts and re-fetch overlays if a draft was promoted/discarded.
  const prevPendingDraftIdsRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    bridge.setDrafts(effectiveDrafts);

    const nextPending = new Set(
      effectiveDrafts.filter((d) => d.status === "PENDING_REVIEW").map((d) => d.draftId),
    );
    const prevPending = prevPendingDraftIdsRef.current;
    prevPendingDraftIdsRef.current = nextPending;
    if (prevPending) {
      for (const id of prevPending) {
        if (!nextPending.has(id)) {
          void bridge.refreshAll();
          break;
        }
      }
    }
  }, [effectiveDrafts]);

  // Clear unread AI badge whenever the AI / Drafts side panel is open.
  const draftsPortalEl = portals.drafts;
  const aiUnreadCountVal = workbenchCtx?.aiUnreadCount ?? 0;
  const clearAiUnreadCount = workbenchCtx?.clearAiUnreadCount;
  useEffect(() => {
    if (draftsPortalEl && aiUnreadCountVal > 0) {
      clearAiUnreadCount?.();
    }
  }, [aiUnreadCountVal, clearAiUnreadCount, draftsPortalEl]);

  // Sync Core plugin descriptors & refresh Core projections when configs/params change.
  const prevPluginSigRef = useRef<string | null>(null);
  useEffect(() => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    bridge.setPlugins(effectivePlugins);
    const sig = effectivePlugins
      .map(
        (p) =>
          `${p.manifest.id}:${p.manifest.version}:${p.origin ?? "BUILTIN"}:${p.removable ? 1 : 0}:${isPluginDescriptorEnabled(p)}:${JSON.stringify(p.config?.params ?? {})}`,
      )
      .join("|");
    const prevSig = prevPluginSigRef.current;
    prevPluginSigRef.current = sig;
    if (prevSig !== null && prevSig !== sig) {
      void bridge.refreshAll();
    }
  }, [effectivePlugins]);

  // Sync controlled raw market-data subpanes prop when provided.
  useEffect(() => {
    if (marketDataSubpanesProp !== undefined) {
      bridgeRef.current?.setEnabledMarketSubpanes(activeCellId, marketDataSubpanesProp);
    }
  }, [activeCellId, marketDataSubpanesProp]);

  // Sync live bars & Category 1 derivatives feeds from WorkbenchContext into raw market-data subpanes.
  useEffect(() => {
    if (
      !workbenchCtx ||
      workbenchCtx.focusedReplay ||
      replayState.active ||
      snapshotReplayState.active ||
      snapshotReplayState.phase === "entering" ||
      snapshotReplayState.phase === "exiting"
    ) {
      return;
    }
    bridgeRef.current?.syncMarketData(workbenchCtx.instrumentId, workbenchCtx.timeframe, {
      bars: workbenchCtx.bars,
      ...(workbenchCtx.derivatives ? { derivatives: workbenchCtx.derivatives } : {}),
    });
  }, [
    replayState.active,
    snapshotReplayState.active,
    snapshotReplayState.phase,
    workbenchCtx,
    workbenchCtx?.bars,
    workbenchCtx?.derivatives,
    workbenchCtx?.focusedReplay,
    workbenchCtx?.instrumentId,
    workbenchCtx?.timeframe,
  ]);

  // Sync read-only Snapshot Chart Replay lifecycle (enter/exit) with strict Bar Replay mutual exclusion.
  useEffect(() => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    let cancelled = false;

    if (effectiveSnapshotId) {
      const current = bridge.getSnapshotReplayState();
      if (current.phase === "entering" && current.snapshotId === effectiveSnapshotId) {
        return () => {
          cancelled = true;
        };
      }
      if (!current.active || current.snapshotId !== effectiveSnapshotId) {
        void bridge
          .enterSnapshotReplay(effectiveSnapshotId, {
            ...(effectiveTriggerMeta ? { triggerMeta: effectiveTriggerMeta } : {}),
            ifBarReplayActive: "stop",
          })
          .catch((err) => {
            if (!cancelled) {
              workspaceRef.current?.toast?.(
                err instanceof Error ? err.message : String(err),
                "error",
              );
            }
          });
      }
    } else {
      const current = bridge.getSnapshotReplayState();
      if (
        current.active ||
        current.phase === "entering" ||
        current.phase === "exiting" ||
        current.snapshotId !== null
      ) {
        void bridge.exitSnapshotReplay().catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          onReplayExitFailedRef.current?.(msg);
          if (!cancelled) {
            workspaceRef.current?.toast?.(msg, "error");
          }
        });
      }
    }

    return () => {
      cancelled = true;
    };
  }, [effectiveSnapshotId, effectiveTriggerMeta]);

  useEffect(() => {
    if (!cleanSignalMode) return;
    (
      bridgeRef.current as { setCleanSignalMode?: (clean: boolean) => void } | null
    )?.setCleanSignalMode?.(true);
  }, [bridgeVersion, cleanSignalMode]);

  useEffect(() => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    bridge.setActiveExecutionRounds(workbenchCtx?.executionRounds ?? []);
  }, [workbenchCtx?.executionRounds]);

  useEffect(() => {
    externalReplayLockedRef.current = Boolean(isReplayLocked);
    bridgeRef.current?.setExternalReplayLocked(Boolean(isReplayLocked));
  }, [isReplayLocked]);

  useEffect(() => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    if (workbenchCtx?.activeBacktestReplay) {
      bridge.enterBacktestTradeReplay(workbenchCtx.activeBacktestReplay);
    } else {
      bridge.exitBacktestTradeReplay();
    }
  }, [workbenchCtx?.activeBacktestReplay]);

  const activeReplayCutoffTs = useMemo<number | null>(() => {
    if (snapshotReplayState.active && snapshotReplayState.snapshot) {
      return snapshotReplayState.snapshot.cutoffTs;
    }
    if (replayState.active) {
      const cur = replayState.cursorTime;
      if (typeof cur === "number" && Number.isFinite(cur)) {
        return cur;
      }
    }
    const backtestReplay = workbenchCtx?.activeBacktestReplay;
    if (backtestReplay && Number.isFinite(backtestReplay.endTs)) {
      return backtestReplay.endTs;
    }
    return null;
  }, [
    replayState.active,
    replayState.cursorTime,
    snapshotReplayState.active,
    snapshotReplayState.snapshot,
    workbenchCtx?.activeBacktestReplay,
  ]);

  const scopedTrajectoryConclusions = useMemo(
    () =>
      filterTrajectoryConclusionsForInstrument(
        effectiveConclusions,
        activeInstrumentId || undefined,
        activeReplayCutoffTs,
      ),
    [activeInstrumentId, activeReplayCutoffTs, effectiveConclusions],
  );
  const trajectoryGroupCounts = useMemo(
    () =>
      countConclusionsByTrajectoryGroup(
        effectiveConclusions,
        activeInstrumentId || undefined,
        activeReplayCutoffTs,
      ),
    [activeInstrumentId, activeReplayCutoffTs, effectiveConclusions],
  );
  const visibleOrderedTrajectoryConclusions = useMemo(
    () =>
      getVisibleOrderedTrajectoryConclusions(effectiveConclusions, {
        instrumentId: activeInstrumentId || undefined,
        groups: trajectoryPrefs.groups,
        cutoffTs: activeReplayCutoffTs,
      }),
    [activeInstrumentId, activeReplayCutoffTs, effectiveConclusions, trajectoryPrefs.groups],
  );
  const selectedTrajectoryConclusion = useMemo(
    () =>
      selectedConclusionId
        ? scopedTrajectoryConclusions.find((c) => c.conclusionId === selectedConclusionId) ?? null
        : null,
    [scopedTrajectoryConclusions, selectedConclusionId],
  );
  const activeTrajectoryEventIndex = useMemo(
    () =>
      selectedConclusionId
        ? visibleOrderedTrajectoryConclusions.findIndex(
            (c) => c.conclusionId === selectedConclusionId,
          )
        : -1,
    [selectedConclusionId, visibleOrderedTrajectoryConclusions],
  );
  const clusterPickerItems = useMemo(() => {
    if (!clusterPickerIds || clusterPickerIds.length === 0) return [];
    const byId = new Map(scopedTrajectoryConclusions.map((c) => [c.conclusionId, c]));
    return clusterPickerIds
      .map((id) => byId.get(id))
      .filter((item): item is AnalysisConclusion => item !== undefined);
  }, [clusterPickerIds, scopedTrajectoryConclusions]);

  const projectedModeBands = useMemo(
    () =>
      projectSystemModeBands(effectiveModeIntervals, {
        visible: trajectoryPrefs.masterVisible && trajectoryPrefs.subLayers.modeBands,
        locale,
        cutoffTs: activeReplayCutoffTs,
      }),
    [
      activeReplayCutoffTs,
      effectiveModeIntervals,
      locale,
      trajectoryPrefs.masterVisible,
      trajectoryPrefs.subLayers.modeBands,
    ],
  );

  const trajectoryDockSide = useMemo(() => {
    if (!selectedTrajectoryConclusion) return "right" as const;
    return resolveFloatingInspectorDockSide({
      conclusionTs: resolveConclusionTimestamp(selectedTrajectoryConclusion),
      visibleRange: trajectoryVisibleRange,
    });
  }, [selectedTrajectoryConclusion, trajectoryVisibleRange]);

  const handleToggleTrajectoryMaster = useCallback(() => {
    const nextMaster = !trajectoryPrefs.masterVisible;
    updateTrajectoryPrefs({
      ...trajectoryPrefs,
      masterVisible: nextMaster,
    });
    if (!nextMaster) {
      setClusterPickerIds(null);
    }
  }, [trajectoryPrefs, updateTrajectoryPrefs]);

  const handleToggleTrajectoryGroup = useCallback(
    (groupId: AgentTrajectoryGroupId) => {
      updateTrajectoryPrefs({
        ...trajectoryPrefs,
        groups: {
          ...trajectoryPrefs.groups,
          [groupId]: !trajectoryPrefs.groups[groupId],
        },
      });
    },
    [trajectoryPrefs, updateTrajectoryPrefs],
  );

  const handleToggleTrajectorySubLayer = useCallback(
    (key: keyof AgentTrajectorySubLayers) => {
      updateTrajectoryPrefs({
        ...trajectoryPrefs,
        subLayers: {
          ...trajectoryPrefs.subLayers,
          [key]: !trajectoryPrefs.subLayers[key],
        },
      });
    },
    [trajectoryPrefs, updateTrajectoryPrefs],
  );

  const selectTrajectoryConclusion = useCallback((conclusion: AnalysisConclusion) => {
    setClusterPickerIds(null);
    setSelectedConclusionId(conclusion.conclusionId);
    workbenchCtxRef.current?.setFocusedConclusionId?.(conclusion.conclusionId);
    const bridge = bridgeRef.current;
    if (bridge) {
      setTrajectoryVisibleRange(bridge.getVisibleRange());
    }
  }, []);

  const handleStepTrajectory = useCallback(
    (delta: -1 | 1) => {
      if (!trajectoryPrefs.masterVisible) return;
      const target = stepTrajectoryConclusion(
        visibleOrderedTrajectoryConclusions,
        selectedConclusionId,
        delta,
      );
      if (!target) return;
      selectTrajectoryConclusion(target);
      bridgeRef.current?.centerOnTimestamp(
        resolveConclusionTimestamp(target),
        DEFAULT_TRAJECTORY_FOCUS_SPAN_MS,
      );
      setTrajectoryVisibleRange(bridgeRef.current?.getVisibleRange() ?? null);
    },
    [
      selectTrajectoryConclusion,
      selectedConclusionId,
      trajectoryPrefs.masterVisible,
      visibleOrderedTrajectoryConclusions,
    ],
  );

  const handleEnterConclusionSnapshotReplay = useCallback(
    (conclusion: AnalysisConclusion) => {
      const snapshotId = conclusion.snapshotIds[0];
      if (!snapshotId) return;
      const triggerMeta: SnapshotReplayTriggerMeta = {
        triggerTs: resolveConclusionTimestamp(conclusion),
        triggerLabel: conclusion.title,
      };
      if (workbenchCtxRef.current?.inspectSnapshot) {
        void workbenchCtxRef.current.inspectSnapshot(snapshotId, triggerMeta);
      } else {
        void bridgeRef.current?.enterSnapshotReplay(snapshotId, {
          triggerMeta,
          ifBarReplayActive: "stop",
        });
      }
    },
    [],
  );

  const handleOpenConclusionInAudit = useCallback(
    (conclusionId: string) => {
      if (onOpenConclusionInAudit) {
        onOpenConclusionInAudit(conclusionId);
        return;
      }
      if (workbenchCtxRef.current?.openConclusionInAudit) {
        workbenchCtxRef.current.openConclusionInAudit(conclusionId);
        return;
      }
      workbenchCtxRef.current?.setFocusedConclusionId?.(conclusionId);
      workbenchCtxRef.current?.setActiveWorkspaceMode?.("audit");
    },
    [onOpenConclusionInAudit],
  );

  // Sync Vela `chart.marks` parent/child trajectory groups & marks.
  useEffect(() => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const groups = buildAgentTrajectoryMarkGroups(locale);
    const marks = mapConclusionsToTimelineMarks(effectiveConclusions, {
      instrumentId: activeInstrumentId || undefined,
      locale,
      visible: trajectoryPrefs.masterVisible,
      cutoffTs: activeReplayCutoffTs,
    });
    bridge.setTrajectoryMarks(marks, groups, {
      [AGENT_TRAJECTORY_PARENT_GROUP_ID]: trajectoryPrefs.masterVisible,
      trade: trajectoryPrefs.groups.trade,
      gate: trajectoryPrefs.groups.gate,
      setup: trajectoryPrefs.groups.setup,
      noise: trajectoryPrefs.groups.noise,
    });
  }, [
    activeInstrumentId,
    activeReplayCutoffTs,
    bridgeVersion,
    effectiveConclusions,
    locale,
    mountedMode,
    trajectoryPrefs.groups,
    trajectoryPrefs.masterVisible,
  ]);

  // Subscribe to Vela `mark:click` events for trajectory marks & clusters.
  useEffect(() => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    return bridge.subscribeTrajectoryMarkClick((ev) => {
      if (!trajectoryPrefs.masterVisible) return;
      if (ev.ids.length > 1) {
        setClusterPickerIds(ev.ids);
        return;
      }
      const match = scopedTrajectoryConclusions.find((c) => c.conclusionId === ev.id);
      if (match) {
        selectTrajectoryConclusion(match);
      } else {
        setClusterPickerIds(null);
        setSelectedConclusionId(ev.id);
      }
    });
  }, [
    bridgeVersion,
    mountedMode,
    scopedTrajectoryConclusions,
    selectTrajectoryConclusion,
    trajectoryPrefs.masterVisible,
  ]);

  // Sync non-ACTIVE `SystemTradingMode` `Background` bands + per-run alert lines.
  useEffect(() => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const backgrounds = projectedModeBands.map((band) => band.background);
    const priceLines = buildGhostSetupPriceLines(selectedTrajectoryConclusion, locale, {
      visible: trajectoryPrefs.masterVisible && trajectoryPrefs.subLayers.runAlerts,
      cutoffTs: activeReplayCutoffTs,
    });
    bridge.setTrajectoryOverlay(backgrounds, priceLines);
  }, [
    activeReplayCutoffTs,
    bridgeVersion,
    locale,
    mountedMode,
    projectedModeBands,
    selectedTrajectoryConclusion,
    trajectoryPrefs.masterVisible,
    trajectoryPrefs.subLayers.runAlerts,
  ]);

  // Sync temporary read-only dashed `PositionTool` ghost setup box (never persisted).
  useEffect(() => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const showGhost =
      trajectoryPrefs.masterVisible &&
      trajectoryPrefs.subLayers.ghostSetup &&
      selectedTrajectoryConclusion !== null;
    const drawing = showGhost
      ? buildGhostSetupDrawing(selectedTrajectoryConclusion, {
          barDurationMs: timeframeToMs(activeTimeframe),
          cutoffTs: activeReplayCutoffTs,
        })
      : null;
    bridge.setGhostSetupDrawing(drawing);
  }, [
    activeReplayCutoffTs,
    activeTimeframe,
    bridgeVersion,
    mountedMode,
    selectedTrajectoryConclusion,
    trajectoryPrefs.masterVisible,
    trajectoryPrefs.subLayers.ghostSetup,
  ]);

  // Consume cross-view focus requests from Audit (`focusConclusionInTrade`).
  const pendingTrajectoryFocus = workbenchCtx?.pendingTrajectoryFocus ?? null;
  useEffect(() => {
    if (!pendingTrajectoryFocus) return;
    if (!bridgeRef.current) return;
    if (!trajectoryPrefs.masterVisible || !trajectoryPrefs.subLayers.floatingInspector) {
      updateTrajectoryPrefs({
        ...trajectoryPrefs,
        masterVisible: true,
        subLayers: {
          ...trajectoryPrefs.subLayers,
          floatingInspector: true,
        },
      });
    }
    setClusterPickerIds(null);
    setSelectedConclusionId(pendingTrajectoryFocus.conclusionId);
    bridgeRef.current.centerOnTimestamp(
      pendingTrajectoryFocus.centerTs,
      DEFAULT_TRAJECTORY_FOCUS_SPAN_MS,
    );
    setTrajectoryVisibleRange(bridgeRef.current.getVisibleRange() ?? null);
    workbenchCtxRef.current?.clearPendingTrajectoryFocus?.();
  }, [bridgeVersion, pendingTrajectoryFocus, trajectoryPrefs, updateTrajectoryPrefs]);

  const handleExitSnapshotReplay = useCallback(async () => {
    try {
      await bridgeRef.current?.exitSnapshotReplay();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onReplayExitFailedRef.current?.(msg);
      workspaceRef.current?.toast?.(msg, "error");
      refreshReplaySnapshot();
      return;
    }
    refreshReplaySnapshot();
    if (onExitSnapshotReplayRef.current) {
      onExitSnapshotReplayRef.current();
    } else {
      workbenchCtxRef.current?.exitSnapshotReplay?.();
    }
  }, [refreshReplaySnapshot]);

  const handleToggleReplay = useCallback(async () => {
    const ws = workspaceRef.current;
    if (!ws) return;
    if (ws.replay.state.active) {
      ws.replay.stop();
      refreshReplaySnapshot();
      return;
    }
    if (snapshotReplayStateRef.current.active || effectiveSnapshotId) {
      return;
    }
    const bounds = ws.replay.bounds;
    if (!bounds || bounds.last <= bounds.first) return;
    const midpoint = Math.floor((bounds.first + bounds.last) / 2);
    if (bridgeRef.current) {
      await bridgeRef.current.startBarReplay({ from: midpoint });
    } else {
      await ws.replay.start({ from: midpoint });
    }
    refreshReplaySnapshot();
  }, [effectiveSnapshotId, refreshReplaySnapshot]);

  const handleToggleReplayPlay = useCallback(() => {
    const ws = workspaceRef.current;
    if (!ws || !ws.replay.state.active) return;
    if (ws.replay.state.playing) {
      ws.replay.pause();
    } else {
      ws.replay.play(1000);
    }
    refreshReplaySnapshot();
  }, [refreshReplaySnapshot]);

  const handleStepReplay = useCallback(() => {
    const ws = workspaceRef.current;
    if (!ws || !ws.replay.state.active) return;
    ws.replay.step();
    refreshReplaySnapshot();
  }, [refreshReplaySnapshot]);

  const handleSelectWatchlistInstrument = useCallback((targetInstrumentId: string) => {
    const ws = workspaceRef.current;
    const activeCell = ws?.active ?? ws?.cells()[0];
    if (
      activeCell &&
      !snapshotReplayStateRef.current.active &&
      typeof activeCell.setSymbol === "function" &&
      activeCell.symbol !== targetInstrumentId
    ) {
      activeCell.setSymbol(targetInstrumentId);
    }
    workbenchCtxRef.current?.setInstrumentId(targetInstrumentId);
  }, []);

  const registeredVenueList = Array.from(
    new Set([
      ...venues.filter((v) => v.status === "ACTIVE").map((v) => v.venue.toLowerCase()),
      ...providersRef.current.keys(),
    ]),
  );

  const isSnapshotReplayActive = snapshotReplayState.active || Boolean(effectiveSnapshotId);

  useEffect(() => {
    if (!isSnapshotReplayActive) return;
    setWakeupComposerOpen(false);
    setWakeupPickBannerOpen(false);
    setOpenTopbarMenu(null);
    setManageAiOpen(false);
    bridgeRef.current?.setWakeupPickMode("off");
  }, [isSnapshotReplayActive]);

  const useFloatingWakeupComposer = isChartFullscreen || isNarrowViewport;

  const handleCloseWakeupComposer = useCallback(
    (restoreFocus: boolean) => {
      setWakeupComposerOpen(false);
      if (restoreFocus) {
        if (useFloatingWakeupComposer) {
          document.querySelector<HTMLButtonElement>('[data-testid="floating-mini-wakeup-btn"]')?.focus();
        } else {
          wakeupTriggerBtnRef.current?.focus();
        }
      }
    },
    [useFloatingWakeupComposer],
  );

  const handleStartWakeupPick = useCallback(() => {
    if (isSnapshotReplayActive) return;
    wakeupPickPrevSelectionRef.current = wakeupSelectionRef.current;
    setWakeupComposerOpen(false);
    setWakeupPickBannerOpen(true);
    bridgeRef.current?.setWakeupPickMode(wakeupPickKind);
  }, [isSnapshotReplayActive, wakeupPickKind]);

  const handleWakeupPickKindChange = useCallback((kind: "single" | "range") => {
    setWakeupPickKind(kind);
    bridgeRef.current?.setWakeupPickMode(kind);
  }, []);

  const handleWakeupPickDone = useCallback(() => {
    wakeupPickPrevSelectionRef.current = null;
    setWakeupPickBannerOpen(false);
    bridgeRef.current?.setWakeupPickMode("off");
    setWakeupComposerOpen(true);
  }, []);

  const handleWakeupPickCancel = useCallback(() => {
    const prev = wakeupPickPrevSelectionRef.current;
    wakeupPickPrevSelectionRef.current = null;
    setWakeupPickBannerOpen(false);
    bridgeRef.current?.setWakeupPickMode("off");
    bridgeRef.current?.setChartWakeupSelection(prev);
    wakeupTriggerBtnRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!wakeupPickBannerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (!wakeupPickBannerOpenRef.current) return;
      event.preventDefault();
      handleWakeupPickCancel();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [wakeupPickBannerOpen, handleWakeupPickCancel]);

  const effectiveWakeupFocus = workbenchCtx?.wakeupFocus ?? localWakeupFocus;
  const effectiveRecentWakeups = workbenchCtx?.recentWakeups ?? localRecentWakeups;
  const effectiveWebhookState =
    workbenchCtx?.webhookState !== undefined
      ? workbenchCtx.webhookState
      : localWebhookState;
  const activeWakeup = effectiveWakeupFocus.activeWakeup;
  const hasInProgressWakeup = Boolean(activeWakeup && activeWakeup.status !== "COMPLETED");

  const activeAccountMode = useMemo(() => {
    const matched = workbenchCtx?.subAccounts?.find(
      (sa) => sa.subAccountId === workbenchCtx.activeSubAccountId,
    );
    return matched?.mode ?? workbenchCtx?.accountSummary?.config.mode ?? null;
  }, [
    workbenchCtx?.subAccounts,
    workbenchCtx?.activeSubAccountId,
    workbenchCtx?.accountSummary,
  ]);

  const activeWsCell = workspaceRef.current?.active;
  const currentWakeupInstrumentId = (() => {
    void bridgeVersion;
    void focusedMarketVersion;
    const activeSym = activeWsCell?.symbol;
    if (activeSym) {
      const resolved = resolveInstrumentForSymbol(activeSym, instruments);
      return resolved?.instrumentId ?? activeSym;
    }
    return (
      workbenchCtx?.instrumentId ??
      initialSymbol ??
      instruments[0]?.instrumentId ??
      ""
    );
  })();
  const currentWakeupTimeframe: Timeframe = (() => {
    void bridgeVersion;
    void focusedMarketVersion;
    const activeTf = activeWsCell?.timeframe;
    if (activeTf) {
      const mapped = velaTimeframeToTalaria(activeTf);
      if (mapped) return mapped;
    }
    return workbenchCtx?.timeframe ?? initialTimeframe;
  })();
  const latestBarTs = workbenchCtx?.bars?.length
    ? workbenchCtx.bars[workbenchCtx.bars.length - 1]!.tsEvent
    : null;

  const handleClearWakeupFocus = useCallback(async () => {
    if (workbenchCtx?.clearActiveWakeupFocus) {
      await workbenchCtx.clearActiveWakeupFocus();
      return;
    }
    if (gatewayClient.clearActiveWakeupFocus) {
      const next = await gatewayClient.clearActiveWakeupFocus();
      setLocalWakeupFocus(next);
    }
  }, [gatewayClient, workbenchCtx]);

  const handleMarkWakeupCompleted = useCallback(
    async (wakeupId: string) => {
      const payload = {
        status: "COMPLETED" as const,
        closeWithoutConclusion: true,
      };
      if (workbenchCtx?.updateWakeupStatus) {
        await workbenchCtx.updateWakeupStatus(wakeupId, payload);
        return;
      }
      if (!gatewayClient.updateWakeupStatus) return;
      const updated = await gatewayClient.updateWakeupStatus(wakeupId, payload);
      setLocalRecentWakeups((prev) => {
        const next = prev.map((item) => (item.wakeupId === updated.wakeupId ? updated : item));
        setLocalWakeupFocus((cur) => {
          const nextActive =
            cur.activeWakeup?.wakeupId === updated.wakeupId ? updated : cur.activeWakeup;
          return {
            status: nextActive ? nextActive.status : cur.status,
            activeWakeup: nextActive,
            waitingCount: next.filter((item) => item.status === "WAITING_AGENT").length,
          };
        });
        return next;
      });
    },
    [gatewayClient, workbenchCtx],
  );

  const openCollabPanel = useCallback((tab?: CollabPanelTab) => {
    if (tab) {
      setCollabTab(tab);
    }
    if (workspaceRef.current) {
      openTalariaSidePanel(workspaceRef.current.root, TALARIA_SIDE_PANEL_IDS.collab, true);
    }
  }, []);

  const isDark = theme === "dark";
  const borderColor = isDark ? "rgba(148, 163, 184, 0.2)" : "rgba(15, 23, 42, 0.14)";
  const barBg = isDark ? "#0f172a" : "#f8fafc";
  const textColor = isDark ? "#e2e8f0" : "#0f172a";
  const mutedColor = isDark ? "#94a3b8" : "#475569";
  const surfaceBg = isDark ? "#0b1120" : "#ffffff";

  const latestFundingRecord = workbenchCtx?.latestDerivatives?.funding_rate;
  const openConnectModal = useCallback(() => {
    if (workbenchCtxRef.current?.openExternalAiConnect) {
      workbenchCtxRef.current.openExternalAiConnect();
      return;
    }
    setLocalExternalAiConnectOpen(true);
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || mountedMode !== "vela") return;
    const measure = () => {
      const hostRect = container.getBoundingClientRect();
      const topbarEl = container.querySelector<HTMLElement>(".vela-widget-topbar");
      const toolbarEl = container.querySelector<HTMLElement>(".vela-ws-toolbar");
      if (hostRect.width > 0) {
        const topbarRect = topbarEl?.getBoundingClientRect();
        const toolbarRect = toolbarEl?.getBoundingClientRect();
        const nextCanvasTop =
          topbarRect && topbarRect.height > 0
            ? Math.max(8, Math.round(topbarRect.bottom - hostRect.top + 6))
            : 8;
        const nextCanvasLeft =
          toolbarRect && toolbarRect.width > 0
            ? Math.max(8, Math.round(toolbarRect.right - hostRect.left + 8))
            : 12;
        setCanvasInsets((prev) =>
          prev.top === nextCanvasTop && prev.left === nextCanvasLeft
            ? prev
            : { top: nextCanvasTop, left: nextCanvasLeft },
        );
      }
      const legendEl = container.querySelector<HTMLElement>(".vela-legend, [data-vela-legend]");
      if (!legendEl || hostRect.width <= 0) {
        setFundingOverlayOffset((prev) =>
          prev.left === 52 && prev.top === 100 ? prev : { left: 52, top: 100 },
        );
        return;
      }
      const legendRect = legendEl.getBoundingClientRect();
      if (legendRect.height <= 0) {
        setFundingOverlayOffset((prev) =>
          prev.left === 52 && prev.top === 100 ? prev : { left: 52, top: 100 },
        );
        return;
      }
      const nextLeft = Math.max(48, Math.round(legendRect.left - hostRect.left));
      const nextTop = Math.max(36, Math.round(legendRect.bottom - hostRect.top + 4));
      setFundingOverlayOffset((prev) =>
        prev.left === nextLeft && prev.top === nextTop ? prev : { left: nextLeft, top: nextTop },
      );
    };
    let rafId: number | null = null;
    const scheduleMeasure = () => {
      if (typeof requestAnimationFrame === "undefined") {
        measure();
        return;
      }
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
      rafId = requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };
    measure();
    scheduleMeasure();
    if (typeof ResizeObserver === "undefined") {
      return () => {
        if (rafId !== null && typeof cancelAnimationFrame !== "undefined") {
          cancelAnimationFrame(rafId);
        }
      };
    }
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    const initialTopbar = container.querySelector<HTMLElement>(".vela-widget-topbar");
    const initialLegend = container.querySelector<HTMLElement>(".vela-legend, [data-vela-legend]");
    if (initialTopbar) observer.observe(initialTopbar);
    if (initialLegend) observer.observe(initialLegend);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame !== "undefined") {
        cancelAnimationFrame(rafId);
      }
      observer.disconnect();
    };
  }, [mountedMode, latestFundingRecord?.value, locale, activeTaskBannerKind]);

  const handleCloseTopbarMenu = useCallback(
    (menu: TalariaTopbarMenuId, restoreFocus: boolean) => {
      setOpenTopbarMenu((prev) => (prev === menu ? null : prev));
      if (!restoreFocus) return;
      if (menu === "wakeup-summary") {
        wakeupSummaryBtnRef.current?.focus();
        return;
      }
      const wsRoot = workspaceRef.current?.root;
      if (!wsRoot) return;
      const actionId =
        menu === "layers"
          ? TALARIA_ACTION_IDS.layers
          : menu === "replay"
            ? TALARIA_ACTION_IDS.replay
            : TALARIA_ACTION_IDS.more;
      getTalariaTopbarActionAnchor(wsRoot, actionId)?.focus();
    },
    [],
  );

  const handleCloseManageAiDialog = useCallback((restoreFocus: boolean) => {
    setManageAiOpen(false);
    if (!restoreFocus) return;
    const wsRoot = workspaceRef.current?.root;
    if (wsRoot) {
      getTalariaTopbarActionAnchor(wsRoot, TALARIA_ACTION_IDS.more)?.focus();
    }
  }, []);

  const replayBlockedTooltip =
    snapshotReplayState.active || effectiveSnapshotId
      ? copy.replayBlockedTooltip
      : activeBacktestReplay
        ? copy.replayBlockedByBacktestTooltip
        : undefined;
  const canStartBarReplay =
    replayState.hasBounds &&
    !snapshotReplayState.active &&
    !effectiveSnapshotId &&
    !activeBacktestReplay;

  const isSnapshotLoading =
    isSnapshotReplayActive && !(snapshotReplayState.active && snapshotReplayState.snapshot);

  const taskBannerItems: TaskBannerItem[] = [];
  if (snapshotReplayState.active && snapshotReplayState.snapshot) {
    const snapshot = snapshotReplayState.snapshot;
    taskBannerItems.push({
      kind: "snapshot",
      badge: copy.snapshotReplayBadge,
      summary: snapshot.snapshotId,
      render: () => (
        <div
          className={`task-banner is-snapshot vela-snapshot-replay-banner snapshot-replay-banner${
            snapshotReplayState.parameterSource === "CURRENT_CONFIG_FALLBACK" ? " is-fallback" : ""
          }`}
          data-testid="vela-snapshot-replay-banner"
          role="status"
        >
          <div className="task-banner-info snapshot-replay-info">
            <span
              className="task-banner-badge is-snapshot snapshot-replay-badge"
              data-testid="vela-snapshot-replay-badge"
            >
              {copy.snapshotReplayBadge}
            </span>
            <span
              className="mono-small task-banner-meta-primary snapshot-replay-id"
              data-testid="vela-snapshot-replay-id"
              title={snapshot.snapshotId}
            >
              {snapshot.snapshotId}
            </span>
            <span
              className="task-banner-meta snapshot-replay-meta"
              title={`${copy.snapshotReplayCutoff}: ${formatLocalTimestamp(snapshot.cutoffTs)}`}
            >
              {copy.snapshotReplayCutoff}: {formatLocalTimestamp(snapshot.cutoffTs)}
            </span>
            <span
              className="task-banner-meta snapshot-replay-meta"
              title={`${copy.snapshotReplayReason}: ${
                workbenchCtx?.messages.localizeSnapshotReason(snapshot.reason) ?? snapshot.reason
              }`}
            >
              {copy.snapshotReplayReason}:{" "}
              {workbenchCtx?.messages.localizeSnapshotReason(snapshot.reason) ?? snapshot.reason}
            </span>
            <span
              className={`task-banner-chip snapshot-replay-param-badge ${
                snapshotReplayState.parameterSource === "CURRENT_CONFIG_FALLBACK"
                  ? "is-fallback"
                  : "is-recorded"
              }`}
              data-testid="vela-snapshot-replay-param-source"
              data-parameter-source={snapshotReplayState.parameterSource ?? "SNAPSHOT_CONTEXT"}
            >
              {snapshotReplayState.parameterSource === "CURRENT_CONFIG_FALLBACK"
                ? copy.snapshotReplayFallback
                : (workbenchCtx?.messages.snapshotReplayContextCount(
                    snapshotReplayState.pluginContext.length,
                  ) ??
                  (isZh
                    ? `快照插件上下文 (${snapshotReplayState.pluginContext.length})`
                    : `Snapshot Plugin Context (${snapshotReplayState.pluginContext.length})`))}
            </span>
            {snapshotReplayState.triggerBarTs !== null && (
              <span
                className="task-banner-chip vela-snapshot-trigger-badge"
                data-testid="vela-snapshot-replay-trigger"
                title={`${copy.snapshotReplayTriggerBar}: ${formatLocalTimestamp(
                  snapshotReplayState.triggerBarTs,
                )}${snapshotReplayState.triggerLabel ? ` · ${snapshotReplayState.triggerLabel}` : ""}`}
              >
                {copy.snapshotReplayTriggerBar}:{" "}
                {formatLocalTimestamp(snapshotReplayState.triggerBarTs)}
                {snapshotReplayState.triggerLabel ? ` · ${snapshotReplayState.triggerLabel}` : ""}
              </span>
            )}
            {snapshotReplayState.pluginWarnings.length > 0 && (
              <span
                className="task-banner-chip is-warn snapshot-replay-warn-badge"
                data-testid="vela-snapshot-replay-warnings"
                data-tooltip={snapshotReplayState.pluginWarnings.join("\n")}
                data-tooltip-placement="bottom"
              >
                {workbenchCtx?.messages.snapshotReplayPluginWarnings(
                  snapshotReplayState.pluginWarnings.length,
                ) ??
                  (isZh
                    ? `${snapshotReplayState.pluginWarnings.length} 条警告`
                    : `${snapshotReplayState.pluginWarnings.length} warnings`)}
              </span>
            )}
            {snapshotReplayState.chartOccluded && snapshotReplayState.recoveryError && (
              <span
                className="task-banner-chip is-error snapshot-replay-error-badge"
                data-testid="vela-snapshot-replay-recovery-error"
                role="alert"
                title={snapshotReplayState.recoveryError}
              >
                {snapshotReplayState.recoveryError}
              </span>
            )}
            <span
              className="task-banner-meta snapshot-replay-meta"
              data-testid="vela-snapshot-replay-lock-status"
              title={copy.snapshotReplayLocked}
            >
              {copy.snapshotReplayLocked}
            </span>
          </div>
          <div className="task-banner-actions">
            <button
              type="button"
              className="btn-secondary btn-xs task-banner-btn snapshot-replay-exit-btn"
              data-testid="vela-snapshot-replay-exit-btn"
              onClick={() => void handleExitSnapshotReplay()}
            >
              {copy.snapshotReplayExit}
            </button>
          </div>
        </div>
      ),
    });
  }
  if (activeBacktestReplay) {
    taskBannerItems.push({
      kind: "backtest",
      badge: copy.backtestReplayBadge,
      summary: `${activeBacktestReplay.instrumentId} · ${activeBacktestReplay.timeframe}`,
      render: () => (
        <div
          className="task-banner is-backtest vela-backtest-replay-banner backtest-replay-banner"
          data-testid="vela-backtest-replay-banner"
          role="status"
        >
          <div className="task-banner-info backtest-replay-info">
            <span
              className="task-banner-badge is-backtest backtest-replay-badge"
              data-testid="vela-backtest-replay-badge"
            >
              {copy.backtestReplayBadge}
            </span>
            <span
              className="mono-small task-banner-meta-primary backtest-replay-market"
              data-testid="vela-backtest-replay-market"
            >
              {activeBacktestReplay.instrumentId} · {activeBacktestReplay.timeframe}
            </span>
            <span
              className="task-banner-meta backtest-replay-meta"
              data-testid="vela-backtest-replay-trades"
            >
              {copy.backtestReplayTradesCount(activeBacktestReplay.trades.length)}
            </span>
            <span
              className={`mono-small task-banner-meta backtest-replay-return ${
                Number(activeBacktestReplay.metrics.netReturnPct) >= 0 ? "is-up" : "is-down"
              }`}
              data-testid="vela-backtest-replay-return"
            >
              {copy.backtestReplayNetReturn(
                formatSignedReadableDecimal(activeBacktestReplay.metrics.netReturnPct, 2),
              )}
            </span>
            <span
              className="mono-small task-banner-meta backtest-replay-run-id"
              data-testid="vela-backtest-replay-run-id"
            >
              {activeBacktestReplay.runId}
            </span>
          </div>
          <div className="task-banner-actions backtest-replay-actions">
            {workbenchCtx?.setActiveWorkspaceMode && (
              <button
                type="button"
                className="btn-secondary btn-xs task-banner-btn"
                data-testid="vela-backtest-replay-open-lab-btn"
                onClick={() => workbenchCtx.setActiveWorkspaceMode?.("lab")}
              >
                {copy.backtestReplayOpenLab}
              </button>
            )}
            <button
              type="button"
              className="btn-secondary btn-xs task-banner-btn backtest-replay-exit-btn"
              data-testid="vela-backtest-replay-exit-btn"
              onClick={() => {
                bridgeRef.current?.exitBacktestTradeReplay();
                workbenchCtx?.exitBacktestTradeReplay?.();
              }}
            >
              {copy.backtestReplayExit}
            </button>
          </div>
        </div>
      ),
    });
  }
  if (!isSnapshotLoading && replayState.active) {
    taskBannerItems.push({
      kind: "bar-replay",
      badge: hostMessages.toolbarMenus.replayBarBannerBadge,
      summary:
        replayState.cursorTime !== null
          ? `${formatLocalTimestamp(replayState.cursorTime)} (${replayState.remaining})`
          : hostMessages.toolbarMenus.replayBarBannerBadge,
      render: () => (
        <div
          className="task-banner is-bar-replay vela-bar-replay-banner"
          data-testid="vela-bar-replay-banner"
          role="status"
        >
          <div className="task-banner-info vela-bar-replay-info">
            <span className="task-banner-badge is-bar-replay vela-bar-replay-badge">
              {hostMessages.toolbarMenus.replayBarBannerBadge}
            </span>
            {replayState.cursorTime !== null && (
              <span data-testid="vela-replay-cursor" className="mono-small task-banner-meta">
                {formatLocalTimestamp(replayState.cursorTime)} ({replayState.remaining})
              </span>
            )}
          </div>
          <div className="task-banner-actions vela-bar-replay-actions">
            <button
              type="button"
              className="btn-secondary btn-xs task-banner-btn"
              data-testid="vela-replay-play"
              onClick={handleToggleReplayPlay}
            >
              {replayState.playing ? copy.replayPause : copy.replayPlay}
            </button>
            <button
              type="button"
              className="btn-secondary btn-xs task-banner-btn"
              data-testid="vela-replay-step"
              onClick={handleStepReplay}
            >
              {copy.replayStep}
            </button>
            <button
              type="button"
              className="btn-secondary btn-xs task-banner-btn"
              data-testid="vela-bar-replay-exit"
              onClick={() => void handleToggleReplay()}
            >
              {copy.replayStop}
            </button>
          </div>
        </div>
      ),
    });
  }
  if (!isSnapshotLoading && wakeupPickBannerOpen) {
    taskBannerItems.push({
      kind: "pick",
      badge: wakeupT.pickBannerBadge,
      summary: wakeupSelection?.anchor.label ?? wakeupT.pickBannerEmpty,
      render: () => (
        <WakeupPickBanner
          locale={locale}
          pickKind={wakeupPickKind}
          pickMode={wakeupPickMode}
          selection={wakeupSelection}
          onPickKindChange={handleWakeupPickKindChange}
          onClearSelection={() => {
            setWakeupAckMismatchKey(null);
            bridgeRef.current?.clearWakeupSelection();
          }}
          onDone={handleWakeupPickDone}
          onCancel={handleWakeupPickCancel}
        />
      ),
    });
  }
  if (!isSnapshotLoading && hasInProgressWakeup && activeWakeup) {
    taskBannerItems.push({
      kind: "wakeup",
      badge: wakeupT.activeBannerBadge,
      summary: activeWakeup.anchor.label,
      render: () => (
        <ActiveWakeupBanner
          locale={locale}
          activeWakeup={activeWakeup}
          onInspectSnapshot={workbenchCtx?.inspectSnapshot}
          onClearFocus={handleClearWakeupFocus}
          plugins={effectivePlugins}
        />
      ),
    });
  }

  const resolveTopbarMenuAnchor = (actionId: string): HTMLElement | null => {
    const ws = workspaceRef.current;
    if (!ws) return null;
    const primary = getTalariaTopbarActionAnchor(ws.root, actionId);
    if (primary && primary.getBoundingClientRect().width > 0) {
      return primary;
    }
    return getTalariaTopbarActionAnchor(ws.root, TALARIA_ACTION_IDS.more) ?? primary;
  };

  const wakeupComposerPopoverEl = (
    <WakeupComposerPopover
      open={wakeupComposerOpen && !isSnapshotReplayActive}
      floating={useFloatingWakeupComposer}
      locale={locale}
      theme={theme}
      instrumentId={currentWakeupInstrumentId}
      timeframe={currentWakeupTimeframe}
      latestBarTs={latestBarTs}
      accountMode={activeAccountMode}
      selection={wakeupSelection}
      analysisMode={wakeupAnalysisMode}
      note={wakeupNote}
      feedback={wakeupFeedback}
      acknowledgedMismatchKey={wakeupAckMismatchKey}
      disabled={isSnapshotReplayActive}
      gatewayClient={gatewayClient}
      externalAgentActivity={externalAgentActivity}
      recentWakeups={effectiveRecentWakeups}
      webhookState={effectiveWebhookState}
      onAnalysisModeChange={setWakeupAnalysisMode}
      onNoteChange={setWakeupNote}
      onFeedbackChange={setWakeupFeedback}
      onAcknowledgeMismatch={setWakeupAckMismatchKey}
      onStartPick={handleStartWakeupPick}
      onClearSelection={() => {
        setWakeupAckMismatchKey(null);
        bridgeRef.current?.clearWakeupSelection();
      }}
      onClose={handleCloseWakeupComposer}
      onSentOnline={(_wakeup, message) => {
        setWakeupComposerOpen(false);
        workspaceRef.current?.toast?.(message, "success");
      }}
      onWakeupStateUpdated={(nextFocus, created) => {
        setLocalWakeupFocus(nextFocus);
        setLocalRecentWakeups((prev) => [
          created,
          ...prev.filter((w) => w.wakeupId !== created.wakeupId),
        ]);
      }}
      onTriggerWakeup={workbenchCtx?.triggerWakeup}
      onOpenConnectModal={openConnectModal}
      onOpenCollabPanel={(tab) => {
        setWakeupComposerOpen(false);
        openCollabPanel(tab);
      }}
      plugins={effectivePlugins}
    />
  );

  const workspace = workspaceRef.current;
  const canvasCell = snapshotReplayState.active
    ? workspace?.cells().find(cell => cell.id === snapshotReplayState.cellId)
    : workspace?.active ?? workspace?.cells()[0];
  return (
    <CanvasCollaboration
      cell={mountedMode === "vela" && !snapshotReplayState.chartOccluded &&
        snapshotReplayState.phase !== "entering" && snapshotReplayState.phase !== "exiting" &&
        Boolean(effectiveSnapshotId) === snapshotReplayState.active ? canvasCell : undefined}
      bridge={bridgeRef.current}
      replay={replayState.active || snapshotReplayState.active || Boolean(workbenchCtx?.activeBacktestReplay)}
      cutoff={activeReplayCutoffTs}
      snapshotId={snapshotReplayState.snapshotId ?? undefined}
      blocked={() => Boolean(isReplayLocked || workspaceRef.current?.replay.state.active ||
        snapshotReplayStateRef.current.active || workbenchCtx?.isAnyReplayActive)}
      openInbox={() => { if (workspace?.root) openTalariaSidePanel(workspace.root, TALARIA_SIDE_PANEL_IDS.drafts, true); }}>
    <section
      className={`vela-workbench-host theme-${theme}`}
      data-testid="vela-workbench-host"
      data-theme={theme}
      data-locale={toVelaLocale(locale)}
      data-mode={mountedMode}
      data-snapshot-replay={snapshotReplayState.active ? "true" : "false"}
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "100%",
        minWidth: 0,
        minHeight: 0,
        overflow: "hidden",
        background: surfaceBg,
        color: textColor,
      }}
    >
      <TaskBannerStack
        locale={locale}
        items={taskBannerItems}
        onActiveKindChange={setActiveTaskBannerKind}
      />

      {instruments.length === 0 && (
        <div
          data-testid="vela-empty-instruments"
          role="status"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "8px 12px",
            borderBottom: `1px solid ${borderColor}`,
            background: isDark ? "rgba(245, 158, 11, 0.1)" : "rgba(245, 158, 11, 0.08)",
            fontSize: 12,
          }}
        >
          <div>
            <strong>{copy.emptyInstrumentsTitle}</strong>
            <span style={{ marginLeft: 8, color: mutedColor }}>{copy.emptyInstrumentsBody}</span>
          </div>
          {onOpenDownloads && (
            <button type="button" className="btn-secondary btn-xs" onClick={onOpenDownloads}>
              {copy.openDownloads}
            </button>
          )}
        </div>
      )}

      {instruments.length > 0 &&
        loadingCount === 0 &&
        lastBarsLoaded !== null &&
        lastBarsLoaded.barCount === 0 &&
        !(
          workbenchCtx?.loadedMarket?.instrumentId === lastBarsLoaded.instrumentId &&
          workbenchCtx.bars.length > 0
        ) && (
          <div
            data-testid="vela-empty-bars"
            role="status"
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "6px 12px",
              borderBottom: `1px solid ${borderColor}`,
              background: isDark ? "rgba(56, 189, 248, 0.1)" : "rgba(56, 189, 248, 0.08)",
              fontSize: 12,
            }}
          >
            <div>
              <strong>{copy.emptyBarsTitle}</strong>
              <span style={{ marginLeft: 8, color: mutedColor }}>
                ({lastBarsLoaded.instrumentId}) {copy.emptyBarsBody}
              </span>
            </div>
            {onOpenDownloads && (
              <button type="button" className="btn-secondary btn-xs" onClick={onOpenDownloads}>
                {copy.openDownloads}
              </button>
            )}
          </div>
        )}

      <div
        style={
          {
            position: "relative",
            flex: "1 1 auto",
            minWidth: 0,
            minHeight: 0,
            width: "100%",
            "--talaria-canvas-top": `${canvasInsets.top}px`,
            "--talaria-canvas-left": `${canvasInsets.left}px`,
          } as React.CSSProperties
        }
      >
        <div
          ref={containerRef}
          data-testid="vela-workspace-container"
          style={{ width: "100%", height: "100%", minWidth: 0, minHeight: 0 }}
        />

        {latestFundingRecord?.value && (
          <div
            className="chart-funding-overlay mono-small"
            data-testid="chart-funding-overlay"
            aria-label={hostMessages.fundingOverlayAria}
            title={`${hostMessages.derivFunding}${
              latestFundingRecord.fundingIntervalHours
                ? hostMessages.fundingIntervalLabel(latestFundingRecord.fundingIntervalHours)
                : ""
            }`}
            style={{
              left: fundingOverlayOffset.left,
              top: fundingOverlayOffset.top,
            }}
          >
            <span>
              {hostMessages.fundingRateShortLabel} {formatFundingPct(latestFundingRecord.value)}
            </span>
            {latestFundingRecord.nextFundingTs !== undefined && (
              <span className="chart-funding-settle">
                · {hostMessages.nextFundingShortLabel}{" "}
                {formatLocalMinuteLabel(latestFundingRecord.nextFundingTs)}
              </span>
            )}
          </div>
        )}

        {loadingCount > 0 && (
          <div
            className="vela-loading-pill"
            data-testid="vela-loading-state"
            role="status"
            aria-live="polite"
          >
            {copy.loading}
          </div>
        )}

        {mountedMode === "vela" &&
          bridgeRef.current &&
          workspaceRef.current?.cells().map((cell) => (
            <AnnotationLabelOverlay
              key={cell.id}
              bridge={bridgeRef.current}
              cell={cell}
              locale={locale}
            />
          ))}

        {mountedMode === "vela" && (() => {
          if (
            snapshotReplayState.phase === "entering" ||
            snapshotReplayState.phase === "exiting" ||
            Boolean(effectiveSnapshotId) !== snapshotReplayState.active ||
            (Boolean(effectiveSnapshotId) &&
              snapshotReplayState.snapshotId !== effectiveSnapshotId)
          ) {
            return null;
          }
          const cells = workspaceRef.current?.cells() ?? [];
          const snapshotTargetCell =
            snapshotReplayState.active && snapshotReplayState.cellId
              ? (cells.find((cell) => cell.id === snapshotReplayState.cellId) ?? null)
              : null;
          if (snapshotReplayState.active && snapshotReplayState.cellId && !snapshotTargetCell) {
            return null;
          }
          const hudCell =
            snapshotTargetCell ??
            workspaceRef.current?.active ??
            cells.find((cell) => cell.id === activeCellId) ??
            cells[0] ??
            null;
          if (!hudCell) return null;
          const backtestReplay = workbenchCtx?.activeBacktestReplay ?? null;
          const hudInstrumentId = snapshotReplayState.active
            ? (snapshotReplayState.snapshot?.instrumentId ?? "")
            : backtestReplay
              ? backtestReplay.instrumentId
              : activeInstrumentId;
          const hudCutoffTs = snapshotReplayState.active
            ? (snapshotReplayState.snapshot?.cutoffTs ?? null)
            : replayState.active
              ? bridgeRef.current?.getCellOverlaySnapshot?.(hudCell.id)?.cutoffTs ?? null
              : activeReplayCutoffTs;
          if (replayState.active && hudCutoffTs === null) return null;
          if (snapshotReplayState.active && (!hudInstrumentId || hudCutoffTs === null)) {
            return null;
          }
          if (backtestReplay && (!hudInstrumentId || hudCutoffTs === null)) {
            return null;
          }
          const regimePlugin = effectivePlugins.find(
            (plugin) => plugin.manifest.id === "indicator.market-regime",
          );
          const pluginConfigVersion = regimePlugin
            ? `${regimePlugin.manifest.version}:${regimePlugin.config?.enabled !== false ? 1 : 0}:${JSON.stringify(regimePlugin.config?.params ?? {})}`
            : "none";
          return (
            <MultiTfClimateHudOverlay
              gatewayClient={gatewayClient}
              cell={hudCell}
              cellId={hudCell.id}
              instrumentId={hudInstrumentId}
              instruments={instruments}
              locale={locale}
              theme={theme}
              cutoffTs={hudCutoffTs}
              pluginConfigVersion={pluginConfigVersion}
              {...(snapshotReplayState.active
                ? { climateSummary: snapshotReplayState.climateSummary ?? null }
                : {})}
            />
          );
        })()}

        {mountedMode === "vela" && (
          <button
            type="button"
            className={`clean-signal-mode-btn${cleanSignalMode ? " is-active" : ""}`}
            data-testid="clean-signal-mode-toggle"
            aria-pressed={cleanSignalMode}
            title={
              isZh
                ? cleanSignalMode
                  ? "当前净屏模式：隐藏 Tier-1 淡灰微点信号（点击恢复全量）"
                  : "开启净屏模式：隐藏 Tier-1 淡灰微点信号"
                : cleanSignalMode
                  ? "Clean Signal Mode on: hiding Tier-1 micro dots (click to show all)"
                  : "Enable Clean Signal Mode: hide Tier-1 micro dots"
            }
            onClick={handleToggleCleanSignalMode}
          >
            <Sparkles size={11} aria-hidden="true" />
            <span>{isZh ? (cleanSignalMode ? "净屏" : "全量") : cleanSignalMode ? "Clean" : "All"}</span>
          </button>
        )}

        {trajectoryPrefs.masterVisible && trajectoryPrefs.subLayers.modeBands && (
          <AgentTrajectoryModeBandLabels bands={projectedModeBands} locale={locale} />
        )}

        {trajectoryPrefs.masterVisible && selectedTrajectoryConclusion && (
          <AgentTrajectoryOverlayBadges
            conclusion={selectedTrajectoryConclusion}
            locale={locale}
            showGhostSetup={trajectoryPrefs.subLayers.ghostSetup}
            dockSide={trajectoryDockSide}
          />
        )}

        {trajectoryPrefs.masterVisible &&
          trajectoryPrefs.subLayers.floatingInspector &&
          selectedTrajectoryConclusion && (
            <AgentTrajectoryInspector
              conclusion={selectedTrajectoryConclusion}
              locale={locale}
              dockSide={trajectoryDockSide}
              showModeBandOffset={projectedModeBands.length > 0}
              onClose={() => {
                setSelectedConclusionId(null);
                workbenchCtxRef.current?.setFocusedConclusionId?.(null);
              }}
              onEnterSnapshotReplay={handleEnterConclusionSnapshotReplay}
              onOpenInAudit={handleOpenConclusionInAudit}
            />
          )}

        {trajectoryPrefs.masterVisible && clusterPickerItems.length > 0 && (
          <AgentTrajectoryClusterPicker
            items={clusterPickerItems}
            locale={locale}
            onSelect={selectTrajectoryConclusion}
            onClose={() => setClusterPickerIds(null)}
          />
        )}

        {mountedMode === "fallback" && (
          <div
            data-testid="vela-workspace-fallback"
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              padding: 16,
              textAlign: "center",
              color: mutedColor,
              fontSize: 12,
            }}
          >
            <div>{copy.fallbackTitle}</div>
            {mountError && <code>{mountError}</code>}
            <div data-testid="vela-fallback-providers">
              {isZh
                ? `数据源：${registeredVenueList.join("、") || "无"}`
                : `Providers: ${registeredVenueList.join(", ") || "none"}`}
            </div>
          </div>
        )}
      </div>

      {workbenchCtx && (
        <ExecutionTerminalDock
          expanded={terminalDockExpanded}
          onExpandedChange={handleTerminalDockExpandedChange}
        />
      )}

      {workbenchCtx &&
        portals.watchlist &&
        createPortal(
          <WatchlistPanel compactHeader onSelectInstrument={handleSelectWatchlistInstrument} />,
          portals.watchlist,
        )}
      {workbenchCtx &&
        portals.drafts &&
        createPortal(<ProposalDraftInboxPanel compactHeader />, portals.drafts)}
      {workbenchCtx &&
        portals.research &&
        createPortal(<ResearchPanel compactHeader />, portals.research)}
      {workbenchCtx &&
        portals.microstructure &&
        createPortal(<PerpMicrostructurePanel compactHeader />, portals.microstructure)}
      {workbenchCtx &&
        portals.execution &&
        createPortal(<ExecutionAccountPanel compactHeader />, portals.execution)}
      {portals.collab &&
        createPortal(
          <CollabSidePanel
            locale={locale}
            activeTab={collabTab}
            onTabChange={setCollabTab}
            gatewayClient={gatewayClient}
            wakeups={effectiveRecentWakeups}
            activeWakeup={activeWakeup}
            conclusions={effectiveConclusions}
            plugins={effectivePlugins}
            externalAgentActivity={externalAgentActivity}
            webhookState={effectiveWebhookState}
            onClearFocus={handleClearWakeupFocus}
            onMarkCompleted={handleMarkWakeupCompleted}
            onInspectSnapshot={workbenchCtx?.inspectSnapshot}
            onViewConclusion={handleOpenConclusionInAudit}
            onWebhookStateChange={setLocalWebhookState}
            onSaveWebhookConfig={workbenchCtx?.setWebhookConfig}
            onOpenConnectModal={openConnectModal}
          />,
          portals.collab,
        )}
      {workbenchCtx &&
        portals.alertsDockBody &&
        createPortal(<AlertsAuditPanel section={alertsDockState.section} />, portals.alertsDockBody)}
      {portals.trajectorySlot &&
        createPortal(
          <AgentTrajectoryControls
            locale={locale}
            prefs={trajectoryPrefs}
            groupCounts={trajectoryGroupCounts}
            visibleEventCount={visibleOrderedTrajectoryConclusions.length}
            activeEventIndex={activeTrajectoryEventIndex}
            onToggleMaster={handleToggleTrajectoryMaster}
            onToggleGroup={handleToggleTrajectoryGroup}
            onToggleSubLayer={handleToggleTrajectorySubLayer}
            onStep={handleStepTrajectory}
          />,
          portals.trajectorySlot,
        )}
      {portals.wakeupSlot &&
        createPortal(
          <div className="wakeup-trigger-anchor">
            <div
              className={`wakeup-split-btn${
                wakeupComposerOpen || wakeupPickBannerOpen ? " is-active" : ""
              }${hasInProgressWakeup ? " has-active-wakeup" : ""}${
                isSnapshotReplayActive ? " is-disabled" : ""
              }`}
              role="group"
              aria-label={wakeupT.triggerBtn}
            >
              <button
                ref={wakeupTriggerBtnRef}
                type="button"
                className="wakeup-trigger-entry-btn"
                data-testid="wakeup-composer-trigger"
                aria-haspopup="dialog"
                aria-expanded={wakeupComposerOpen}
                aria-label={wakeupT.triggerAria}
                disabled={isSnapshotReplayActive}
                title={isSnapshotReplayActive ? wakeupT.triggerDisabledTooltip : undefined}
                data-tooltip={isSnapshotReplayActive ? wakeupT.triggerDisabledTooltip : undefined}
                onClick={() => {
                  setOpenTopbarMenu(null);
                  setWakeupComposerOpen((prev) => !prev);
                }}
              >
                <span className="wakeup-sparkle-glyph" aria-hidden="true">✦</span>
                <span className="wakeup-trigger-label">{wakeupT.triggerBtn}</span>
                {hasInProgressWakeup && (
                  <span
                    className="wakeup-trigger-dot"
                    data-testid="wakeup-trigger-active-dot"
                    aria-hidden="true"
                  />
                )}
              </button>
              <button
                ref={wakeupSummaryBtnRef}
                type="button"
                className="wakeup-split-caret"
                data-testid="wakeup-summary-toggle"
                aria-haspopup="menu"
                aria-expanded={openTopbarMenu === "wakeup-summary"}
                aria-label={hostMessages.toolbarMenus.wakeupSummaryCaretAria}
                onClick={() => {
                  setWakeupComposerOpen(false);
                  setOpenTopbarMenu((prev) =>
                    prev === "wakeup-summary" ? null : "wakeup-summary",
                  );
                }}
              >
                <ChevronDown size={12} aria-hidden="true" />
              </button>
            </div>
            {!useFloatingWakeupComposer && wakeupComposerPopoverEl}
          </div>,
          portals.wakeupSlot,
        )}
      {portals.topbarMenuHost &&
        createPortal(
          <>
            {useFloatingWakeupComposer && wakeupComposerPopoverEl}
            {workbenchCtx && (
              <LayersPopover
                open={openTopbarMenu === "layers"}
                locale={locale}
                theme={theme}
                anchorEl={resolveTopbarMenuAnchor(TALARIA_ACTION_IDS.layers)}
                hostEl={workspaceRef.current?.root ?? null}
                activeSources={workbenchCtx.activeSources}
                overlays={workbenchCtx.overlays}
                view={workbenchCtx.overlayView}
                onView={workbenchCtx.setOverlayView}
                isReadOnly={
                  snapshotReplayState.active ||
                  replayState.active ||
                  Boolean(workbenchCtx.activeBacktestReplay)
                }
                onEditOverlayLifecycle={async (overlayId, lifecycle) => {
                  await workbenchCtx.editOverlayAsHuman(overlayId, { lifecycle });
                }}
                historyClient={snapshotReplayState.active || replayState.active || effectiveSnapshotReplayRequest || effectiveSnapshotId ? undefined : gatewayClient}
                instrumentId={activeInstrumentId}
                timeframe={activeTimeframe}
                onToggleSource={(source) => workbenchCtx.toggleSourceFilter(source)}
                onClose={(restore) => handleCloseTopbarMenu("layers", restore)}
              />
            )}
            <ReplayMenuPopover
              open={openTopbarMenu === "replay"}
              locale={locale}
              theme={theme}
              anchorEl={resolveTopbarMenuAnchor(TALARIA_ACTION_IDS.replay)}
              hostEl={workspaceRef.current?.root ?? null}
              inBarReplay={replayState.active}
              canStartReplay={canStartBarReplay}
              replayBlockedTooltip={replayBlockedTooltip}
              snapshotCount={workbenchCtx?.snapshots?.length ?? 0}
              onToggleBarReplay={() => void handleToggleReplay()}
              onOpenSnapshots={() => {
                if (workspaceRef.current) {
                  setTalariaAlertsDockOpen(workspaceRef.current.root, true, "snapshots");
                }
              }}
              onClose={(restore) => handleCloseTopbarMenu("replay", restore)}
            />
            <WakeupSummaryPopover
              open={openTopbarMenu === "wakeup-summary"}
              locale={locale}
              theme={theme}
              anchorEl={wakeupSummaryBtnRef.current}
              hostEl={workspaceRef.current?.root ?? null}
              recentWakeups={effectiveRecentWakeups}
              webhookState={effectiveWebhookState}
              disabled={isSnapshotReplayActive}
              plugins={effectivePlugins}
              onOpenComposer={() => {
                if (!isSnapshotReplayActive) {
                  setWakeupComposerOpen(true);
                }
              }}
              onOpenCollabPanel={(tab) => openCollabPanel(tab)}
              onInspectSnapshot={workbenchCtx?.inspectSnapshot}
              onClose={(restore) => handleCloseTopbarMenu("wakeup-summary", restore)}
            />
            <MoreMenuPopover
              open={openTopbarMenu === "more"}
              locale={locale}
              theme={theme}
              anchorEl={
                workspaceRef.current
                  ? getTalariaTopbarActionAnchor(
                      workspaceRef.current.root,
                      TALARIA_ACTION_IDS.more,
                    )
                  : null
              }
              hostEl={workspaceRef.current?.root ?? null}
              inSnapshotReplay={isSnapshotReplayActive}
              hasTimezoneTrigger={Boolean(
                workspaceRef.current?.root.querySelector(".vela-bb-tz"),
              )}
              canExportPng={Boolean(workspaceRef.current?.downloadScreenshot)}
              canManageAi={Boolean(workbenchCtx?.clearAiOutputs)}
              isFullscreen={isChartFullscreen}
              isCurrentInstrumentWatched={Boolean(chromeSnapshot.isCurrentInstrumentWatched)}
              activeSourceCount={chromeSnapshot.activeSourceCount ?? 3}
              totalSourceCount={chromeSnapshot.totalSourceCount ?? 3}
              inBarReplay={replayState.active}
              onOpenObjectTree={() => {
                if (workspaceRef.current) {
                  getTalariaWidgetContext(workspaceRef.current.root)?.togglePanel("objects");
                }
              }}
              onOpenDataWindow={() => {
                if (workspaceRef.current) {
                  getTalariaWidgetContext(workspaceRef.current.root)?.togglePanel("dataWindow");
                }
              }}
              onOpenChartSettings={() => {
                const ws = workspaceRef.current;
                const chartLike = ws?.active?.chart as
                  | { renderer?: { openSettings?: () => void } }
                  | undefined;
                chartLike?.renderer?.openSettings?.();
              }}
              onOpenTimezone={() => {
                workspaceRef.current?.root.querySelector<HTMLButtonElement>(".vela-bb-tz")?.click();
              }}
              onExportPng={() => {
                workspaceRef.current?.downloadScreenshot?.();
              }}
              onOpenManageAi={() => {
                if (!isSnapshotReplayActive) {
                  setManageAiOpen(true);
                }
              }}
              onOpenDownloads={() => {
                chromeCallbacksRef.current.onOpenDownloads?.();
              }}
              onToggleFullscreen={() => {
                if (workspaceRef.current) {
                  setTalariaChartFullscreen(workspaceRef.current.root, !isChartFullscreen);
                }
              }}
              onOpenLayers={() => {
                setWakeupComposerOpen(false);
                setOpenTopbarMenu("layers");
              }}
              onOpenReplay={() => {
                setWakeupComposerOpen(false);
                setOpenTopbarMenu("replay");
              }}
              onToggleWatch={() => {
                void chromeCallbacksRef.current.onToggleWatchCurrent?.();
              }}
              onFreezeSnapshot={() => {
                if (!isSnapshotReplayActive) {
                  void chromeCallbacksRef.current.onFreezeSnapshot?.();
                }
              }}
              onClose={(restore) => handleCloseTopbarMenu("more", restore)}
            />
            {workbenchCtx?.clearAiOutputs && (
              <ManageAiOutputsDialog
                open={manageAiOpen}
                locale={locale}
                theme={theme}
                instrumentId={activeInstrumentId}
                inSnapshotReplay={isSnapshotReplayActive}
                gatewayClient={gatewayClient}
                onConfirmClear={() => workbenchCtx.clearAiOutputs!()}
                onClose={handleCloseManageAiDialog}
              />
            )}
          </>,
          portals.topbarMenuHost,
        )}
      {!hasHostExternalAiModal && (
        <ExternalAiConnectModal
          open={localExternalAiConnectOpen}
          onClose={() => setLocalExternalAiConnectOpen(false)}
          locale={locale}
          theme={theme}
          gatewayClient={gatewayClient}
          wsStatus={workbenchCtx?.wsStatus}
          activity={externalAgentActivity}
          onActivityUpdated={setLocalExternalAgentActivity}
        />
      )}
    </section>
    </CanvasCollaboration>
  );
});
