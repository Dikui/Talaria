import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SerializedDockview } from "dockview-react";
import {
  Bell,
  BookOpen,
  Bot,
  Camera,
  ChevronDown,
  ChevronUp,
  Database,
  FlaskConical,
  Languages,
  Layers,
  Link2,
  Moon,
  OctagonAlert,
  Plus,
  RotateCcw,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
} from "lucide-react";
import {
  OUTPUT_SOURCES,
  assertDecimalStr,
  liquidationDedupKey,
  type AlertRule,
  type AlertTriggerEvent,
  type AuditRecord,
  type BarRecord,
  type ChartOverlay,
  type ChartOverlayGeometry,
  type ClearViewingCacheResult,
  type ContractType,
  type CoreEvent,
  type CoreIndicatorPoint,
  type CreateDownloadJobInput,
  type DecimalStr,
  type DeleteArchivedDatasetResult,
  type DerivativeKind,
  type DerivativeRecord,
  type DownloadJob,
  type EvidenceSnapshot,
  type FeedStreamStatus,
  type IncrementalSyncResult,
  type Instrument,
  type LiquidationRecord,
  type LocalDatasetSummary,
  type MicrostructureCoverageNotice,
  type OrderBookSummaryRecord,
  type OutputSource,
  type PluginSeriesRenderMeta,
  type ProposalDraft,
  type ResearchScanJobRecord,
  type ResearchScanJobRequest,
  type ResearchScanJobSummary,
  type SnapshotReplayPayload,
  type SystemTradingMode,
  type Timeframe,
  type VenueDataCapability,
  type VenueDescriptor,
  type ViewingCacheStats,
} from "@talaria/types";
import {
  ChartSyncHub,
  DEFAULT_LINKAGE_SETTINGS,
  LINKAGE_KEYS,
  type ChartLinkageKey,
  type ChartLinkageSettings,
} from "../chart/chart-sync-hub.js";
import { AlertsAuditPanel } from "./components/AlertsAuditPanel.js";
import { ChartPane } from "./components/ChartPane.js";
import {
  ChartWorkspace,
  type ChartWorkspaceHandle,
  clearPersistedWorkspaceLayout,
  loadPersistedWorkspaceLayout,
} from "./components/ChartWorkspace.js";
import type {
  CreateCanvasOverlayInput,
  DrawingBridge,
  DrawingToolbarSnapshot,
} from "../chart/drawing-bridge.js";
import { DataDownloadsModal } from "./components/DataDownloadsModal.js";
import { DrawingToolbar } from "./components/DrawingToolbar.js";
import { InstrumentPickerModal } from "./components/InstrumentPickerModal.js";
import { PluginsOverlaysPanel } from "./components/PluginsOverlaysPanel.js";
import { ProposalDraftInboxPanel } from "./components/ProposalDraftInboxPanel.js";
import { ResearchPanel } from "./components/ResearchPanel.js";
import { VelaWorkbenchHost } from "./components/VelaWorkbenchHost.js";
import { WorkbenchTooltipLayer } from "./components/WorkbenchTooltipLayer.js";
import {
  OVERLAY_KIND_GROUP_MAP,
  WorkbenchContext,
  type BottomConsoleTab,
  type ChartPaneBinding,
  type ChartPaneReplayBinding,
  type ChartPaneSlot,
  type ChartPriceScaleMode,
  type CreateAlertRuleInput,
  type MarketDataSubpaneKey,
  type OverlayKindFilterGroup,
  type RightInspectorTab,
  type SnapshotReplayTriggerMeta,
  type WorkbenchContextValue,
  type WorkbenchTheme,
} from "./context/WorkbenchContext.js";
import {
  mergeDerivativeRecords,
  mergeLiquidationRecords,
  mergeOrderBookSummaries,
  upsertLiveDerivativeRecord,
} from "./lib/chart-telemetry.js";
import { formatDisplayPrice, timeframeToMs } from "./lib/format.js";
import {
  GatewayHttpError,
  type HumanOverlayEditInput,
  type PluginDescriptor,
  type TalariaGatewayClient,
  type WsConnectionStatus,
} from "./lib/gateway-client.js";
import {
  getWorkbenchMessages,
  persistLocalePreference,
  resolveInitialLocale,
  syncDocumentLocale,
  type WorkbenchLocale,
} from "./lib/i18n.js";

const ALL_KIND_GROUPS: readonly OverlayKindFilterGroup[] = [
  "KEY_LEVEL",
  "MARKET_STRUCTURE",
  "TRENDLINE",
  "CHANNEL",
  "ANNOTATION",
  "DRAWING",
];

const INITIAL_CHART_BARS = 200;
const HISTORY_PAGE_BARS = 300;
const MAX_COMPUTE_STATE_BARS = 2000;

type MobileTabId = "chart" | "plugins-overlays" | "draft-inbox" | "research" | "alerts-audit";

const DEFAULT_PANE_SLOT: ChartPaneSlot = {
  id: "pane-0",
  instrumentId: "BINANCE:BTC-USDT-PERP",
  timeframe: "1h",
};

function computeNextPaneSeq(panes: readonly ChartPaneSlot[]): number {
  let maxSeq = 0;
  for (const pane of panes) {
    const match = /^pane-(\d+)$/.exec(pane.id);
    if (match) {
      const seq = Number(match[1]);
      if (Number.isFinite(seq) && seq >= maxSeq) {
        maxSeq = seq + 1;
      }
    }
  }
  return Math.max(1, maxSeq);
}

interface PaneRuntimeState {
  readonly loading: boolean;
  readonly loadingMoreHistory: boolean;
  readonly hasMoreHistory: boolean;
  readonly loadedMarket: { readonly instrumentId: string; readonly timeframe: Timeframe } | null;
  readonly bars: readonly BarRecord[];
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByPlugin: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly overlays: readonly ChartOverlay[];
  readonly latestDerivatives: Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>;
  readonly derivatives: readonly DerivativeRecord[];
  readonly orderBookSummaries: readonly OrderBookSummaryRecord[];
  readonly liquidations: readonly LiquidationRecord[];
  readonly lastPluginCutoffTs?: Readonly<Record<string, number>>;
}

interface PaneReplayRuntimeState extends ChartPaneReplayBinding {
  readonly bars: readonly BarRecord[];
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByPlugin: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly overlays: readonly ChartOverlay[];
  readonly triggerOverlay: ChartOverlay | null;
  readonly latestDerivatives: Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>;
  readonly derivatives: readonly DerivativeRecord[];
  readonly orderBookSummaries: readonly OrderBookSummaryRecord[];
  readonly liquidations: readonly LiquidationRecord[];
}

function resolveReplayMarkerBar(
  sortedBars: readonly BarRecord[],
  triggerTs?: number,
): BarRecord | null {
  if (sortedBars.length === 0) return null;
  if (triggerTs === undefined) {
    return sortedBars[sortedBars.length - 1] ?? null;
  }
  const exactEvent = sortedBars.find((b) => b.tsEvent === triggerTs);
  if (exactEvent) return exactEvent;
  const exactAvailable = sortedBars.find((b) => b.tsAvailable === triggerTs);
  if (exactAvailable) return exactAvailable;
  let latestPrior: BarRecord | null = null;
  for (const b of sortedBars) {
    if (b.tsEvent <= triggerTs) {
      latestPrior = b;
    } else {
      break;
    }
  }
  return latestPrior ?? sortedBars[sortedBars.length - 1] ?? null;
}

function buildPaneReplayState(
  payload: SnapshotReplayPayload,
  previousInstrumentId: string,
  previousTimeframe: Timeframe,
  triggerMeta?: SnapshotReplayTriggerMeta,
): PaneReplayRuntimeState {
  const sortedBars = [...payload.bars].sort((a, b) => a.tsEvent - b.tsEvent);
  const latestDerivatives: Partial<Record<DerivativeKind, DerivativeRecord>> = {};
  for (const rec of payload.derivatives) {
    const prev = latestDerivatives[rec.kind];
    if (!prev || rec.tsEvent >= prev.tsEvent) {
      latestDerivatives[rec.kind] = rec;
    }
  }
  const markerBar = resolveReplayMarkerBar(sortedBars, triggerMeta?.triggerTs);
  const markerTs = markerBar?.tsEvent ?? null;
  const markerPrice = triggerMeta?.triggerPrice ?? markerBar?.close ?? null;
  const triggerOverlay: ChartOverlay | null =
    markerTs !== null && markerPrice !== null
      ? {
          overlayId: `replay-trigger:${payload.snapshot.snapshotId}`,
          instrumentId: payload.snapshot.instrumentId,
          timeframe: payload.snapshot.timeframe,
          kind: "annotation",
          source: "DETERMINISTIC",
          title: triggerMeta?.triggerLabel ?? `Trigger @ ${markerPrice}`,
          geometry: {
            kind: "annotation",
            anchor: { ts: markerTs, price: markerPrice },
            text: `Trigger @ ${markerPrice}`,
          },
          lineage: [],
          snapshotId: payload.snapshot.snapshotId,
          createdTs: payload.snapshot.cutoffTs,
          updatedTs: payload.snapshot.cutoffTs,
          active: true,
        }
      : null;

  return {
    snapshot: payload.snapshot,
    parameterSource: payload.parameterSource,
    ...(payload.pluginWarnings !== undefined ? { pluginWarnings: payload.pluginWarnings } : {}),
    ...(triggerMeta !== undefined ? { triggerMeta } : {}),
    markerTs,
    previousInstrumentId,
    previousTimeframe,
    bars: sortedBars,
    seriesByPlugin: payload.seriesByPlugin,
    seriesMetaByPlugin: payload.seriesMetaByPlugin,
    overlays: payload.overlays,
    triggerOverlay,
    latestDerivatives,
    derivatives: payload.derivatives ?? [],
    orderBookSummaries: payload.orderBookSummaries ?? [],
    liquidations: payload.liquidations ?? [],
  };
}

function buildReplayFilteredOverlays(
  replay: PaneReplayRuntimeState,
  activeSources: readonly OutputSource[],
  activeKindGroups: readonly OverlayKindFilterGroup[],
): ChartOverlay[] {
  const filtered = filterOverlays(replay.overlays, activeSources, activeKindGroups);
  return replay.triggerOverlay ? [...filtered, replay.triggerOverlay] : filtered;
}

const EMPTY_PANE_RUNTIME_STATE: PaneRuntimeState = {
  loading: true,
  loadingMoreHistory: false,
  hasMoreHistory: true,
  loadedMarket: null,
  bars: [],
  seriesByPlugin: {},
  seriesMetaByPlugin: {},
  overlays: [],
  latestDerivatives: {},
  derivatives: [],
  orderBookSummaries: [],
  liquidations: [],
  lastPluginCutoffTs: {},
};

function isFreshPluginEvaluation(
  cur: PaneRuntimeState,
  event: Extract<CoreEvent, { readonly type: "plugin.evaluated" }>,
): boolean {
  if (!Number.isFinite(event.cutoffTs)) {
    return false;
  }
  if (
    cur.loadedMarket !== null &&
    (cur.loadedMarket.instrumentId !== event.instrumentId ||
      cur.loadedMarket.timeframe !== event.timeframe)
  ) {
    return false;
  }
  const lastBar = cur.bars[cur.bars.length - 1];
  let lastClosedAvailableTs = 0;
  for (let i = cur.bars.length - 1; i >= 0; i -= 1) {
    if (cur.bars[i]!.isClosed !== false) {
      lastClosedAvailableTs = cur.bars[i]!.tsAvailable;
      break;
    }
  }
  const latestBarFloorTs = Math.max(lastBar?.tsEvent ?? 0, lastClosedAvailableTs);
  const existingSeries = cur.seriesByPlugin[event.pluginId];
  const lastSeriesTs =
    existingSeries && existingSeries.length > 0
      ? existingSeries[existingSeries.length - 1]!.tsEvent
      : 0;
  const prevCutoffTs = cur.lastPluginCutoffTs?.[event.pluginId] ?? 0;
  const minAllowedCutoffTs = Math.max(latestBarFloorTs, lastSeriesTs, prevCutoffTs);
  return event.cutoffTs >= minAllowedCutoffTs;
}

function filterOverlays(
  overlays: readonly ChartOverlay[],
  activeSources: readonly OutputSource[],
  activeKindGroups: readonly OverlayKindFilterGroup[],
): ChartOverlay[] {
  const allowedKinds = new Set(
    activeKindGroups.flatMap((group) => OVERLAY_KIND_GROUP_MAP[group]),
  );
  return overlays.filter(
    (ov) => ov.active && activeSources.includes(ov.source) && allowedKinds.has(ov.kind),
  );
}

function mergeOverlays(
  persisted: readonly ChartOverlay[],
  projected: readonly ChartOverlay[],
): ChartOverlay[] {
  const byId = new Map<string, ChartOverlay>();
  for (const ov of persisted) {
    byId.set(ov.overlayId, ov);
  }
  for (const ov of projected) {
    if (!byId.has(ov.overlayId)) {
      byId.set(ov.overlayId, ov);
    }
  }
  return Array.from(byId.values());
}

function collectSupersededOverlayIds(overlays: readonly ChartOverlay[]): Set<string> {
  const ids = new Set<string>();
  for (const ov of overlays) {
    if (!ov.active) continue;
    for (const link of ov.lineage) {
      ids.add(link.parentOverlayId);
    }
  }
  return ids;
}

function reconcilePaneOverlays(
  persisted: readonly ChartOverlay[],
  previous: readonly ChartOverlay[],
): ChartOverlay[] {
  const supersededIds = collectSupersededOverlayIds(persisted);
  const unpersistedDeterministic = previous.filter(
    (ov) => ov.active && ov.source === "DETERMINISTIC" && !supersededIds.has(ov.overlayId),
  );
  return mergeOverlays(persisted, unpersistedDeterministic);
}

const DEFAULT_DRAWING_TOOLBAR_STATE: DrawingToolbarSnapshot = {
  supported: false,
  activeTool: null,
  mode: null,
  snapMode: "off",
  stayMode: false,
  canUndo: false,
  canRedo: false,
};

function extendTsBounds(
  earliest: number | undefined,
  latest: number | undefined,
  ts: number,
): { readonly earliest: number; readonly latest: number } {
  return {
    earliest: earliest !== undefined ? Math.min(earliest, ts) : ts,
    latest: latest !== undefined ? Math.max(latest, ts) : ts,
  };
}

const WORKBENCH_SHELL_STORAGE_KEY = "talaria.workbench.shell.v1" as const;

function resolveInitialVelaShellMode(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  if (typeof window === "undefined") return false;
  try {
    const params = new URLSearchParams(window.location.search);
    const param = params.get("vela") ?? params.get("shell");
    if (param === "1" || param === "vela" || param === "true") return true;
    if (param === "0" || param === "dockview" || param === "legacy" || param === "false") {
      return false;
    }
    return window.localStorage.getItem(WORKBENCH_SHELL_STORAGE_KEY) === "vela";
  } catch {
    return false;
  }
}

export interface AppProps {
  readonly gatewayClient: TalariaGatewayClient;
  readonly initialKeepDaemonOnClose?: boolean;
  readonly initialLocale?: WorkbenchLocale;
  readonly initialUseVelaWorkspace?: boolean;
}

export function App({
  gatewayClient,
  initialKeepDaemonOnClose = false,
  initialLocale,
  initialUseVelaWorkspace,
}: AppProps) {
  const [useVelaWorkspace, setUseVelaWorkspace] = useState<boolean>(() =>
    resolveInitialVelaShellMode(initialUseVelaWorkspace),
  );
  const toggleVelaWorkspace = useCallback(() => {
    setUseVelaWorkspace((prev) => {
      const next = !prev;
      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem(WORKBENCH_SHELL_STORAGE_KEY, next ? "vela" : "dockview");
        } catch {
          // Ignore storage restrictions
        }
      }
      return next;
    });
  }, []);
  const [initialWorkspace] = useState(() => loadPersistedWorkspaceLayout());
  const latestDockviewLayoutRef = useRef<SerializedDockview | null>(
    initialWorkspace?.dockview ?? null,
  );
  const [linkageSettings, setLinkageSettings] = useState<ChartLinkageSettings>(
    () => initialWorkspace?.linkage ?? DEFAULT_LINKAGE_SETTINGS,
  );
  const [linkMenuOpen, setLinkMenuOpen] = useState<boolean>(false);
  const linkMenuRef = useRef<HTMLDivElement | null>(null);
  const [paneSlots, setPaneSlots] = useState<readonly ChartPaneSlot[]>(
    () => initialWorkspace?.panes ?? [DEFAULT_PANE_SLOT],
  );
  const [focusedPaneId, setFocusedPaneId] = useState<string>(
    () => initialWorkspace?.focusedPaneId ?? DEFAULT_PANE_SLOT.id,
  );
  const [layoutResetVersion, setLayoutResetVersion] = useState<number>(0);
  const [paneDataById, setPaneDataById] = useState<Readonly<Record<string, PaneRuntimeState>>>(
    () => {
      const initial: Record<string, PaneRuntimeState> = {};
      for (const pane of initialWorkspace?.panes ?? [DEFAULT_PANE_SLOT]) {
        initial[pane.id] = EMPTY_PANE_RUNTIME_STATE;
      }
      return initial;
    },
  );
  const [venues, setVenues] = useState<readonly VenueDescriptor[]>([]);
  const [venueCapabilities, setVenueCapabilities] = useState<readonly VenueDataCapability[]>([]);
  const [instruments, setInstruments] = useState<readonly Instrument[]>([]);
  const [pickerOpen, setPickerOpen] = useState<boolean>(false);
  const [downloadsOpen, setDownloadsOpen] = useState<boolean>(false);
  const [downloadPreselectInstrument, setDownloadPreselectInstrument] = useState<Instrument | null>(
    null,
  );
  const [theme, setTheme] = useState<WorkbenchTheme>("dark");
  const [locale, setLocaleState] = useState<WorkbenchLocale>(() =>
    resolveInitialLocale(initialLocale),
  );
  const messages = useMemo(() => getWorkbenchMessages(locale), [locale]);
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>("disconnected");
  const [systemMode, setSystemMode] = useState<SystemTradingMode>("ANALYSIS_ONLY");
  const [keepDaemonOnClose, setKeepDaemonOnClose] = useState<boolean>(
    initialKeepDaemonOnClose,
  );
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [drawingNotice, setDrawingNotice] = useState<string | null>(null);
  const drawingNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showDrawingNotice = useCallback((message: string) => {
    setDrawingNotice(message);
    if (drawingNoticeTimerRef.current !== null) {
      clearTimeout(drawingNoticeTimerRef.current);
    }
    drawingNoticeTimerRef.current = setTimeout(() => {
      setDrawingNotice(null);
      drawingNoticeTimerRef.current = null;
    }, 4000);
  }, []);

  useEffect(() => {
    return () => {
      if (drawingNoticeTimerRef.current !== null) {
        clearTimeout(drawingNoticeTimerRef.current);
      }
    };
  }, []);

  const [latestOrderBook, setLatestOrderBook] = useState<OrderBookSummaryRecord | null>(null);
  const [recentLiquidations, setRecentLiquidations] = useState<readonly LiquidationRecord[]>([]);
  const [microstructureCoverage, setMicrostructureCoverage] =
    useState<MicrostructureCoverageNotice | null>(null);
  const [pinnedCollectors, setPinnedCollectors] = useState<readonly string[]>([]);
  const [feedStatuses, setFeedStatuses] = useState<readonly FeedStreamStatus[]>([]);
  const [downloadJobs, setDownloadJobs] = useState<readonly DownloadJob[]>([]);
  const [localDatasets, setLocalDatasets] = useState<readonly LocalDatasetSummary[]>([]);
  const [viewingCacheStats, setViewingCacheStats] = useState<ViewingCacheStats | null>(null);
  const knownDownloadJobIdsRef = useRef<Set<string>>(new Set());
  const [activeSources, setActiveSources] = useState<readonly OutputSource[]>([
    ...OUTPUT_SOURCES,
  ]);
  const [activeKindGroups, setActiveKindGroups] = useState<readonly OverlayKindFilterGroup[]>([
    ...ALL_KIND_GROUPS,
  ]);
  const [plugins, setPlugins] = useState<readonly PluginDescriptor[]>([]);
  const [drafts, setDrafts] = useState<readonly ProposalDraft[]>([]);
  const [alerts, setAlerts] = useState<readonly AlertRule[]>([]);
  const [triggers, setTriggers] = useState<readonly AlertTriggerEvent[]>([]);
  const [snapshots, setSnapshots] = useState<readonly EvidenceSnapshot[]>([]);
  const [freezingSnapshot, setFreezingSnapshot] = useState(false);
  const [audits, setAudits] = useState<readonly AuditRecord[]>([]);
  const [inspectedSnapshot, setInspectedSnapshot] = useState<EvidenceSnapshot | null>(null);
  const [paneReplayByPaneId, setPaneReplayByPaneId] = useState<
    Readonly<Record<string, PaneReplayRuntimeState>>
  >({});
  const paneReplayByIdRef = useRef<Readonly<Record<string, PaneReplayRuntimeState>>>({});
  paneReplayByIdRef.current = paneReplayByPaneId;
  const [selectedOverlayIds, setSelectedOverlayIds] = useState<readonly string[]>([]);

  const paneDrawingHandlesRef = useRef<
    Map<string, { readonly bridge: DrawingBridge; readonly focusChart: () => void }>
  >(new Map());
  const [focusedToolbarState, setFocusedToolbarState] = useState<DrawingToolbarSnapshot>(
    DEFAULT_DRAWING_TOOLBAR_STATE,
  );
  const focusedToolbarUnsubRef = useRef<(() => void) | null>(null);

  const subscribeFocusedDrawingBridge = useCallback((paneId: string) => {
    focusedToolbarUnsubRef.current?.();
    focusedToolbarUnsubRef.current = null;
    const handle = paneDrawingHandlesRef.current.get(paneId);
    if (!handle) {
      setFocusedToolbarState(DEFAULT_DRAWING_TOOLBAR_STATE);
      return;
    }
    focusedToolbarUnsubRef.current = handle.bridge.subscribeToolbarState((snap) => {
      setFocusedToolbarState(snap);
    });
  }, []);

  const registerPaneDrawingBridge = useCallback(
    (paneId: string, bridge: DrawingBridge, focusChart: () => void) => {
      const entry = { bridge, focusChart };
      paneDrawingHandlesRef.current.set(paneId, entry);
      if (focusedPaneRef.current.id === paneId) {
        subscribeFocusedDrawingBridge(paneId);
      }
      return () => {
        if (paneDrawingHandlesRef.current.get(paneId) === entry) {
          paneDrawingHandlesRef.current.delete(paneId);
          if (focusedPaneRef.current.id === paneId) {
            focusedToolbarUnsubRef.current?.();
            focusedToolbarUnsubRef.current = null;
            setFocusedToolbarState(DEFAULT_DRAWING_TOOLBAR_STATE);
          }
        }
      };
    },
    [subscribeFocusedDrawingBridge],
  );

  useEffect(() => {
    subscribeFocusedDrawingBridge(focusedPaneId);
    return () => {
      focusedToolbarUnsubRef.current?.();
      focusedToolbarUnsubRef.current = null;
    };
  }, [focusedPaneId, subscribeFocusedDrawingBridge]);

  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 768 : false,
  );
  const [mobileTab, setMobileTab] = useState<MobileTabId>("chart");

  const [rightInspectorTab, setRightInspectorTab] = useState<RightInspectorTab | null>(null);
  const [openSideTabs, setOpenSideTabs] = useState<readonly RightInspectorTab[]>([]);
  const [bottomConsoleTab, setBottomConsoleTab] = useState<BottomConsoleTab | null>(null);
  const [focusedPluginId, setFocusedPluginId] = useState<string | null>(null);
  const [settingsMenuOpen, setSettingsMenuOpen] = useState<boolean>(false);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef<ChartWorkspaceHandle | null>(null);
  const pendingNavRef = useRef<{
    readonly paneId: string;
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly ts: number;
    pagesFetched: number;
    windowJumpTried: boolean;
  } | null>(null);
  const [navTick, setNavTick] = useState<number>(0);

  const visiblePanes = paneSlots;
  const isMultiPane = visiblePanes.length > 1;
  const focusedPane = useMemo(
    () => visiblePanes.find((p) => p.id === focusedPaneId) ?? visiblePanes[0]!,
    [visiblePanes, focusedPaneId],
  );
  const instrumentId = focusedPane.instrumentId;
  const timeframe = focusedPane.timeframe;
  const focusedData = paneDataById[focusedPane.id] ?? EMPTY_PANE_RUNTIME_STATE;
  const {
    loading,
    loadingMoreHistory,
    hasMoreHistory,
    bars,
    seriesByPlugin,
    seriesMetaByPlugin,
    overlays,
    latestDerivatives,
    derivatives,
    orderBookSummaries,
    liquidations,
  } = focusedData;
  const loadedMarket = focusedData.loadedMarket ?? { instrumentId, timeframe };

  const paneReqSeqRef = useRef<Record<string, number>>({});
  const paneLoadedMarketRef = useRef<
    Record<string, { instrumentId: string; timeframe: Timeframe } | undefined>
  >({});
  const paneLoadingRef = useRef<Record<string, boolean>>({});
  const paneLoadingMoreRef = useRef<Record<string, boolean>>({});
  const paneBarsRef = useRef<Record<string, readonly BarRecord[]>>({});
  const paneHistoryTimerRef = useRef<
    Record<string, ReturnType<typeof setTimeout> | undefined>
  >({});
  const focusMetaSeqRef = useRef<number>(0);
  const nextPaneSeqRef = useRef<number>(
    computeNextPaneSeq(initialWorkspace?.panes ?? [DEFAULT_PANE_SLOT]),
  );
  const pickerIntentRef = useRef<
    { readonly kind: "replace"; readonly paneId: string | null } | { readonly kind: "new-chart" }
  >({ kind: "replace", paneId: null });
  const bootstrappedRef = useRef<boolean>(false);
  const bootstrappedClientRef = useRef<TalariaGatewayClient | null>(null);
  const lastAutoRefreshAtRef = useRef(0);
  const lastHiddenAtRef = useRef<number | null>(null);
  const hasWsConnectedRef = useRef(false);
  const prevWsStatusRef = useRef<WsConnectionStatus | null>(null);

  const visiblePanesRef = useRef(visiblePanes);
  visiblePanesRef.current = visiblePanes;
  const focusedPaneRef = useRef(focusedPane);
  focusedPaneRef.current = focusedPane;
  const paneSlotsRef = useRef(paneSlots);
  paneSlotsRef.current = paneSlots;
  const linkageSettingsRef = useRef(linkageSettings);
  linkageSettingsRef.current = linkageSettings;
  const chartSyncHubRef = useRef<ChartSyncHub | null>(null);
  if (!chartSyncHubRef.current) {
    chartSyncHubRef.current = new ChartSyncHub(linkageSettings);
  }

  for (const pane of visiblePanes) {
    const data = paneDataById[pane.id] ?? EMPTY_PANE_RUNTIME_STATE;
    paneLoadingRef.current[pane.id] = data.loading;
    paneBarsRef.current[pane.id] = data.bars;
  }

  const updatePaneData = useCallback(
    (paneId: string, updater: (prev: PaneRuntimeState) => PaneRuntimeState) => {
      setPaneDataById((prev) => ({
        ...prev,
        [paneId]: updater(prev[paneId] ?? EMPTY_PANE_RUNTIME_STATE),
      }));
    },
    [],
  );

  useEffect(() => {
    return () => {
      for (const timer of Object.values(paneHistoryTimerRef.current)) {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
      paneHistoryTimerRef.current = {};
    };
  }, []);

  const schedulePaneChartStateRefresh = useCallback(
    (
      paneId: string,
      targetInstrumentId: string,
      targetTimeframe: Timeframe,
      estimatedBarCount: number,
      reqSeq: number,
    ) => {
      const prevTimer = paneHistoryTimerRef.current[paneId];
      if (prevTimer !== undefined) {
        clearTimeout(prevTimer);
      }
      paneHistoryTimerRef.current[paneId] = setTimeout(() => {
        delete paneHistoryTimerRef.current[paneId];
        if (reqSeq !== (paneReqSeqRef.current[paneId] ?? 0)) {
          return;
        }
        const computeLimit = Math.min(
          Math.max((paneBarsRef.current[paneId] ?? []).length, estimatedBarCount, INITIAL_CHART_BARS),
          MAX_COMPUTE_STATE_BARS,
        );
        const nowTs = Date.now();
        void Promise.all([
          gatewayClient.computeChartState(
            targetInstrumentId,
            targetTimeframe,
            nowTs,
            computeLimit,
          ),
          gatewayClient.listOverlays(targetInstrumentId, targetTimeframe),
        ])
          .then(([chartState, overlayList]) => {
            if (reqSeq !== (paneReqSeqRef.current[paneId] ?? 0)) {
              return;
            }
            updatePaneData(paneId, (cur) => ({
              ...cur,
              seriesByPlugin: chartState.seriesByPlugin,
              seriesMetaByPlugin: chartState.seriesMetaByPlugin ?? {},
              overlays: mergeOverlays(overlayList, chartState.overlays),
            }));
          })
          .catch(() => {});
      }, 250);
    },
    [gatewayClient, updatePaneData],
  );

  useEffect(() => {
    chartSyncHubRef.current?.setFocusedPaneId(focusedPane.id);
  }, [focusedPane.id]);

  useEffect(() => {
    if (!linkMenuOpen || typeof document === "undefined") return;
    const handlePointerDown = (event: MouseEvent) => {
      if (linkMenuRef.current && !linkMenuRef.current.contains(event.target as Node)) {
        setLinkMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setLinkMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [linkMenuOpen]);

  useEffect(() => {
    if (!settingsMenuOpen || typeof document === "undefined") return;
    const handlePointerDown = (event: MouseEvent) => {
      if (settingsRef.current && !settingsRef.current.contains(event.target as Node)) {
        setSettingsMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSettingsMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [settingsMenuOpen]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => {
      setIsMobile(window.innerWidth < 768);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const refreshLocalDatasets = useCallback(async () => {
    if (!gatewayClient.listLocalDatasets) return;
    try {
      const datasets = await gatewayClient.listLocalDatasets();
      setLocalDatasets(datasets);
    } catch {
      // Keep current snapshot if background refresh fails
    }
  }, [gatewayClient]);

  const refreshViewingCacheStats = useCallback(async () => {
    if (!gatewayClient.getViewingCacheStats) return;
    try {
      const stats = await gatewayClient.getViewingCacheStats();
      setViewingCacheStats(stats);
    } catch {
      // Keep current snapshot if background refresh fails
    }
  }, [gatewayClient]);

  const syncFocusedStreams = useCallback(() => {
    const targets: Array<{ readonly instrumentId: string; readonly timeframe: Timeframe }> = [];
    const seen = new Set<string>();
    let hasReplayingPane = false;
    for (const pane of visiblePanesRef.current) {
      if (paneReplayByIdRef.current[pane.id]) {
        hasReplayingPane = true;
        continue;
      }
      const loaded = paneLoadedMarketRef.current[pane.id];
      if (
        !loaded ||
        loaded.instrumentId !== pane.instrumentId ||
        loaded.timeframe !== pane.timeframe
      ) {
        continue;
      }
      const key = `${loaded.instrumentId}|${loaded.timeframe}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ instrumentId: loaded.instrumentId, timeframe: loaded.timeframe });
    }
    if (targets.length === 0 && !hasReplayingPane) return;
    void gatewayClient.setFocusedStreams?.(targets)?.catch(() => {});
  }, [gatewayClient]);

  const refreshVisiblePanesInBackground = useCallback(
    (force = false) => {
      if (!bootstrappedRef.current) {
        return;
      }
      const now = Date.now();
      if (!force && now - lastAutoRefreshAtRef.current < 5_000) {
        return;
      }
      lastAutoRefreshAtRef.current = now;
      if (gatewayClient.getFeedStatuses) {
        void gatewayClient
          .getFeedStatuses()
          .then((list) => setFeedStatuses(list))
          .catch(() => {});
      }
      syncFocusedStreams();
      for (const pane of visiblePanesRef.current) {
        const loaded = paneLoadedMarketRef.current[pane.id];
        if (
          !loaded ||
          loaded.instrumentId !== pane.instrumentId ||
          loaded.timeframe !== pane.timeframe ||
          paneLoadingRef.current[pane.id]
        ) {
          continue;
        }
        const reqSeq = paneReqSeqRef.current[pane.id] ?? 0;
        const targetInstrumentId = pane.instrumentId;
        const targetTimeframe = pane.timeframe;
        void gatewayClient
          .queryBars(targetInstrumentId, targetTimeframe, now, INITIAL_CHART_BARS, true)
          .then((barsView) => {
            if (reqSeq !== (paneReqSeqRef.current[pane.id] ?? 0)) {
              return;
            }
            const currentLoaded = paneLoadedMarketRef.current[pane.id];
            if (
              !currentLoaded ||
              currentLoaded.instrumentId !== targetInstrumentId ||
              currentLoaded.timeframe !== targetTimeframe
            ) {
              return;
            }
            const snapshot = paneBarsRef.current[pane.id] ?? [];
            const snapByTs = new Map<number, BarRecord>();
            for (const b of snapshot) {
              snapByTs.set(b.tsEvent, b);
            }
            let hasDelta = false;
            for (const b of barsView.bars) {
              if (b.instrumentId !== targetInstrumentId || b.timeframe !== targetTimeframe) {
                continue;
              }
              const existing = snapByTs.get(b.tsEvent);
              if (
                !existing ||
                (b.revision ?? 1) > (existing.revision ?? 1) ||
                (!existing.isClosed && b.isClosed) ||
                ((b.revision ?? 1) === (existing.revision ?? 1) &&
                  b.tsAvailable > existing.tsAvailable)
              ) {
                hasDelta = true;
                break;
              }
            }
            const incomingObs = barsView.orderBookSummaries ?? [];
            const incomingLiqs = barsView.liquidations ?? [];
            const hasPotentialAux =
              barsView.derivatives.length > 0 ||
              incomingObs.length > 0 ||
              incomingLiqs.length > 0;
            if (!hasDelta && !hasPotentialAux) {
              return;
            }
            let auxChanged = false;
            let nextBarCount = snapshot.length;
            updatePaneData(pane.id, (cur) => {
              const nextDerivatives = mergeDerivativeRecords(
                cur.derivatives,
                barsView.derivatives,
              );
              const nextObs = mergeOrderBookSummaries(cur.orderBookSummaries, incomingObs);
              const nextLiqs = mergeLiquidationRecords(
                cur.liquidations,
                incomingLiqs,
                liquidationDedupKey,
              );
              const derivChanged =
                nextDerivatives !== cur.derivatives &&
                (nextDerivatives.length !== cur.derivatives.length ||
                  nextDerivatives.some((r, i) => r !== cur.derivatives[i]));
              const obChanged =
                nextObs !== cur.orderBookSummaries &&
                (nextObs.length !== cur.orderBookSummaries.length ||
                  nextObs.some((r, i) => r !== cur.orderBookSummaries[i]));
              const liqChanged =
                nextLiqs !== cur.liquidations &&
                (nextLiqs.length !== cur.liquidations.length ||
                  nextLiqs.some((r, i) => r !== cur.liquidations[i]));
              if (derivChanged || obChanged || liqChanged) {
                auxChanged = true;
              }
              if (!hasDelta && !derivChanged && !obChanged && !liqChanged) {
                return cur;
              }
              let nextBars = cur.bars;
              if (hasDelta) {
                const byTs = new Map<number, BarRecord>();
                for (const b of cur.bars) {
                  byTs.set(b.tsEvent, b);
                }
                for (const b of barsView.bars) {
                  if (b.instrumentId !== targetInstrumentId || b.timeframe !== targetTimeframe) {
                    continue;
                  }
                  const existing = byTs.get(b.tsEvent);
                  if (
                    !existing ||
                    (b.revision ?? 1) > (existing.revision ?? 1) ||
                    (!existing.isClosed && b.isClosed) ||
                    ((b.revision ?? 1) === (existing.revision ?? 1) &&
                      b.tsAvailable > existing.tsAvailable)
                  ) {
                    byTs.set(b.tsEvent, b);
                  }
                }
                nextBars = Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
                paneBarsRef.current[pane.id] = nextBars;
              }
              nextBarCount = nextBars.length;
              return {
                ...cur,
                bars: nextBars,
                derivatives: nextDerivatives,
                orderBookSummaries: nextObs,
                liquidations: nextLiqs,
              };
            });
            if (hasDelta || auxChanged) {
              schedulePaneChartStateRefresh(
                pane.id,
                targetInstrumentId,
                targetTimeframe,
                nextBarCount,
                reqSeq,
              );
            }
          })
          .catch(() => {});
      }
    },
    [gatewayClient, schedulePaneChartStateRefresh, syncFocusedStreams, updatePaneData],
  );
  const refreshVisiblePanesInBackgroundRef = useRef(refreshVisiblePanesInBackground);
  refreshVisiblePanesInBackgroundRef.current = refreshVisiblePanesInBackground;

  const setPaneInstrument = useCallback((paneId: string, nextInstrumentId: string) => {
    if (paneReplayByIdRef.current[paneId]) return;
    setPaneSlots((prev) => {
      const next = linkageSettingsRef.current.symbol
        ? prev.map((slot) =>
            paneReplayByIdRef.current[slot.id] ? slot : { ...slot, instrumentId: nextInstrumentId },
          )
        : prev.map((slot) =>
            slot.id === paneId ? { ...slot, instrumentId: nextInstrumentId } : slot,
          );
      paneSlotsRef.current = next;
      return next;
    });
  }, []);

  const setInstrumentId = useCallback(
    (nextInstrumentId: string) => {
      const targetId =
        pickerIntentRef.current.kind === "replace" && pickerIntentRef.current.paneId
          ? pickerIntentRef.current.paneId
          : focusedPaneRef.current.id;
      setPaneInstrument(targetId, nextInstrumentId);
    },
    [setPaneInstrument],
  );

  const setPaneTimeframe = useCallback((paneId: string, nextTimeframe: Timeframe) => {
    if (paneReplayByIdRef.current[paneId]) return;
    setPaneSlots((prev) => {
      const next = linkageSettingsRef.current.timeframe
        ? prev.map((slot) =>
            paneReplayByIdRef.current[slot.id] ? slot : { ...slot, timeframe: nextTimeframe },
          )
        : prev.map((slot) =>
            slot.id === paneId ? { ...slot, timeframe: nextTimeframe } : slot,
          );
      paneSlotsRef.current = next;
      return next;
    });
  }, []);

  const setTimeframe = useCallback(
    (nextTimeframe: Timeframe) => {
      setPaneTimeframe(focusedPaneRef.current.id, nextTimeframe);
    },
    [setPaneTimeframe],
  );

  const setPanePriceScaleMode = useCallback(
    (paneId: string, nextMode: ChartPriceScaleMode) => {
      setPaneSlots((prev) => {
        const next = prev.map((slot) =>
          slot.id === paneId ? { ...slot, priceScaleMode: nextMode } : slot,
        );
        paneSlotsRef.current = next;
        return next;
      });
    },
    [],
  );

  const setPaneShowVolume = useCallback((paneId: string, nextShowVolume: boolean) => {
    setPaneSlots((prev) => {
      const next = prev.map((slot) =>
        slot.id === paneId ? { ...slot, showVolume: nextShowVolume } : slot,
      );
      paneSlotsRef.current = next;
      return next;
    });
  }, []);

  const togglePaneMarketDataSubpane = useCallback(
    (paneId: string, key: MarketDataSubpaneKey) => {
      setPaneSlots((prev) => {
        const next = prev.map((slot) => {
          if (slot.id !== paneId) return slot;
          const current = slot.marketDataSubpanes ?? [];
          const nextKeys = current.includes(key)
            ? current.filter((item) => item !== key)
            : [...current, key];
          return { ...slot, marketDataSubpanes: nextKeys };
        });
        paneSlotsRef.current = next;
        return next;
      });
    },
    [],
  );

  const clearPaneMarketDataSubpanes = useCallback((paneId: string) => {
    setPaneSlots((prev) => {
      const next = prev.map((slot) =>
        slot.id === paneId ? { ...slot, marketDataSubpanes: [] } : slot,
      );
      paneSlotsRef.current = next;
      return next;
    });
  }, []);

  const syncFocusedInstrumentMeta = useCallback(
    async (targetInstrumentId: string) => {
      const seq = ++focusMetaSeqRef.current;
      try {
        const [alertList, microState] = await Promise.all([
          gatewayClient.listAlertRules(targetInstrumentId),
          gatewayClient.getMicrostructureState
            ? gatewayClient.getMicrostructureState(targetInstrumentId, 50).catch(() => ({
                instrumentId: targetInstrumentId,
                latestOrderBook: null,
                recentLiquidations: [] as readonly LiquidationRecord[],
                coverage: null,
              }))
            : Promise.resolve({
                instrumentId: targetInstrumentId,
                latestOrderBook: null,
                recentLiquidations: [] as readonly LiquidationRecord[],
                coverage: null,
              }),
        ]);
        if (seq !== focusMetaSeqRef.current) return;
        setAlerts(alertList);
        setLatestOrderBook(microState.latestOrderBook);
        setRecentLiquidations(microState.recentLiquidations);
        setMicrostructureCoverage(microState.coverage);
      } catch {
        // Keep existing snapshot on transient metadata error
      }
    },
    [gatewayClient],
  );

  const refreshPaneMarket = useCallback(
    async (
      paneId: string,
      targetInstrumentId: string,
      targetTimeframe: Timeframe,
      instrumentChanged: boolean,
      isFocusedPane: boolean,
    ) => {
      const reqSeq = (paneReqSeqRef.current[paneId] ?? 0) + 1;
      paneReqSeqRef.current[paneId] = reqSeq;
      const prevTimer = paneHistoryTimerRef.current[paneId];
      if (prevTimer !== undefined) {
        clearTimeout(prevTimer);
        delete paneHistoryTimerRef.current[paneId];
      }
      paneLoadingMoreRef.current[paneId] = false;
      paneLoadingRef.current[paneId] = true;
      updatePaneData(paneId, (cur) => ({
        ...cur,
        loading: true,
        loadingMoreHistory: false,
        hasMoreHistory: true,
        ...(instrumentChanged
          ? { latestDerivatives: {}, derivatives: [], orderBookSummaries: [], liquidations: [] }
          : {}),
      }));
      if (isFocusedPane && instrumentChanged) {
        setLatestOrderBook(null);
        setRecentLiquidations([]);
        setMicrostructureCoverage(null);
      }
      setErrorBanner(null);

      const cutoffTs = Date.now();
      const barsPromise = gatewayClient.queryBars(
        targetInstrumentId,
        targetTimeframe,
        cutoffTs,
        INITIAL_CHART_BARS,
        true,
      );
      const secondaryPromise = Promise.all([
        gatewayClient.computeChartState(
          targetInstrumentId,
          targetTimeframe,
          cutoffTs,
          INITIAL_CHART_BARS,
        ),
        gatewayClient.listOverlays(targetInstrumentId, targetTimeframe),
        isFocusedPane && instrumentChanged
          ? gatewayClient.listAlertRules(targetInstrumentId)
          : Promise.resolve(null),
        instrumentChanged && gatewayClient.getLatestDerivatives
          ? gatewayClient.getLatestDerivatives(targetInstrumentId).catch(() => ({}))
          : Promise.resolve(null),
        isFocusedPane && instrumentChanged && gatewayClient.getMicrostructureState
          ? gatewayClient.getMicrostructureState(targetInstrumentId, 50).catch(() => ({
              instrumentId: targetInstrumentId,
              latestOrderBook: null,
              recentLiquidations: [] as readonly LiquidationRecord[],
              coverage: null,
            }))
          : Promise.resolve(null),
        isFocusedPane && gatewayClient.getFeedStatuses
          ? gatewayClient.getFeedStatuses().catch(() => [] as readonly FeedStreamStatus[])
          : Promise.resolve(null),
      ]);
      // Prevent unhandledRejection if secondaryPromise settles before barsPromise finishes or reqSeq is superseded
      void secondaryPromise.catch(() => {});

      try {
        const barsView = await barsPromise;
        if (reqSeq !== (paneReqSeqRef.current[paneId] ?? 0)) {
          return;
        }
        const mergedDerivs: Partial<Record<DerivativeKind, DerivativeRecord>> = {};
        if (instrumentChanged) {
          for (const rec of barsView.derivatives) {
            const prev = mergedDerivs[rec.kind];
            if (!prev || rec.tsEvent >= prev.tsEvent) {
              mergedDerivs[rec.kind] = rec;
            }
          }
        }
        paneBarsRef.current[paneId] = barsView.bars;
        paneLoadingRef.current[paneId] = false;
        paneLoadedMarketRef.current[paneId] = {
          instrumentId: targetInstrumentId,
          timeframe: targetTimeframe,
        };
        updatePaneData(paneId, (cur) => ({
          ...cur,
          bars: barsView.bars,
          loadedMarket: {
            instrumentId: targetInstrumentId,
            timeframe: targetTimeframe,
          },
          seriesByPlugin: {},
          overlays: [],
          lastPluginCutoffTs: {},
          loading: false,
          ...(instrumentChanged
            ? {
                latestDerivatives: { ...mergedDerivs, ...cur.latestDerivatives },
                derivatives: mergeDerivativeRecords(barsView.derivatives, cur.derivatives),
                orderBookSummaries: mergeOrderBookSummaries(
                  barsView.orderBookSummaries ?? [],
                  cur.orderBookSummaries,
                ),
                liquidations: mergeLiquidationRecords(
                  barsView.liquidations ?? [],
                  cur.liquidations,
                  liquidationDedupKey,
                ),
              }
            : {
                derivatives: mergeDerivativeRecords(cur.derivatives, barsView.derivatives),
                orderBookSummaries: mergeOrderBookSummaries(
                  cur.orderBookSummaries,
                  barsView.orderBookSummaries ?? [],
                ),
                liquidations: mergeLiquidationRecords(
                  cur.liquidations,
                  barsView.liquidations ?? [],
                  liquidationDedupKey,
                ),
              }),
        }));
        syncFocusedStreams();
      } catch (error) {
        if (reqSeq === (paneReqSeqRef.current[paneId] ?? 0)) {
          paneLoadingRef.current[paneId] = false;
          setErrorBanner(error instanceof Error ? error.message : String(error));
          updatePaneData(paneId, (cur) => ({ ...cur, loading: false }));
        }
        return;
      }

      try {
        const [
          chartState,
          overlayList,
          alertList,
          latestDerivMap,
          microState,
          feedStatusList,
        ] = await secondaryPromise;
        if (reqSeq !== (paneReqSeqRef.current[paneId] ?? 0)) {
          return;
        }
        updatePaneData(paneId, (cur) => {
          const latestDerivRecords = latestDerivMap
            ? Object.values(latestDerivMap).filter((rec): rec is DerivativeRecord => Boolean(rec))
            : [];
          return {
            ...cur,
            seriesByPlugin: chartState.seriesByPlugin,
            seriesMetaByPlugin: chartState.seriesMetaByPlugin ?? {},
            overlays: mergeOverlays(overlayList, chartState.overlays),
            ...(latestDerivMap !== null
              ? {
                  latestDerivatives: { ...cur.latestDerivatives, ...latestDerivMap },
                  derivatives: mergeDerivativeRecords(cur.derivatives, latestDerivRecords),
                }
              : {}),
            ...(microState !== null
              ? {
                  orderBookSummaries: microState.latestOrderBook
                    ? mergeOrderBookSummaries(cur.orderBookSummaries, [microState.latestOrderBook])
                    : cur.orderBookSummaries,
                  liquidations: mergeLiquidationRecords(
                    cur.liquidations,
                    microState.recentLiquidations,
                    liquidationDedupKey,
                  ),
                }
              : {}),
          };
        });
        if (focusedPaneRef.current.id === paneId) {
          if (alertList !== null) {
            setAlerts(alertList);
          }
          if (microState !== null) {
            setLatestOrderBook(microState.latestOrderBook);
            setRecentLiquidations(microState.recentLiquidations);
            setMicrostructureCoverage(microState.coverage);
          }
        }
        if (feedStatusList !== null) {
          setFeedStatuses(feedStatusList);
        }
      } catch (error) {
        if (reqSeq === (paneReqSeqRef.current[paneId] ?? 0)) {
          setErrorBanner(error instanceof Error ? error.message : String(error));
        }
      }
    },
    [gatewayClient, syncFocusedStreams, updatePaneData],
  );

  const refreshAll = useCallback(async () => {
    const targetPane = focusedPaneRef.current;
    const paneId = targetPane.id;
    const reqSeq = (paneReqSeqRef.current[paneId] ?? 0) + 1;
    paneReqSeqRef.current[paneId] = reqSeq;
    const targetInstrumentId = targetPane.instrumentId;
    const targetTimeframe = targetPane.timeframe;
    const prevTimer = paneHistoryTimerRef.current[paneId];
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
      delete paneHistoryTimerRef.current[paneId];
    }
    paneLoadingMoreRef.current[paneId] = false;
    paneLoadingRef.current[paneId] = true;
    updatePaneData(paneId, (cur) => ({
      ...cur,
      loading: true,
      loadingMoreHistory: false,
      hasMoreHistory: true,
    }));
    setErrorBanner(null);
    try {
      const cutoffTs = Date.now();
      const [
        venueList,
        venueCapabilityList,
        instrumentList,
        barsView,
        chartState,
        pluginList,
        overlayList,
        draftList,
        alertList,
        triggerList,
        snapshotList,
        auditList,
        sysState,
        latestDerivMap,
        feedStatusList,
        downloadJobList,
        localDatasetList,
        viewingCacheStatsRes,
        microState,
        pinnedState,
      ] = await Promise.all([
        gatewayClient.listVenues(),
        gatewayClient.listVenueCapabilities
          ? gatewayClient.listVenueCapabilities().catch(() => [])
          : Promise.resolve([] as readonly VenueDataCapability[]),
        gatewayClient.listInstruments(),
        gatewayClient.queryBars(targetInstrumentId, targetTimeframe, cutoffTs, 200, true),
        gatewayClient.computeChartState(targetInstrumentId, targetTimeframe, cutoffTs, 200),
        gatewayClient.listPlugins(),
        gatewayClient.listOverlays(targetInstrumentId, targetTimeframe),
        gatewayClient.listDrafts(undefined, "PENDING_REVIEW"),
        gatewayClient.listAlertRules(targetInstrumentId),
        gatewayClient.listAlertTriggers(50),
        gatewayClient.listSnapshots
          ? gatewayClient.listSnapshots({ limit: 50 }).catch(() => [])
          : Promise.resolve([] as readonly EvidenceSnapshot[]),
        gatewayClient.listAuditRecords(20),
        gatewayClient.getSystemState(),
        gatewayClient.getLatestDerivatives
          ? gatewayClient.getLatestDerivatives(targetInstrumentId).catch(() => ({}))
          : Promise.resolve({} as Partial<Record<DerivativeKind, DerivativeRecord>>),
        gatewayClient.getFeedStatuses
          ? gatewayClient.getFeedStatuses().catch(() => [])
          : Promise.resolve([] as readonly FeedStreamStatus[]),
        gatewayClient.listDownloadJobs
          ? gatewayClient.listDownloadJobs().catch(() => [])
          : Promise.resolve([] as readonly DownloadJob[]),
        gatewayClient.listLocalDatasets
          ? gatewayClient.listLocalDatasets().catch(() => [])
          : Promise.resolve([] as readonly LocalDatasetSummary[]),
        gatewayClient.getViewingCacheStats
          ? gatewayClient.getViewingCacheStats().catch(() => null)
          : Promise.resolve(null as ViewingCacheStats | null),
        gatewayClient.getMicrostructureState
          ? gatewayClient.getMicrostructureState(targetInstrumentId, 50).catch(() => ({
              instrumentId: targetInstrumentId,
              latestOrderBook: null,
              recentLiquidations: [],
              coverage: null,
            }))
          : Promise.resolve({
              instrumentId: targetInstrumentId,
              latestOrderBook: null,
              recentLiquidations: [] as readonly LiquidationRecord[],
              coverage: null,
            }),
        gatewayClient.listPinnedCollectors
          ? gatewayClient.listPinnedCollectors().catch(() => ({ instrumentIds: [] }))
          : Promise.resolve({ instrumentIds: [] as readonly string[] }),
      ]);
      if (reqSeq !== (paneReqSeqRef.current[paneId] ?? 0)) {
        return;
      }

      setVenues(venueList);
      setVenueCapabilities(venueCapabilityList);
      setInstruments(instrumentList);
      if (
        instrumentList.length > 0 &&
        !instrumentList.some((item) => item.instrumentId === targetInstrumentId)
      ) {
        setPaneInstrument(paneId, instrumentList[0]!.instrumentId);
      }
      const mergedDerivs: Partial<Record<DerivativeKind, DerivativeRecord>> = {};
      for (const rec of barsView.derivatives) {
        const prev = mergedDerivs[rec.kind];
        if (!prev || rec.tsEvent >= prev.tsEvent) {
          mergedDerivs[rec.kind] = rec;
        }
      }
      Object.assign(mergedDerivs, latestDerivMap);
      const mergedDerivRecords = mergeDerivativeRecords(
        barsView.derivatives,
        Object.values(latestDerivMap).filter((rec): rec is DerivativeRecord => Boolean(rec)),
      );
      const mergedOrderBookRecords = mergeOrderBookSummaries(
        barsView.orderBookSummaries ?? [],
        microState.latestOrderBook ? [microState.latestOrderBook] : [],
      );
      const mergedLiquidationRecords = mergeLiquidationRecords(
        barsView.liquidations ?? [],
        microState.recentLiquidations,
        liquidationDedupKey,
      );
      paneBarsRef.current[paneId] = barsView.bars;
      paneLoadingRef.current[paneId] = false;
      paneLoadedMarketRef.current[paneId] = {
        instrumentId: targetInstrumentId,
        timeframe: targetTimeframe,
      };
      updatePaneData(paneId, (cur) => ({
        ...cur,
        loading: false,
        bars: barsView.bars,
        loadedMarket: {
          instrumentId: targetInstrumentId,
          timeframe: targetTimeframe,
        },
        latestDerivatives: mergedDerivs,
        derivatives: mergedDerivRecords,
        orderBookSummaries: mergedOrderBookRecords,
        liquidations: mergedLiquidationRecords,
        seriesByPlugin: chartState.seriesByPlugin,
        seriesMetaByPlugin: chartState.seriesMetaByPlugin ?? {},
        overlays: mergeOverlays(overlayList, chartState.overlays),
        lastPluginCutoffTs: {},
      }));
      setLatestOrderBook(microState.latestOrderBook);
      setRecentLiquidations(microState.recentLiquidations);
      setMicrostructureCoverage(microState.coverage);
      setPinnedCollectors(pinnedState.instrumentIds);
      setPlugins(pluginList);
      setDrafts(draftList);
      setAlerts(alertList);
      setTriggers(triggerList);
      setSnapshots(snapshotList);
      setAudits(auditList);
      setSystemMode(sysState.mode);
      setFeedStatuses(feedStatusList);
      knownDownloadJobIdsRef.current = new Set(downloadJobList.map((j) => j.jobId));
      setDownloadJobs(downloadJobList);
      setLocalDatasets(localDatasetList);
      setViewingCacheStats(viewingCacheStatsRes);
      bootstrappedRef.current = true;
      syncFocusedStreams();

      for (const otherPane of visiblePanesRef.current) {
        if (otherPane.id !== paneId) {
          void refreshPaneMarket(
            otherPane.id,
            otherPane.instrumentId,
            otherPane.timeframe,
            false,
            false,
          );
        }
      }
    } catch (error) {
      if (reqSeq === (paneReqSeqRef.current[paneId] ?? 0)) {
        paneLoadingRef.current[paneId] = false;
        setErrorBanner(error instanceof Error ? error.message : String(error));
        updatePaneData(paneId, (cur) => ({ ...cur, loading: false }));
      }
    }
  }, [gatewayClient, refreshPaneMarket, setPaneInstrument, syncFocusedStreams, updatePaneData]);

  useEffect(() => {
    if (bootstrappedClientRef.current !== gatewayClient) {
      bootstrappedClientRef.current = gatewayClient;
      bootstrappedRef.current = false;
      paneLoadedMarketRef.current = {};
    }
    if (!bootstrappedRef.current) {
      void refreshAll();
      return;
    }
    for (const pane of visiblePanes) {
      const prevLoaded = paneLoadedMarketRef.current[pane.id];
      if (
        !prevLoaded ||
        prevLoaded.instrumentId !== pane.instrumentId ||
        prevLoaded.timeframe !== pane.timeframe
      ) {
        const instrumentChanged = prevLoaded?.instrumentId !== pane.instrumentId;
        void refreshPaneMarket(
          pane.id,
          pane.instrumentId,
          pane.timeframe,
          instrumentChanged,
          pane.id === focusedPane.id,
        );
      }
    }
  }, [focusedPane.id, gatewayClient, refreshAll, refreshPaneMarket, visiblePanes]);

  useEffect(() => {
    const unsubscribe = gatewayClient.subscribeEvents(
      (event: CoreEvent) => {
        const currentVisible = visiblePanesRef.current;
        const currentFocused = focusedPaneRef.current;

        if (event.type === "market.tick") {
          for (const pane of currentVisible) {
            if (paneReplayByIdRef.current[pane.id]) continue;
            const loaded = paneLoadedMarketRef.current[pane.id];
            if (
              loaded?.instrumentId === pane.instrumentId &&
              loaded?.timeframe === pane.timeframe &&
              event.tick.instrumentId === pane.instrumentId &&
              event.tick.timeframe === pane.timeframe &&
              event.tick.bar.instrumentId === pane.instrumentId &&
              event.tick.bar.timeframe === pane.timeframe
            ) {
              updatePaneData(pane.id, (cur) => {
                const idx = cur.bars.findIndex((b) => b.tsEvent === event.tick.bar.tsEvent);
                const nextBars =
                  idx >= 0
                    ? cur.bars.map((b, i) => (i === idx ? event.tick.bar : b))
                    : [...cur.bars, event.tick.bar];
                paneBarsRef.current[pane.id] = nextBars;
                return { ...cur, bars: nextBars };
              });
            }
          }
        } else if (event.type === "market.bars_backfilled") {
          for (const pane of currentVisible) {
            if (paneReplayByIdRef.current[pane.id]) continue;
            const loaded = paneLoadedMarketRef.current[pane.id];
            if (
              loaded?.instrumentId === event.instrumentId &&
              loaded?.timeframe === event.timeframe &&
              event.instrumentId === pane.instrumentId &&
              event.timeframe === pane.timeframe &&
              event.bars.length > 0
            ) {
              const validBars = event.bars.filter(
                (b) => b.instrumentId === pane.instrumentId && b.timeframe === pane.timeframe,
              );
              if (validBars.length > 0) {
                const reqSeq = paneReqSeqRef.current[pane.id] ?? 0;
                const estimatedCount = (paneBarsRef.current[pane.id] ?? []).length + validBars.length;
                updatePaneData(pane.id, (cur) => {
                  const byTs = new Map<number, BarRecord>();
                  for (const b of cur.bars) {
                    byTs.set(b.tsEvent, b);
                  }
                  for (const b of validBars) {
                    const existing = byTs.get(b.tsEvent);
                    if (!existing || (b.revision ?? 1) >= (existing.revision ?? 1)) {
                      byTs.set(b.tsEvent, b);
                    }
                  }
                  const nextBars = Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
                  paneBarsRef.current[pane.id] = nextBars;
                  return { ...cur, bars: nextBars };
                });
                schedulePaneChartStateRefresh(
                  pane.id,
                  event.instrumentId,
                  event.timeframe,
                  estimatedCount,
                  reqSeq,
                );
              }
            }
          }
        } else if (event.type === "market.derivative") {
          for (const pane of currentVisible) {
            if (paneReplayByIdRef.current[pane.id]) continue;
            if (event.record.instrumentId === pane.instrumentId) {
              updatePaneData(pane.id, (cur) => {
                const existing = cur.latestDerivatives[event.record.kind];
                const isNewerLatest = !existing || event.record.tsEvent >= existing.tsEvent;
                return {
                  ...cur,
                  ...(isNewerLatest
                    ? {
                        latestDerivatives: {
                          ...cur.latestDerivatives,
                          [event.record.kind]: event.record,
                        },
                      }
                    : {}),
                  derivatives: upsertLiveDerivativeRecord(cur.derivatives, event.record),
                };
              });
            }
          }
        } else if (event.type === "market.derivatives_backfilled") {
          for (const pane of currentVisible) {
            if (paneReplayByIdRef.current[pane.id]) continue;
            if (event.instrumentId === pane.instrumentId) {
              updatePaneData(pane.id, (cur) => {
                const nextLatest = { ...cur.latestDerivatives };
                let latestChanged = false;
                for (const rec of event.derivatives) {
                  const existing = nextLatest[rec.kind];
                  if (!existing || rec.tsEvent >= existing.tsEvent) {
                    nextLatest[rec.kind] = rec;
                    latestChanged = true;
                  }
                }
                return {
                  ...cur,
                  ...(latestChanged ? { latestDerivatives: nextLatest } : {}),
                  derivatives: mergeDerivativeRecords(cur.derivatives, event.derivatives),
                };
              });
              schedulePaneChartStateRefresh(
                pane.id,
                pane.instrumentId,
                pane.timeframe,
                (paneBarsRef.current[pane.id] ?? []).length,
                paneReqSeqRef.current[pane.id] ?? 0,
              );
            }
          }
        } else if (event.type === "market.liquidation") {
          for (const pane of currentVisible) {
            if (paneReplayByIdRef.current[pane.id]) continue;
            if (event.record.instrumentId === pane.instrumentId) {
              updatePaneData(pane.id, (cur) => ({
                ...cur,
                liquidations: mergeLiquidationRecords(
                  cur.liquidations,
                  [event.record],
                  liquidationDedupKey,
                ),
              }));
            }
          }
          if (event.record.instrumentId === currentFocused.instrumentId) {
            setRecentLiquidations((prev) => {
              const next = [...prev];
              const key = liquidationDedupKey(event.record);
              const existingIdx = next.findIndex((item) => liquidationDedupKey(item) === key);
              if (existingIdx >= 0) {
                next[existingIdx] = event.record;
              } else {
                next.push(event.record);
              }
              next.sort((a, b) => a.tsEvent - b.tsEvent || a.tsAvailable - b.tsAvailable);
              return next.slice(-50);
            });
            setMicrostructureCoverage((prev) => {
              if (!prev) return prev;
              const bounds = extendTsBounds(
                prev.earliestLiquidationTs,
                prev.latestLiquidationTs,
                event.record.tsEvent,
              );
              return {
                ...prev,
                earliestLiquidationTs: bounds.earliest,
                latestLiquidationTs: bounds.latest,
              };
            });
          }
        } else if (event.type === "market.orderbook_summary") {
          for (const pane of currentVisible) {
            if (paneReplayByIdRef.current[pane.id]) continue;
            if (event.record.instrumentId === pane.instrumentId) {
              updatePaneData(pane.id, (cur) => ({
                ...cur,
                orderBookSummaries: mergeOrderBookSummaries(cur.orderBookSummaries, [event.record]),
              }));
            }
          }
          if (event.record.instrumentId === currentFocused.instrumentId) {
            setLatestOrderBook((prev) => {
              if (
                !prev ||
                event.record.tsEvent > prev.tsEvent ||
                (event.record.tsEvent === prev.tsEvent &&
                  event.record.tsAvailable >= prev.tsAvailable)
              ) {
                return event.record;
              }
              return prev;
            });
            setMicrostructureCoverage((prev) => {
              if (!prev) return prev;
              const bounds = extendTsBounds(
                prev.earliestOrderBookTs,
                prev.latestOrderBookTs,
                event.record.tsEvent,
              );
              return {
                ...prev,
                earliestOrderBookTs: bounds.earliest,
                latestOrderBookTs: bounds.latest,
              };
            });
          }
        } else if (event.type === "streams.pinned_updated") {
          setPinnedCollectors(event.instrumentIds);
        } else if (event.type === "feed.status") {
          setFeedStatuses((prev) => {
            const idx = prev.findIndex((s) => s.streamKey === event.status.streamKey);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = event.status;
              return next;
            }
            return [...prev, event.status];
          });
        } else if (event.type === "download.updated") {
          const isNewJob = !knownDownloadJobIdsRef.current.has(event.job.jobId);
          knownDownloadJobIdsRef.current.add(event.job.jobId);
          setDownloadJobs((prev) => {
            const idx = prev.findIndex((j) => j.jobId === event.job.jobId);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = event.job;
              return next;
            }
            return [event.job, ...prev];
          });
          if (event.job.state === "COMPLETED" || isNewJob) {
            void refreshLocalDatasets();
          }
        } else if (event.type === "plugin.evaluated") {
          for (const pane of currentVisible) {
            if (paneReplayByIdRef.current[pane.id]) continue;
            const loaded = paneLoadedMarketRef.current[pane.id];
            if (
              event.instrumentId === pane.instrumentId &&
              event.timeframe === pane.timeframe &&
              (!loaded ||
                (loaded.instrumentId === pane.instrumentId &&
                  loaded.timeframe === pane.timeframe))
            ) {
              const paneBars = paneBarsRef.current[pane.id] ?? [];
              const loadedBarsCount = paneBars.length;
              const targetWindowBars = Math.min(loadedBarsCount, MAX_COMPUTE_STATE_BARS);
              const lastBar = paneBars[loadedBarsCount - 1];
              let lastClosedAvailableTs = 0;
              for (let i = loadedBarsCount - 1; i >= 0; i -= 1) {
                if (paneBars[i]!.isClosed !== false) {
                  lastClosedAvailableTs = paneBars[i]!.tsAvailable;
                  break;
                }
              }
              const latestBarFloorTs = Math.max(lastBar?.tsEvent ?? 0, lastClosedAvailableTs);
              const isTruncatedLiveSeries =
                loadedBarsCount > INITIAL_CHART_BARS &&
                event.series.length < targetWindowBars &&
                event.cutoffTs >= latestBarFloorTs;

              updatePaneData(pane.id, (cur) => {
                if (!isFreshPluginEvaluation(cur, event)) {
                  return cur;
                }
                const existingSeries = cur.seriesByPlugin[event.pluginId];
                const nextSeries =
                  isTruncatedLiveSeries &&
                  existingSeries !== undefined &&
                  existingSeries.length > event.series.length
                    ? existingSeries
                    : event.series;
                const others = cur.overlays.filter(
                  (o) => !(o.source === "DETERMINISTIC" && o.pluginId === event.pluginId),
                );
                return {
                  ...cur,
                  seriesByPlugin: {
                    ...cur.seriesByPlugin,
                    [event.pluginId]: nextSeries,
                  },
                  ...(event.seriesMeta
                    ? {
                        seriesMetaByPlugin: {
                          ...cur.seriesMetaByPlugin,
                          [event.pluginId]: event.seriesMeta,
                        },
                      }
                    : {}),
                  overlays: mergeOverlays(others, event.overlays),
                  lastPluginCutoffTs: {
                    ...(cur.lastPluginCutoffTs ?? {}),
                    [event.pluginId]: event.cutoffTs,
                  },
                };
              });

              if (isTruncatedLiveSeries) {
                schedulePaneChartStateRefresh(
                  pane.id,
                  pane.instrumentId,
                  pane.timeframe,
                  loadedBarsCount,
                  paneReqSeqRef.current[pane.id] ?? 0,
                );
              }
            }
          }
        } else if (event.type === "overlay.updated") {
          const matchedPanes = currentVisible.filter(
            (p) => !paneReplayByIdRef.current[p.id] && p.instrumentId === event.overlay.instrumentId,
          );
          for (const pane of matchedPanes) {
            void gatewayClient
              .listOverlays(pane.instrumentId, pane.timeframe)
              .then((overlayList) => {
                updatePaneData(pane.id, (cur) => ({
                  ...cur,
                  overlays: reconcilePaneOverlays(overlayList, cur.overlays),
                }));
              })
              .catch(() => {});
          }
        } else if (event.type === "alert.triggered") {
          setTriggers((prev) => [event.trigger, ...prev].slice(0, 50));
          if (gatewayClient.listSnapshots) {
            void gatewayClient.listSnapshots({ limit: 50 }).then(setSnapshots).catch(() => {});
          }
        } else if (event.type === "system.mode_changed") {
          setSystemMode(event.nextMode);
        }
      },
      (status) => {
        const prev = prevWsStatusRef.current;
        prevWsStatusRef.current = status;
        setWsStatus(status);
        if (status === "connected") {
          if (hasWsConnectedRef.current && prev !== "connected") {
            refreshVisiblePanesInBackgroundRef.current();
          }
          hasWsConnectedRef.current = true;
        }
      },
    );
    return () => {
      hasWsConnectedRef.current = false;
      prevWsStatusRef.current = null;
      unsubscribe();
    };
  }, [gatewayClient, refreshLocalDatasets, schedulePaneChartStateRefresh, updatePaneData]);

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") {
      return;
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        lastHiddenAtRef.current = Date.now();
        return;
      }
      if (document.visibilityState === "visible" && lastHiddenAtRef.current !== null) {
        const hiddenDurationMs = Date.now() - lastHiddenAtRef.current;
        lastHiddenAtRef.current = null;
        if (hiddenDurationMs >= 15_000) {
          refreshVisiblePanesInBackgroundRef.current();
        }
      }
    };
    const handleOnline = () => {
      refreshVisiblePanesInBackgroundRef.current();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("online", handleOnline);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  const filteredOverlays = useMemo(
    () => filterOverlays(overlays, activeSources, activeKindGroups),
    [overlays, activeSources, activeKindGroups],
  );

  const setLocale = useCallback((next: WorkbenchLocale) => {
    setLocaleState(next);
    persistLocalePreference(next);
  }, []);

  const toggleLocale = useCallback(() => {
    setLocaleState((prev) => {
      const next: WorkbenchLocale = prev === "zh-CN" ? "en" : "zh-CN";
      persistLocalePreference(next);
      return next;
    });
  }, []);

  useEffect(() => {
    syncDocumentLocale(locale, messages.documentTitle);
  }, [locale, messages.documentTitle]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === "dark" ? "light" : "dark"));
  }, []);

  const toggleKeepDaemonOnClose = useCallback(async () => {
    const next = !keepDaemonOnClose;
    setKeepDaemonOnClose(next);
    if (typeof window !== "undefined" && window.talariaBridge?.setKeepDaemonOnClose) {
      await window.talariaBridge.setKeepDaemonOnClose(next);
    }
  }, [keepDaemonOnClose]);

  const toggleSourceFilter = useCallback((source: OutputSource) => {
    setActiveSources((prev) =>
      prev.includes(source) ? prev.filter((s) => s !== source) : [...prev, source],
    );
  }, []);

  const toggleKindGroupFilter = useCallback((group: OverlayKindFilterGroup) => {
    setActiveKindGroups((prev) =>
      prev.includes(group) ? prev.filter((g) => g !== group) : [...prev, group],
    );
  }, []);

  const runMutation = useCallback(async (action: () => Promise<void>) => {
    setErrorBanner(null);
    try {
      await action();
    } catch (error) {
      setErrorBanner(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const togglePlugin = useCallback(
    async (pluginId: string, enabled: boolean, params: Record<string, unknown>) => {
      await runMutation(async () => {
        await gatewayClient.setPluginConfig(pluginId, { enabled, params });
        const targets = visiblePanesRef.current.filter((pane) => !paneReplayByIdRef.current[pane.id]);
        const [pluginList, auditList, ...paneResults] = await Promise.all([
          gatewayClient.listPlugins(),
          gatewayClient.listAuditRecords(20),
          ...targets.map(async (pane) => {
            const computeLimit = Math.min(
              Math.max((paneBarsRef.current[pane.id] ?? []).length, INITIAL_CHART_BARS),
              MAX_COMPUTE_STATE_BARS,
            );
            const [chartState, overlayList] = await Promise.all([
              gatewayClient.computeChartState(pane.instrumentId, pane.timeframe, Date.now(), computeLimit),
              gatewayClient.listOverlays(pane.instrumentId, pane.timeframe),
            ]);
            return { paneId: pane.id, chartState, overlayList };
          }),
        ]);
        setPlugins(pluginList);
        setAudits(auditList);
        setPaneDataById((prev) => {
          const next = { ...prev };
          for (const res of paneResults) {
            const cur = next[res.paneId] ?? EMPTY_PANE_RUNTIME_STATE;
            next[res.paneId] = {
              ...cur,
              seriesByPlugin: res.chartState.seriesByPlugin,
              seriesMetaByPlugin: res.chartState.seriesMetaByPlugin ?? {},
              overlays: mergeOverlays(res.overlayList, res.chartState.overlays),
            };
          }
          return next;
        });
      });
    },
    [gatewayClient, runMutation],
  );

  const refreshOverlaysForInstrument = useCallback(
    async (targetInstrumentId: string) => {
      const matchingPanes = visiblePanesRef.current.filter(
        (p) => p.instrumentId === targetInstrumentId,
      );
      const uniqueTimeframes = Array.from(new Set(matchingPanes.map((p) => p.timeframe)));
      const [auditList, ...tfResults] = await Promise.all([
        gatewayClient.listAuditRecords(20),
        ...uniqueTimeframes.map(async (tf) => ({
          tf,
          overlays: await gatewayClient.listOverlays(targetInstrumentId, tf),
        })),
      ]);
      const byTimeframe = new Map(tfResults.map((r) => [r.tf, r.overlays]));
      setPaneDataById((prev) => {
        const next = { ...prev };
        for (const pane of matchingPanes) {
          const persisted = byTimeframe.get(pane.timeframe);
          if (!persisted) continue;
          const cur = next[pane.id] ?? EMPTY_PANE_RUNTIME_STATE;
          next[pane.id] = {
            ...cur,
            overlays: reconcilePaneOverlays(persisted, cur.overlays),
          };
        }
        return next;
      });
      setAudits(auditList);
    },
    [gatewayClient],
  );

  const persistHumanOverlayEdit = useCallback(
    async (
      overlayId: string,
      patch: HumanOverlayEditInput,
      existing?: ChartOverlay,
    ): Promise<ChartOverlay> => {
      try {
        return await gatewayClient.editOverlayAsHuman(overlayId, patch);
      } catch (error) {
        const isNotFound = error instanceof GatewayHttpError && error.statusCode === 404;
        if (!isNotFound || !existing || existing.source === "HUMAN") {
          throw error;
        }
        const nowTs = Date.now();
        const rootOverlayId = existing.lineage[0]?.rootOverlayId ?? existing.overlayId;
        const promoted: ChartOverlay = {
          ...existing,
          overlayId: `ov-human-${nowTs}-${Math.random().toString(36).slice(2, 8)}`,
          source: "HUMAN",
          title: patch.title ?? existing.title,
          geometry: patch.geometry ?? existing.geometry,
          lineage: [
            ...existing.lineage,
            {
              parentOverlayId: existing.overlayId,
              rootOverlayId,
              previousSource: existing.source,
              editedBy: "human",
              editedTs: nowTs,
            },
          ],
          createdTs: nowTs,
          updatedTs: nowTs,
          active: true,
        };
        return gatewayClient.upsertOverlay(promoted);
      }
    },
    [gatewayClient],
  );

  const addHumanKeyLevel = useCallback(
    async (title: string, price: DecimalStr) => {
      if (paneReplayByIdRef.current[focusedPaneRef.current.id]) return;
      await runMutation(async () => {
        const targetPane = focusedPaneRef.current;
        const targetBars = paneBarsRef.current[targetPane.id] ?? [];
        const nowTs = Date.now();
        const startTs = targetBars[0]?.tsEvent ?? nowTs;
        const overlay: ChartOverlay = {
          overlayId: `ov-human-${nowTs}-${Math.random().toString(36).slice(2, 8)}`,
          instrumentId: targetPane.instrumentId,
          kind: "key_level",
          source: "HUMAN",
          title,
          geometry: {
            kind: "key_level",
            price: assertDecimalStr(price),
            startTs,
          },
          lineage: [],
          createdTs: nowTs,
          updatedTs: nowTs,
          active: true,
        };
        await gatewayClient.upsertOverlay(overlay);
        await refreshOverlaysForInstrument(targetPane.instrumentId);
      });
    },
    [gatewayClient, refreshOverlaysForInstrument, runMutation],
  );

  const editOverlayAsHuman = useCallback(
    async (
      overlayId: string,
      titleOrPatch: string | HumanOverlayEditInput,
      price?: DecimalStr,
    ) => {
      if (paneReplayByIdRef.current[focusedPaneRef.current.id]) return;
      await runMutation(async () => {
        const targetPane = focusedPaneRef.current;
        const existing =
          overlays.find((o) => o.overlayId === overlayId) ??
          Object.values(paneDataById)
            .flatMap((d) => d.overlays)
            .find((o) => o.overlayId === overlayId);
        const patch: HumanOverlayEditInput =
          typeof titleOrPatch === "string"
            ? {
                title: titleOrPatch,
                ...(price && existing?.geometry.kind === "key_level"
                  ? { geometry: { ...existing.geometry, price } }
                  : {}),
              }
            : titleOrPatch;
        await persistHumanOverlayEdit(overlayId, patch, existing);
        await refreshOverlaysForInstrument(existing?.instrumentId ?? targetPane.instrumentId);
      });
    },
    [
      overlays,
      paneDataById,
      persistHumanOverlayEdit,
      refreshOverlaysForInstrument,
      runMutation,
    ],
  );

  const createCanvasOverlay = useCallback(
    async (paneId: string, input: CreateCanvasOverlayInput): Promise<ChartOverlay | null> => {
      if (paneReplayByIdRef.current[paneId]) return null;
      let saved: ChartOverlay | null = null;
      await runMutation(async () => {
        const targetPane =
          visiblePanesRef.current.find((p) => p.id === paneId) ?? focusedPaneRef.current;
        const nowTs = Date.now();
        const overlay: ChartOverlay = {
          overlayId: input.overlayId,
          instrumentId: targetPane.instrumentId,
          kind: input.kind,
          source: "HUMAN",
          title: input.title,
          geometry: input.geometry,
          lineage: [],
          createdTs: nowTs,
          updatedTs: nowTs,
          active: true,
        };
        saved = await gatewayClient.upsertOverlay(overlay);
        await refreshOverlaysForInstrument(targetPane.instrumentId);
      });
      return saved;
    },
    [gatewayClient, refreshOverlaysForInstrument, runMutation],
  );

  const editCanvasOverlayGeometry = useCallback(
    async (
      paneId: string,
      overlayId: string,
      geometry: ChartOverlayGeometry,
      title?: string,
    ): Promise<ChartOverlay | null> => {
      if (paneReplayByIdRef.current[paneId]) return null;
      let saved: ChartOverlay | null = null;
      await runMutation(async () => {
        const targetPane =
          visiblePanesRef.current.find((p) => p.id === paneId) ?? focusedPaneRef.current;
        const existing = (paneDataById[paneId]?.overlays ?? overlays).find(
          (o) => o.overlayId === overlayId,
        );
        const patch: HumanOverlayEditInput = {
          geometry,
          ...(title ? { title } : {}),
        };
        saved = await persistHumanOverlayEdit(overlayId, patch, existing);
        await refreshOverlaysForInstrument(existing?.instrumentId ?? targetPane.instrumentId);
      });
      return saved;
    },
    [
      overlays,
      paneDataById,
      persistHumanOverlayEdit,
      refreshOverlaysForInstrument,
      runMutation,
    ],
  );

  const deactivateCanvasOverlay = useCallback(
    async (paneId: string, overlayId: string): Promise<ChartOverlay | null> => {
      if (paneReplayByIdRef.current[paneId]) return null;
      if (!gatewayClient.deactivateOverlay) return null;
      let deactivated: ChartOverlay | null = null;
      await runMutation(async () => {
        const targetPane =
          visiblePanesRef.current.find((p) => p.id === paneId) ?? focusedPaneRef.current;
        const existing = (paneDataById[paneId]?.overlays ?? overlays).find(
          (o) => o.overlayId === overlayId,
        );
        deactivated = await gatewayClient.deactivateOverlay!(overlayId);
        await refreshOverlaysForInstrument(existing?.instrumentId ?? targetPane.instrumentId);
      });
      return deactivated;
    },
    [gatewayClient, overlays, paneDataById, refreshOverlaysForInstrument, runMutation],
  );

  const restoreCanvasOverlay = useCallback(
    async (paneId: string, overlay: ChartOverlay): Promise<ChartOverlay | null> => {
      if (paneReplayByIdRef.current[paneId]) return null;
      let restored: ChartOverlay | null = null;
      await runMutation(async () => {
        const targetPane =
          visiblePanesRef.current.find((p) => p.id === paneId) ?? focusedPaneRef.current;
        const nextOverlay: ChartOverlay = {
          ...overlay,
          instrumentId: overlay.instrumentId || targetPane.instrumentId,
          active: true,
          updatedTs: Date.now(),
        };
        restored = await gatewayClient.upsertOverlay(nextOverlay);
        await refreshOverlaysForInstrument(nextOverlay.instrumentId);
      });
      return restored;
    },
    [gatewayClient, refreshOverlaysForInstrument, runMutation],
  );

  const handleProtectedDeleteBlocked = useCallback(() => {
    showDrawingNotice(messages.deterministicOverlayProtectedNotice);
  }, [messages.deterministicOverlayProtectedNotice, showDrawingNotice]);

  const reviewDraft = useCallback(
    async (draftId: string, decision: "APPROVED" | "REJECTED") => {
      await runMutation(async () => {
        await gatewayClient.reviewDraft(draftId, decision);
        const uniqueMarkets = new Map<string, { instrumentId: string; timeframe: Timeframe }>();
        for (const p of visiblePanesRef.current) {
          uniqueMarkets.set(`${p.instrumentId}|${p.timeframe}`, {
            instrumentId: p.instrumentId,
            timeframe: p.timeframe,
          });
        }
        const marketEntries = Array.from(uniqueMarkets.entries());
        const [draftList, auditList, ...overlayResults] = await Promise.all([
          gatewayClient.listDrafts(undefined, "PENDING_REVIEW"),
          gatewayClient.listAuditRecords(20),
          ...marketEntries.map(async ([key, m]) => ({
            key,
            overlays: await gatewayClient.listOverlays(m.instrumentId, m.timeframe),
          })),
        ]);
        const overlaysByMarket = new Map(overlayResults.map((r) => [r.key, r.overlays]));
        setDrafts(draftList);
        setAudits(auditList);
        setPaneDataById((prev) => {
          const next = { ...prev };
          for (const pane of visiblePanesRef.current) {
            const list = overlaysByMarket.get(`${pane.instrumentId}|${pane.timeframe}`);
            if (list) {
              const cur = next[pane.id] ?? EMPTY_PANE_RUNTIME_STATE;
              next[pane.id] = {
                ...cur,
                overlays: reconcilePaneOverlays(list, cur.overlays),
              };
            }
          }
          return next;
        });
      });
    },
    [gatewayClient, runMutation],
  );

  const createAlertRule = useCallback(
    async (input: CreateAlertRuleInput) => {
      await runMutation(async () => {
        const nowTs = Date.now();
        const condition: AlertRule["condition"] =
          input.kind === "overlay_touch"
            ? { kind: "overlay_touch", overlayId: input.value }
            : input.kind === "plugin_signal"
              ? {
                  kind: "plugin_signal",
                  pluginId: input.pluginId,
                  signalName: input.signalName,
                }
              : { kind: input.kind, threshold: assertDecimalStr(input.value) };

        const rule: AlertRule = {
          alertId: `alert-${nowTs}-${Math.random().toString(36).slice(2, 8)}`,
          instrumentId,
          timeframe,
          name: input.name,
          condition,
          enabled: true,
          cooldownMs: 60_000,
          createdTs: nowTs,
          updatedTs: nowTs,
        };
        await gatewayClient.upsertAlertRule(rule);
        const [alertList, auditList] = await Promise.all([
          gatewayClient.listAlertRules(instrumentId),
          gatewayClient.listAuditRecords(20),
        ]);
        setAlerts(alertList);
        setAudits(auditList);
      });
    },
    [gatewayClient, instrumentId, runMutation, timeframe],
  );

  const disableAlertRule = useCallback(
    async (alertId: string) => {
      await runMutation(async () => {
        await gatewayClient.disableAlertRule(alertId);
        const [alertList, auditList] = await Promise.all([
          gatewayClient.listAlertRules(instrumentId),
          gatewayClient.listAuditRecords(20),
        ]);
        setAlerts(alertList);
        setAudits(auditList);
      });
    },
    [gatewayClient, instrumentId, runMutation],
  );

  const inspectSnapshot = useCallback(
    async (snapshotId: string, triggerMeta?: SnapshotReplayTriggerMeta) => {
      const targetPane = focusedPaneRef.current;
      setErrorBanner(null);
      try {
        if (gatewayClient.replaySnapshot) {
          const payload = await gatewayClient.replaySnapshot(snapshotId);
          const replayState = buildPaneReplayState(
            payload,
            targetPane.instrumentId,
            targetPane.timeframe,
            triggerMeta,
          );
          setInspectedSnapshot(payload.snapshot);
          paneReplayByIdRef.current = {
            ...paneReplayByIdRef.current,
            [targetPane.id]: replayState,
          };
          setPaneReplayByPaneId(paneReplayByIdRef.current);
          paneDrawingHandlesRef.current.get(targetPane.id)?.bridge.setReadOnly(true);
          syncFocusedStreams();
          if (isMobile) {
            setMobileTab("chart");
          }
          return;
        }
        const snapshot = await gatewayClient.getSnapshot(snapshotId);
        setInspectedSnapshot(snapshot);
      } catch (error) {
        setErrorBanner(error instanceof Error ? error.message : String(error));
      }
    },
    [gatewayClient, isMobile, syncFocusedStreams],
  );

  const exitSnapshotReplay = useCallback(
    (explicitPaneId?: string) => {
      const paneId = explicitPaneId ?? focusedPaneRef.current.id;
      if (!paneReplayByIdRef.current[paneId]) {
        return;
      }
      const nextReplayMap = { ...paneReplayByIdRef.current };
      delete nextReplayMap[paneId];
      paneReplayByIdRef.current = nextReplayMap;
      setPaneReplayByPaneId(nextReplayMap);
      paneDrawingHandlesRef.current.get(paneId)?.bridge.setReadOnly(false);

      const slot = paneSlotsRef.current.find((p) => p.id === paneId);
      if (slot) {
        void refreshPaneMarket(
          paneId,
          slot.instrumentId,
          slot.timeframe,
          true,
          paneId === focusedPaneRef.current.id,
        );
      } else {
        syncFocusedStreams();
      }
    },
    [refreshPaneMarket, syncFocusedStreams],
  );

  const refreshVelaAlertsAndAudits = useCallback(async () => {
    try {
      const [alertList, auditList] = await Promise.all([
        gatewayClient.listAlertRules(focusedPaneRef.current.instrumentId),
        gatewayClient.listAuditRecords(20),
      ]);
      setAlerts(alertList);
      setAudits(auditList);
    } catch {
      // Non-fatal refresh error
    }
  }, [gatewayClient]);

  const refreshVelaPluginsAndAudits = useCallback(async () => {
    try {
      const [pluginList, auditList] = await Promise.all([
        gatewayClient.listPlugins(),
        gatewayClient.listAuditRecords(20),
      ]);
      setPlugins(pluginList);
      setAudits(auditList);
    } catch {
      // Non-fatal refresh error
    }
  }, [gatewayClient]);

  const clearInspectedSnapshot = useCallback(() => {
    setInspectedSnapshot(null);
  }, []);

  const freezeCurrentSnapshot = useCallback(
    async (explicitPaneId?: string): Promise<EvidenceSnapshot | null> => {
      if (!gatewayClient.freezeSnapshot) {
        return null;
      }
      const targetPaneId = explicitPaneId ?? focusedPaneRef.current.id;
      const targetPane =
        visiblePanesRef.current.find((p) => p.id === targetPaneId) ?? focusedPaneRef.current;
      if (paneReplayByIdRef.current[targetPane.id]) {
        return null;
      }
      setFreezingSnapshot(true);
      setErrorBanner(null);
      try {
        const currentBars = paneBarsRef.current[targetPane.id] ?? [];
        const limitBars = Math.min(Math.max(200, currentBars.length), 2000);
        const created = await gatewayClient.freezeSnapshot({
          instrumentId: targetPane.instrumentId,
          timeframe: targetPane.timeframe,
          cutoffTs: Date.now(),
          limitBars,
          includeDerivatives: true,
          includeLiquidations: true,
          includeOrderBookSummaries: true,
          reason: "MANUAL_VIEW",
        });
        setSnapshots((prev) =>
          [created, ...prev.filter((item) => item.snapshotId !== created.snapshotId)].slice(0, 50),
        );
        setInspectedSnapshot(created);
        setBottomConsoleTab("snapshots");
        void gatewayClient.listAuditRecords(20).then(setAudits).catch(() => {});
        return created;
      } catch (error) {
        setErrorBanner(error instanceof Error ? error.message : String(error));
        return null;
      } finally {
        setFreezingSnapshot(false);
      }
    },
    [gatewayClient],
  );

  const triggerLatchingStop = useCallback(
    async (reason: string) => {
      await runMutation(async () => {
        const res = await gatewayClient.triggerLatchingStop(reason);
        setSystemMode(res.mode);
        setAudits(await gatewayClient.listAuditRecords(20));
      });
    },
    [gatewayClient, runMutation],
  );

  const releaseLatchingStop = useCallback(async () => {
    await runMutation(async () => {
      const res = await gatewayClient.releaseLatchingStop();
      setSystemMode(res.mode);
      setAudits(await gatewayClient.listAuditRecords(20));
    });
  }, [gatewayClient, runMutation]);

  const focusedReplay = paneReplayByPaneId[focusedPane.id] ?? null;
  const focusedEffectiveInstrumentId = focusedReplay
    ? focusedReplay.snapshot.instrumentId
    : instrumentId;

  const activeInstrument = useMemo(
    () => instruments.find((i) => i.instrumentId === focusedEffectiveInstrumentId) ?? null,
    [instruments, focusedEffectiveInstrumentId],
  );

  const activeVenue = useMemo(() => {
    if (activeInstrument?.venue) return activeInstrument.venue;
    if (focusedEffectiveInstrumentId.includes(":")) {
      return focusedEffectiveInstrumentId.split(":")[0]!.toLowerCase();
    }
    return venues.find((v) => v.status === "ACTIVE")?.venue ?? "binance";
  }, [activeInstrument, focusedEffectiveInstrumentId, venues]);

  const activeVenueShortLabel = useMemo(() => {
    return (
      venues.find((v) => v.venue === activeVenue)?.shortName ??
      (activeVenue === "okx" ? "OKX" : "Binance")
    );
  }, [venues, activeVenue]);

  const activeContractType: ContractType = useMemo(() => {
    if (activeInstrument) return activeInstrument.contractType;
    return focusedEffectiveInstrumentId.endsWith("-SPOT") ? "spot" : "perpetual";
  }, [activeInstrument, focusedEffectiveInstrumentId]);

  const activePairLabel = useMemo(() => {
    if (activeInstrument) {
      return `${activeInstrument.baseAsset}/${activeInstrument.quoteAsset}`;
    }
    return focusedEffectiveInstrumentId
      .replace(/^[A-Z0-9_]+:/i, "")
      .replace(/-(?:PERP|SPOT)$/i, "")
      .replace("-", "/");
  }, [activeInstrument, instrumentId]);

  const discoverVenueInstruments = useCallback(
    async (
      venue: string,
      options?: {
        readonly search?: string;
        readonly refresh?: boolean;
        readonly contractType?: ContractType;
      },
    ) => gatewayClient.discoverVenueInstruments(venue, options),
    [gatewayClient],
  );

  const addChartPane = useCallback(
    (nextInstrumentId: string) => {
      const prevFocused = focusedPaneRef.current;
      const newPaneId = `pane-${nextPaneSeqRef.current}`;
      nextPaneSeqRef.current += 1;
      const newSlot: ChartPaneSlot = {
        id: newPaneId,
        instrumentId: nextInstrumentId,
        timeframe: linkageSettingsRef.current.timeframe ? prevFocused.timeframe : "1h",
      };
      setPaneSlots((prev) => {
        const base = linkageSettingsRef.current.symbol
          ? prev.map((slot) => ({ ...slot, instrumentId: nextInstrumentId }))
          : prev;
        const next = [...base, newSlot];
        paneSlotsRef.current = next;
        visiblePanesRef.current = next;
        return next;
      });
      focusedPaneRef.current = newSlot;
      setFocusedPaneId(newPaneId);
      setPaneDataById((prev) => ({
        ...prev,
        [newPaneId]: EMPTY_PANE_RUNTIME_STATE,
      }));
      if (nextInstrumentId !== prevFocused.instrumentId) {
        void syncFocusedInstrumentMeta(nextInstrumentId);
      }
    },
    [syncFocusedInstrumentMeta],
  );

  const selectInstrumentFromVenue = useCallback(
    async (venue: string, nextInstrumentId: string) => {
      const intent = pickerIntentRef.current;
      await runMutation(async () => {
        const selected = await gatewayClient.selectVenueInstrument(venue, nextInstrumentId);
        const [instrumentList, auditList] = await Promise.all([
          gatewayClient.listInstruments(),
          gatewayClient.listAuditRecords(20),
        ]);
        setInstruments(instrumentList);
        setAudits(auditList);
        if (intent.kind === "new-chart") {
          addChartPane(selected.instrumentId);
        } else {
          const targetPaneId = intent.paneId ?? focusedPaneRef.current.id;
          setPaneInstrument(targetPaneId, selected.instrumentId);
        }
      });
    },
    [addChartPane, gatewayClient, runMutation, setPaneInstrument],
  );

  const openDownloadsModal = useCallback((preselectedInstrument?: Instrument) => {
    setDownloadPreselectInstrument(preselectedInstrument ?? null);
    setDownloadsOpen(true);
  }, []);

  const enqueueDownloadJob = useCallback(
    async (input: CreateDownloadJobInput): Promise<DownloadJob> => {
      if (!gatewayClient.enqueueDownloadJob) {
        throw new Error("Download API not configured");
      }
      const created = await gatewayClient.enqueueDownloadJob(input);
      knownDownloadJobIdsRef.current.add(created.jobId);
      setDownloadJobs((prev) => {
        const idx = prev.findIndex((j) => j.jobId === created.jobId);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = created;
          return next;
        }
        return [created, ...prev];
      });
      void refreshLocalDatasets();
      return created;
    },
    [gatewayClient, refreshLocalDatasets],
  );

  const controlDownloadJob = useCallback(
    async (jobId: string, action: "pause" | "resume" | "cancel") => {
      await runMutation(async () => {
        if (!gatewayClient.controlDownloadJob) return;
        const updated = await gatewayClient.controlDownloadJob(jobId, action);
        setDownloadJobs((prev) => {
          const idx = prev.findIndex((j) => j.jobId === updated.jobId);
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = updated;
            return next;
          }
          return [updated, ...prev];
        });
      });
    },
    [gatewayClient, runMutation],
  );

  const syncLocalDatasets = useCallback(
    async (targetInstrumentId?: string): Promise<IncrementalSyncResult> => {
      if (!gatewayClient.syncLocalDatasets) {
        throw new Error("Download sync API not configured");
      }
      const result = await gatewayClient.syncLocalDatasets(
        targetInstrumentId ? { instrumentId: targetInstrumentId } : {},
      );
      if (result.enqueuedJobs.length > 0) {
        for (const job of result.enqueuedJobs) {
          knownDownloadJobIdsRef.current.add(job.jobId);
        }
        setDownloadJobs((prev) => {
          const next = [...prev];
          for (const job of result.enqueuedJobs) {
            const idx = next.findIndex((j) => j.jobId === job.jobId);
            if (idx >= 0) {
              next[idx] = job;
            } else {
              next.unshift(job);
            }
          }
          return next;
        });
      }
      await refreshLocalDatasets();
      return result;
    },
    [gatewayClient, refreshLocalDatasets],
  );

  const clearViewingCache = useCallback(
    async (targetInstrumentId?: string): Promise<ClearViewingCacheResult> => {
      if (!gatewayClient.clearViewingCache) {
        throw new Error("Viewing cache API not configured");
      }
      const res = await gatewayClient.clearViewingCache(targetInstrumentId);
      setViewingCacheStats(res.remainingStats);
      void gatewayClient.listAuditRecords(20).then(setAudits).catch(() => {});
      return res;
    },
    [gatewayClient],
  );

  const deleteArchivedDataset = useCallback(
    async (targetInstrumentId: string): Promise<DeleteArchivedDatasetResult> => {
      if (!gatewayClient.deleteArchivedDataset) {
        throw new Error("Archive deletion API not configured");
      }
      const res = await gatewayClient.deleteArchivedDataset(targetInstrumentId);
      await refreshLocalDatasets();
      void gatewayClient.listAuditRecords(20).then(setAudits).catch(() => {});
      return res;
    },
    [gatewayClient, refreshLocalDatasets],
  );

  const togglePinnedCollector = useCallback(
    async (targetInstrumentId: string) => {
      await runMutation(async () => {
        if (!gatewayClient.setPinnedCollectors) return;
        const nextIds = pinnedCollectors.includes(targetInstrumentId)
          ? pinnedCollectors.filter((id) => id !== targetInstrumentId)
          : [...pinnedCollectors, targetInstrumentId];
        const res = await gatewayClient.setPinnedCollectors(nextIds);
        setPinnedCollectors(res.instrumentIds);
        setAudits(await gatewayClient.listAuditRecords(20));
      });
    },
    [gatewayClient, pinnedCollectors, runMutation],
  );

  const loadMoreHistoryForPane = useCallback(
    async (paneId: string, explicitBeforeTs?: number) => {
      if (paneReplayByIdRef.current[paneId]) return;
      const pane = paneSlotsRef.current.find((p) => p.id === paneId);
      if (!pane) return;
      const curState = paneDataById[paneId] ?? EMPTY_PANE_RUNTIME_STATE;
      if (
        paneLoadingRef.current[paneId] ||
        paneLoadingMoreRef.current[paneId] ||
        !curState.hasMoreHistory
      ) {
        return;
      }
      const currentBars = paneBarsRef.current[paneId] ?? [];
      const oldestTs = explicitBeforeTs ?? currentBars[0]?.tsEvent;
      if (oldestTs === undefined) {
        return;
      }
      const reqSeq = paneReqSeqRef.current[paneId] ?? 0;
      const targetInstrumentId = pane.instrumentId;
      const targetTimeframe = pane.timeframe;
      paneLoadingMoreRef.current[paneId] = true;
      updatePaneData(paneId, (cur) => ({ ...cur, loadingMoreHistory: true }));
      try {
        const olderView = await gatewayClient.queryBars(
          targetInstrumentId,
          targetTimeframe,
          Date.now(),
          HISTORY_PAGE_BARS,
          true,
          oldestTs,
        );
        if (reqSeq !== (paneReqSeqRef.current[paneId] ?? 0)) {
          return;
        }
        const olderBars = olderView.bars.filter((b) => b.tsEvent < oldestTs);
        if (olderBars.length === 0) {
          updatePaneData(paneId, (cur) => ({ ...cur, hasMoreHistory: false }));
          return;
        }

        let mergedCount = currentBars.length + olderBars.length;
        updatePaneData(paneId, (cur) => {
          const byTs = new Map<number, BarRecord>();
          for (const b of olderBars) {
            byTs.set(b.tsEvent, b);
          }
          for (const b of cur.bars) {
            byTs.set(b.tsEvent, b);
          }
          const merged = Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
          mergedCount = merged.length;
          paneBarsRef.current[paneId] = merged;
          return {
            ...cur,
            bars: merged,
            derivatives: mergeDerivativeRecords(cur.derivatives, olderView.derivatives),
            orderBookSummaries: mergeOrderBookSummaries(
              cur.orderBookSummaries,
              olderView.orderBookSummaries ?? [],
            ),
            liquidations: mergeLiquidationRecords(
              cur.liquidations,
              olderView.liquidations ?? [],
              liquidationDedupKey,
            ),
          };
        });

        schedulePaneChartStateRefresh(
          paneId,
          targetInstrumentId,
          targetTimeframe,
          mergedCount,
          reqSeq,
        );
      } catch (error) {
        if (reqSeq === (paneReqSeqRef.current[paneId] ?? 0)) {
          setErrorBanner(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (reqSeq === (paneReqSeqRef.current[paneId] ?? 0)) {
          paneLoadingMoreRef.current[paneId] = false;
          updatePaneData(paneId, (cur) => ({ ...cur, loadingMoreHistory: false }));
        }
      }
    },
    [gatewayClient, paneDataById, schedulePaneChartStateRefresh, updatePaneData],
  );

  const loadMoreHistory = useCallback(
    async (explicitBeforeTs?: number) => {
      await loadMoreHistoryForPane(focusedPaneRef.current.id, explicitBeforeTs);
    },
    [loadMoreHistoryForPane],
  );

  const submitResearchJob = useCallback(
    async (request: ResearchScanJobRequest): Promise<ResearchScanJobRecord> => {
      if (!gatewayClient.submitResearchJob) {
        throw new Error("Research job submission API not configured");
      }
      const job = await gatewayClient.submitResearchJob(request);
      void gatewayClient.listAuditRecords(20).then(setAudits).catch(() => {});
      return job;
    },
    [gatewayClient],
  );

  const listResearchJobs = useCallback(
    async (limit?: number): Promise<readonly ResearchScanJobSummary[]> => {
      if (!gatewayClient.listResearchJobs) {
        return [];
      }
      return gatewayClient.listResearchJobs(limit);
    },
    [gatewayClient],
  );

  const getResearchJob = useCallback(
    async (jobId: string): Promise<ResearchScanJobRecord> => {
      if (!gatewayClient.getResearchJob) {
        throw new Error("Research job query API not configured");
      }
      return gatewayClient.getResearchJob(jobId);
    },
    [gatewayClient],
  );

  const cancelResearchJob = useCallback(
    async (jobId: string): Promise<ResearchScanJobRecord> => {
      if (!gatewayClient.cancelResearchJob) {
        throw new Error("Research job cancel API not configured");
      }
      const job = await gatewayClient.cancelResearchJob(jobId);
      void gatewayClient.listAuditRecords(20).then(setAudits).catch(() => {});
      return job;
    },
    [gatewayClient],
  );

  const navigateToTimestamp = useCallback(
    async (
      targetTs: number,
      options?: { readonly instrumentId?: string; readonly timeframe?: Timeframe },
    ) => {
      const targetPane = focusedPaneRef.current;
      const targetInstrumentId = options?.instrumentId ?? targetPane.instrumentId;
      const targetTimeframe = options?.timeframe ?? targetPane.timeframe;

      pendingNavRef.current = {
        paneId: targetPane.id,
        instrumentId: targetInstrumentId,
        timeframe: targetTimeframe,
        ts: targetTs,
        pagesFetched: 0,
        windowJumpTried: false,
      };

      if (
        targetPane.instrumentId !== targetInstrumentId ||
        targetPane.timeframe !== targetTimeframe
      ) {
        setPaneSlots((prev) => {
          const next = prev.map((slot) => {
            if (slot.id === targetPane.id) {
              return { ...slot, instrumentId: targetInstrumentId, timeframe: targetTimeframe };
            }
            if (linkageSettingsRef.current.symbol && linkageSettingsRef.current.timeframe) {
              return { ...slot, instrumentId: targetInstrumentId, timeframe: targetTimeframe };
            }
            if (linkageSettingsRef.current.symbol) {
              return { ...slot, instrumentId: targetInstrumentId };
            }
            if (linkageSettingsRef.current.timeframe) {
              return { ...slot, timeframe: targetTimeframe };
            }
            return slot;
          });
          paneSlotsRef.current = next;
          visiblePanesRef.current = next;
          return next;
        });
        if (targetPane.instrumentId !== targetInstrumentId) {
          void syncFocusedInstrumentMeta(targetInstrumentId);
        }
        syncFocusedStreams();
      }

      if (isMobile) {
        setMobileTab("chart");
      }
      setNavTick((n) => n + 1);
    },
    [isMobile, syncFocusedInstrumentMeta, syncFocusedStreams],
  );

  useEffect(() => {
    const pending = pendingNavRef.current;
    if (!pending) return;

    const data = paneDataById[pending.paneId];
    if (!data || data.loading || data.loadingMoreHistory) {
      return;
    }
    if (
      data.loadedMarket?.instrumentId !== pending.instrumentId ||
      data.loadedMarket?.timeframe !== pending.timeframe
    ) {
      return;
    }

    const tfMs = timeframeToMs(pending.timeframe);
    if (
      data.bars.length > 0 &&
      pending.ts < data.bars[0]!.tsEvent &&
      data.hasMoreHistory &&
      !pending.windowJumpTried
    ) {
      const gapBars = (data.bars[0]!.tsEvent - pending.ts) / tfMs;
      if (gapBars <= HISTORY_PAGE_BARS * 2 && pending.pagesFetched < 10) {
        pending.pagesFetched += 1;
        void loadMoreHistoryForPane(pending.paneId);
        return;
      }

      // Target timestamp is far earlier than currently loaded bars; jump-load a window around targetTs.
      pending.windowJumpTried = true;
      const reqSeq = paneReqSeqRef.current[pending.paneId] ?? 0;
      const targetBeforeTs = pending.ts + Math.round(tfMs * (HISTORY_PAGE_BARS / 2));
      paneLoadingMoreRef.current[pending.paneId] = true;
      updatePaneData(pending.paneId, (cur) => ({ ...cur, loadingMoreHistory: true }));
      void gatewayClient
        .queryBars(
          pending.instrumentId,
          pending.timeframe,
          Date.now(),
          HISTORY_PAGE_BARS,
          true,
          targetBeforeTs,
        )
        .then((windowView) => {
          if (reqSeq !== (paneReqSeqRef.current[pending.paneId] ?? 0)) {
            return;
          }
          const sorted = [...windowView.bars].sort((a, b) => a.tsEvent - b.tsEvent);
          if (sorted.length > 0) {
            paneBarsRef.current[pending.paneId] = sorted;
            updatePaneData(pending.paneId, (cur) => ({
              ...cur,
              bars: sorted,
              derivatives: mergeDerivativeRecords(cur.derivatives, windowView.derivatives),
              orderBookSummaries: mergeOrderBookSummaries(
                cur.orderBookSummaries,
                windowView.orderBookSummaries ?? [],
              ),
              liquidations: mergeLiquidationRecords(
                cur.liquidations,
                windowView.liquidations ?? [],
                liquidationDedupKey,
              ),
              hasMoreHistory: sorted.length >= HISTORY_PAGE_BARS,
              loadingMoreHistory: false,
            }));
            schedulePaneChartStateRefresh(
              pending.paneId,
              pending.instrumentId,
              pending.timeframe,
              sorted.length,
              reqSeq,
            );
          } else {
            updatePaneData(pending.paneId, (cur) => ({ ...cur, loadingMoreHistory: false }));
          }
        })
        .catch(() => {
          if (reqSeq === (paneReqSeqRef.current[pending.paneId] ?? 0)) {
            updatePaneData(pending.paneId, (cur) => ({ ...cur, loadingMoreHistory: false }));
          }
        })
        .finally(() => {
          if (reqSeq === (paneReqSeqRef.current[pending.paneId] ?? 0)) {
            paneLoadingMoreRef.current[pending.paneId] = false;
          }
        });
      return;
    }

    const effectivePaneId = isMobile ? "mobile-chart" : pending.paneId;
    const existingRange = chartSyncHubRef.current?.getPaneVisibleRange(effectivePaneId);
    const rawSpan =
      existingRange && existingRange.to > existingRange.from
        ? existingRange.to - existingRange.from
        : tfMs * 60;
    const span = Math.min(Math.max(rawSpan, tfMs * 20), tfMs * 100);
    let from = pending.ts - Math.round(span * 0.35);
    let to = pending.ts + Math.round(span * 0.65);
    if (data.bars.length > 0) {
      const earliestBarTs = data.bars[0]!.tsEvent;
      if (from < earliestBarTs - tfMs * 2) {
        from = earliestBarTs - tfMs * 2;
        to = Math.max(to, from + span);
      }
    }
    const range = { from, to };

    const applied = chartSyncHubRef.current?.setPaneVisibleRange(effectivePaneId, range);
    if (applied) {
      pendingNavRef.current = null;
    }
  }, [
    gatewayClient,
    isMobile,
    loadMoreHistoryForPane,
    mobileTab,
    navTick,
    paneDataById,
    schedulePaneChartStateRefresh,
    updatePaneData,
  ]);

  const openRightInspector = useCallback(
    (tab: RightInspectorTab, focusPluginId?: string) => {
      setFocusedPluginId(focusPluginId ?? null);
      workspaceRef.current?.openSidePanel(tab);
    },
    [],
  );

  const toggleRightInspector = useCallback((tab: RightInspectorTab) => {
    setFocusedPluginId(null);
    workspaceRef.current?.toggleSidePanel(tab);
  }, []);

  const handleSidePanelsChange = useCallback(
    (openTabs: readonly RightInspectorTab[], activeSideTab: RightInspectorTab | null) => {
      setOpenSideTabs(openTabs);
      setRightInspectorTab(activeSideTab);
    },
    [],
  );

  const openBottomConsole = useCallback((tab: BottomConsoleTab) => {
    setBottomConsoleTab(tab);
  }, []);

  const toggleBottomConsole = useCallback((tab: BottomConsoleTab) => {
    setBottomConsoleTab((prev) => (prev === tab ? null : tab));
  }, []);

  const toggleLinkage = useCallback((key: ChartLinkageKey) => {
    const prev = linkageSettingsRef.current;
    const next: ChartLinkageSettings = {
      ...prev,
      [key]: !prev[key],
    };
    linkageSettingsRef.current = next;
    setLinkageSettings(next);
    chartSyncHubRef.current?.setSettings(next);

    if (key === "symbol" && next.symbol) {
      const targetInstrumentId = focusedPaneRef.current.instrumentId;
      setPaneSlots((prevSlots) => {
        const updated = prevSlots.map((slot) =>
          paneReplayByIdRef.current[slot.id]
            ? slot
            : {
                ...slot,
                instrumentId: targetInstrumentId,
              },
        );
        paneSlotsRef.current = updated;
        return updated;
      });
    } else if (key === "timeframe" && next.timeframe) {
      const targetTimeframe = focusedPaneRef.current.timeframe;
      setPaneSlots((prevSlots) => {
        const updated = prevSlots.map((slot) =>
          paneReplayByIdRef.current[slot.id]
            ? slot
            : {
                ...slot,
                timeframe: targetTimeframe,
              },
        );
        paneSlotsRef.current = updated;
        return updated;
      });
    }
  }, []);

  const handlePaneSelectionChanged = useCallback(
    (paneId: string, overlayIds: readonly string[]) => {
      if (overlayIds.length > 0) {
        setSelectedOverlayIds(overlayIds);
        return;
      }
      if (paneId === focusedPaneRef.current.id) {
        setSelectedOverlayIds([]);
      }
    },
    [],
  );

  const selectOverlay = useCallback((overlayId: string | null) => {
    const nextIds = overlayId ? [overlayId] : [];
    setSelectedOverlayIds(nextIds);
    const focused = focusedPaneRef.current;
    for (const pane of visiblePanesRef.current) {
      if (pane.id === focused.id || pane.instrumentId === focused.instrumentId) {
        paneDrawingHandlesRef.current.get(pane.id)?.bridge.syncSelection(nextIds);
      }
    }
  }, []);

  useEffect(() => {
    setSelectedOverlayIds((prev) => {
      if (prev.length === 0) return prev;
      const loadedPanes = visiblePanes.filter((pane) => {
        const data = paneDataById[pane.id];
        return data && !data.loading && data.loadedMarket !== null;
      });
      if (loadedPanes.length === 0) return prev;
      const activeIds = new Set<string>();
      for (const pane of loadedPanes) {
        const data = paneDataById[pane.id];
        if (!data) continue;
        for (const ov of data.overlays) {
          if (ov.active) activeIds.add(ov.overlayId);
        }
      }
      const next = prev.filter((id) => activeIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [paneDataById, visiblePanes]);

  const focusedEffectiveTimeframe = focusedReplay
    ? focusedReplay.snapshot.timeframe
    : timeframe;
  const focusedEffectiveBars = focusedReplay ? focusedReplay.bars : bars;
  const focusedEffectiveSeriesByPlugin = focusedReplay
    ? focusedReplay.seriesByPlugin
    : seriesByPlugin;
  const focusedEffectiveSeriesMetaByPlugin = focusedReplay
    ? focusedReplay.seriesMetaByPlugin
    : seriesMetaByPlugin;
  const focusedEffectiveOverlays = focusedReplay
    ? focusedReplay.triggerOverlay
      ? [...focusedReplay.overlays, focusedReplay.triggerOverlay]
      : focusedReplay.overlays
    : overlays;
  const focusedEffectiveFilteredOverlays = focusedReplay
    ? buildReplayFilteredOverlays(focusedReplay, activeSources, activeKindGroups)
    : filteredOverlays;
  const focusedEffectiveLatestDerivatives = focusedReplay
    ? focusedReplay.latestDerivatives
    : latestDerivatives;
  const focusedEffectiveDerivatives = focusedReplay ? focusedReplay.derivatives : derivatives;
  const focusedEffectiveOrderBookSummaries = focusedReplay
    ? focusedReplay.orderBookSummaries
    : orderBookSummaries;
  const focusedEffectiveLiquidations = focusedReplay ? focusedReplay.liquidations : liquidations;
  const focusedEffectiveLoadedMarket = focusedReplay
    ? {
        instrumentId: focusedReplay.snapshot.instrumentId,
        timeframe: focusedReplay.snapshot.timeframe,
      }
    : loadedMarket;

  const contextValue: WorkbenchContextValue = {
    instrumentId: focusedEffectiveInstrumentId,
    activeInstrument,
    activeVenue,
    timeframe: focusedEffectiveTimeframe,
    venues,
    venueCapabilities,
    instruments,
    theme,
    locale,
    messages,
    wsStatus,
    systemMode,
    keepDaemonOnClose,
    loading: focusedReplay ? false : loading,
    loadingMoreHistory: focusedReplay ? false : loadingMoreHistory,
    hasMoreHistory: focusedReplay ? false : hasMoreHistory,
    loadedMarket: focusedEffectiveLoadedMarket,
    errorBanner,
    bars: focusedEffectiveBars,
    seriesByPlugin: focusedEffectiveSeriesByPlugin,
    seriesMetaByPlugin: focusedEffectiveSeriesMetaByPlugin,
    latestDerivatives: focusedEffectiveLatestDerivatives,
    derivatives: focusedEffectiveDerivatives,
    orderBookSummaries: focusedEffectiveOrderBookSummaries,
    liquidations: focusedEffectiveLiquidations,
    latestOrderBook: focusedReplay ? null : latestOrderBook,
    recentLiquidations: focusedReplay ? [] : recentLiquidations,
    microstructureCoverage: focusedReplay ? null : microstructureCoverage,
    pinnedCollectors,
    feedStatuses,
    downloadJobs,
    localDatasets,
    viewingCacheStats,
    overlays: focusedEffectiveOverlays,
    filteredOverlays: focusedEffectiveFilteredOverlays,
    activeSources,
    activeKindGroups,
    plugins,
    drafts,
    alerts,
    triggers,
    snapshots,
    freezingSnapshot,
    audits,
    inspectedSnapshot,
    focusedReplay,
    paneReplayByPaneId,
    rightInspectorTab,
    openSideTabs,
    bottomConsoleTab,
    focusedPluginId,
    chartSyncHub: chartSyncHubRef.current,
    linkageSettings,
    selectedOverlayIds: focusedReplay ? [] : selectedOverlayIds,
    toggleLinkage,
    selectOverlay,
    setInstrumentId,
    setTimeframe,
    discoverVenueInstruments,
    selectInstrumentFromVenue,
    setLocale,
    toggleLocale,
    toggleTheme,
    toggleKeepDaemonOnClose,
    toggleSourceFilter,
    toggleKindGroupFilter,
    togglePlugin,
    addHumanKeyLevel,
    editOverlayAsHuman,
    reviewDraft,
    createAlertRule,
    disableAlertRule,
    freezeCurrentSnapshot,
    inspectSnapshot,
    exitSnapshotReplay,
    clearInspectedSnapshot,
    triggerLatchingStop,
    releaseLatchingStop,
    openDownloadsModal,
    enqueueDownloadJob,
    controlDownloadJob,
    refreshLocalDatasets,
    syncLocalDatasets,
    refreshViewingCacheStats,
    clearViewingCache,
    deleteArchivedDataset,
    togglePinnedCollector,
    refreshAll,
    loadMoreHistory,
    openRightInspector,
    toggleRightInspector,
    openBottomConsole,
    toggleBottomConsole,
    submitResearchJob,
    listResearchJobs,
    getResearchJob,
    cancelResearchJob,
    navigateToTimestamp,
  };

  const focusPane = useCallback(
    (nextPaneId: string) => {
      const prevFocused = focusedPaneRef.current;
      if (prevFocused.id === nextPaneId) return;
      const nextPane = visiblePanesRef.current.find((p) => p.id === nextPaneId);
      if (!nextPane) return;
      focusedPaneRef.current = nextPane;
      setFocusedPaneId(nextPaneId);
      if (nextPane.instrumentId !== prevFocused.instrumentId) {
        void syncFocusedInstrumentMeta(nextPane.instrumentId);
      }
    },
    [syncFocusedInstrumentMeta],
  );

  const resetWorkspaceLayout = useCallback(() => {
    const prevFocused = focusedPaneRef.current;
    clearPersistedWorkspaceLayout();
    latestDockviewLayoutRef.current = null;
    for (const [id, timer] of Object.entries(paneHistoryTimerRef.current)) {
      if (id !== DEFAULT_PANE_SLOT.id && timer !== undefined) {
        clearTimeout(timer);
        delete paneHistoryTimerRef.current[id];
      }
    }
    for (const id of Object.keys(paneLoadedMarketRef.current)) {
      if (id !== DEFAULT_PANE_SLOT.id) {
        delete paneLoadedMarketRef.current[id];
        delete paneBarsRef.current[id];
        delete paneReqSeqRef.current[id];
        delete paneLoadingRef.current[id];
        delete paneLoadingMoreRef.current[id];
      }
    }
    const existingZero = paneSlotsRef.current.find((p) => p.id === DEFAULT_PANE_SLOT.id);
    const defaultSlot: ChartPaneSlot = existingZero ?? DEFAULT_PANE_SLOT;
    const resetSlots = [DEFAULT_PANE_SLOT];
    paneSlotsRef.current = resetSlots;
    visiblePanesRef.current = resetSlots;
    focusedPaneRef.current = DEFAULT_PANE_SLOT;
    nextPaneSeqRef.current = 1;
    setPaneSlots(resetSlots);
    setFocusedPaneId(DEFAULT_PANE_SLOT.id);
    setLinkMenuOpen(false);
    linkageSettingsRef.current = DEFAULT_LINKAGE_SETTINGS;
    setLinkageSettings(DEFAULT_LINKAGE_SETTINGS);
    chartSyncHubRef.current?.setSettings(DEFAULT_LINKAGE_SETTINGS);
    setPaneDataById((prev) => ({
      [DEFAULT_PANE_SLOT.id]:
        defaultSlot.instrumentId === DEFAULT_PANE_SLOT.instrumentId &&
        defaultSlot.timeframe === DEFAULT_PANE_SLOT.timeframe
          ? (prev[DEFAULT_PANE_SLOT.id] ?? EMPTY_PANE_RUNTIME_STATE)
          : EMPTY_PANE_RUNTIME_STATE,
    }));
    if (
      defaultSlot.instrumentId !== DEFAULT_PANE_SLOT.instrumentId ||
      defaultSlot.timeframe !== DEFAULT_PANE_SLOT.timeframe
    ) {
      delete paneLoadedMarketRef.current[DEFAULT_PANE_SLOT.id];
    }
    paneReplayByIdRef.current = {};
    setPaneReplayByPaneId({});
    setLayoutResetVersion((v) => v + 1);
    if (prevFocused.instrumentId !== DEFAULT_PANE_SLOT.instrumentId) {
      void syncFocusedInstrumentMeta(DEFAULT_PANE_SLOT.instrumentId);
    }
    syncFocusedStreams();
  }, [syncFocusedInstrumentMeta, syncFocusedStreams]);

  const handleWorkspaceFallback = useCallback(() => {
    latestDockviewLayoutRef.current = null;
    const resetSlots = [DEFAULT_PANE_SLOT];
    paneSlotsRef.current = resetSlots;
    visiblePanesRef.current = resetSlots;
    focusedPaneRef.current = DEFAULT_PANE_SLOT;
    nextPaneSeqRef.current = 1;
    setPaneSlots(resetSlots);
    setFocusedPaneId(DEFAULT_PANE_SLOT.id);
    setLinkMenuOpen(false);
    linkageSettingsRef.current = DEFAULT_LINKAGE_SETTINGS;
    setLinkageSettings(DEFAULT_LINKAGE_SETTINGS);
    chartSyncHubRef.current?.setSettings(DEFAULT_LINKAGE_SETTINGS);
  }, []);

  const closePane = useCallback(
    (paneId: string) => {
      const curSlots = paneSlotsRef.current;
      if (curSlots.length <= 1) return;
      const closingIdx = curSlots.findIndex((p) => p.id === paneId);
      if (closingIdx < 0) return;

      const nextSlots = curSlots.filter((p) => p.id !== paneId);
      const prevFocused = focusedPaneRef.current;
      if (prevFocused.id === paneId) {
        const nextFocused = nextSlots[Math.min(closingIdx, nextSlots.length - 1)]!;
        focusedPaneRef.current = nextFocused;
        setFocusedPaneId(nextFocused.id);
        if (nextFocused.instrumentId !== prevFocused.instrumentId) {
          void syncFocusedInstrumentMeta(nextFocused.instrumentId);
        }
      }

      const timer = paneHistoryTimerRef.current[paneId];
      if (timer !== undefined) {
        clearTimeout(timer);
        delete paneHistoryTimerRef.current[paneId];
      }
      delete paneLoadedMarketRef.current[paneId];
      delete paneBarsRef.current[paneId];
      delete paneReqSeqRef.current[paneId];
      delete paneLoadingRef.current[paneId];
      delete paneLoadingMoreRef.current[paneId];

      const nextReplay = { ...paneReplayByIdRef.current };
      if (nextReplay[paneId]) {
        delete nextReplay[paneId];
        paneReplayByIdRef.current = nextReplay;
        setPaneReplayByPaneId(nextReplay);
      }

      paneSlotsRef.current = nextSlots;
      visiblePanesRef.current = nextSlots;
      setPaneSlots(nextSlots);
      setPaneDataById((prev) => {
        const next = { ...prev };
        delete next[paneId];
        return next;
      });
      syncFocusedStreams();
    },
    [syncFocusedInstrumentMeta, syncFocusedStreams],
  );

  const paneBindings: readonly ChartPaneBinding[] = visiblePanes.map((pane) => {
    const data = paneDataById[pane.id] ?? EMPTY_PANE_RUNTIME_STATE;
    const replay = paneReplayByPaneId[pane.id] ?? null;
    const isFocused = pane.id === focusedPane.id;
    const effectiveFilteredOverlays = replay
      ? buildReplayFilteredOverlays(replay, activeSources, activeKindGroups)
      : filterOverlays(data.overlays, activeSources, activeKindGroups);
    return {
      paneId: pane.id,
      instrumentId: replay ? replay.snapshot.instrumentId : pane.instrumentId,
      timeframe: replay ? replay.snapshot.timeframe : pane.timeframe,
      isFocused,
      isMultiPane,
      loading: replay ? false : data.loading,
      loadingMoreHistory: replay ? false : data.loadingMoreHistory,
      hasMoreHistory: replay ? false : data.hasMoreHistory,
      loadedMarket: replay
        ? { instrumentId: replay.snapshot.instrumentId, timeframe: replay.snapshot.timeframe }
        : data.loadedMarket,
      bars: replay ? replay.bars : data.bars,
      seriesByPlugin: replay ? replay.seriesByPlugin : data.seriesByPlugin,
      seriesMetaByPlugin: replay ? replay.seriesMetaByPlugin : data.seriesMetaByPlugin,
      filteredOverlays: effectiveFilteredOverlays,
      selectedOverlayIds: replay ? [] : selectedOverlayIds,
      latestDerivatives: replay ? replay.latestDerivatives : data.latestDerivatives,
      derivatives: replay ? replay.derivatives : data.derivatives,
      orderBookSummaries: replay ? replay.orderBookSummaries : data.orderBookSummaries,
      liquidations: replay ? replay.liquidations : data.liquidations,
      replay,
      freezingSnapshot,
      onFreezeSnapshot: gatewayClient.freezeSnapshot
        ? () => freezeCurrentSnapshot(pane.id)
        : undefined,
      onExitReplay: () => exitSnapshotReplay(pane.id),
      onFocus: () => focusPane(pane.id),
      onSetTimeframe: (tf) => setPaneTimeframe(pane.id, tf),
      priceScaleMode: pane.priceScaleMode ?? "linear",
      onSetPriceScaleMode: (mode) => setPanePriceScaleMode(pane.id, mode),
      showVolume: pane.showVolume ?? true,
      onSetShowVolume: (visible) => setPaneShowVolume(pane.id, visible),
      marketDataSubpanes: pane.marketDataSubpanes ?? [],
      onToggleMarketDataSubpane: (key) => togglePaneMarketDataSubpane(pane.id, key),
      onClearMarketDataSubpanes: () => clearPaneMarketDataSubpanes(pane.id),
      onOpenSymbolPicker: () => {
        if (paneReplayByIdRef.current[pane.id]) return;
        focusPane(pane.id);
        pickerIntentRef.current = { kind: "replace", paneId: pane.id };
        setPickerOpen(true);
      },
      onLoadMoreHistory: (beforeTs) => loadMoreHistoryForPane(pane.id, beforeTs),
      onRefreshPane: () =>
        refreshPaneMarket(pane.id, pane.instrumentId, pane.timeframe, false, isFocused),
      onCreateCanvasOverlay: replay ? undefined : (input) => createCanvasOverlay(pane.id, input),
      onEditOverlayGeometry: replay
        ? undefined
        : (overlayId, geometry, title) =>
            editCanvasOverlayGeometry(pane.id, overlayId, geometry, title),
      onDeactivateCanvasOverlay: replay
        ? undefined
        : (overlayId) => deactivateCanvasOverlay(pane.id, overlayId),
      onRestoreCanvasOverlay: replay ? undefined : (overlay) => restoreCanvasOverlay(pane.id, overlay),
      onProtectedDeleteBlocked: handleProtectedDeleteBlocked,
      onRegisterDrawingBridge: (bridge, focusChart) =>
        registerPaneDrawingBridge(pane.id, bridge, focusChart),
      onSelectionChanged: (overlayIds) => {
        if (!paneReplayByIdRef.current[pane.id]) {
          handlePaneSelectionChanged(pane.id, overlayIds);
        }
      },
    };
  });

  const activeLinkCount = LINKAGE_KEYS.filter((key) => linkageSettings[key]).length;
  const pendingDraftCount = drafts.filter((d) => d.status === "PENDING_REVIEW").length;
  const activeAlertCount = alerts.filter((a) => a.enabled).length;
  const activeDownloadCount = downloadJobs.filter(
    (j) => j.state === "RUNNING" || j.state === "QUEUED",
  ).length;
  const enabledPluginCount = plugins.filter((p) => p.config?.enabled ?? true).length;
  const liveHeaderPrice = formatDisplayPrice(
    focusedEffectiveLatestDerivatives.mark_price?.value ??
      focusedEffectiveBars[focusedEffectiveBars.length - 1]?.close,
    activeInstrument?.priceScale,
  );

  return (
    <WorkbenchContext.Provider value={contextValue}>
      <div
        className={`workbench-shell theme-${theme}`}
        data-workbench-theme={theme}
        data-workbench-locale={locale}
      >
        <header className="workbench-header">
          <div className="header-brand">
            <span className="brand-mark">TALARIA</span>
          </div>

          <div className="header-controls">
            {!useVelaWorkspace && (
              <>
                <button
                  type="button"
                  className="instrument-picker-trigger"
                  data-testid="instrument-picker-trigger"
                  data-tooltip={focusedReplay ? messages.snapshotReplayReadonlyTooltip : instrumentId}
                  data-tooltip-placement="bottom"
                  aria-label={messages.venuePickerAria}
                  disabled={Boolean(focusedReplay)}
                  onClick={() => {
                    if (focusedReplay) return;
                    pickerIntentRef.current = { kind: "replace", paneId: null };
                    setPickerOpen(true);
                  }}
                >
                  <Search size={12} className="picker-trigger-search" aria-hidden="true" />
                  <span className="picker-trigger-venue">{activeVenueShortLabel}</span>
                  <span className="picker-trigger-divider" aria-hidden="true">|</span>
                  <span className="picker-trigger-instrument">{activePairLabel}</span>
                  <span className={`trigger-contract-tag contract-${activeContractType}`}>
                    {messages.contractTypes[activeContractType]}
                  </span>
                  {liveHeaderPrice !== "—" && (
                    <span className="picker-trigger-price">{liveHeaderPrice}</span>
                  )}
                  <span className="picker-trigger-caret" aria-hidden="true">▾</span>
                </button>

                {!isMobile && (
                  <>
                    <button
                      type="button"
                      className="btn-secondary btn-xs header-new-chart-btn"
                      data-testid="add-chart-btn"
                      data-tooltip={messages.newChartTitle}
                      data-tooltip-placement="bottom"
                      onClick={() => {
                        pickerIntentRef.current = { kind: "new-chart" };
                        setPickerOpen(true);
                      }}
                    >
                      <Plus size={12} aria-hidden="true" />
                      <span>{messages.newChartBtn}</span>
                    </button>

                    <button
                      type="button"
                      className="btn-secondary btn-xs header-reset-layout-btn"
                      data-testid="reset-layout-btn"
                      data-tooltip={messages.resetLayoutTitle}
                      data-tooltip-placement="bottom"
                      onClick={resetWorkspaceLayout}
                    >
                      <RotateCcw size={12} aria-hidden="true" />
                      <span>{messages.resetLayoutBtn}</span>
                    </button>

                    <div className="header-link-menu-wrap" ref={linkMenuRef}>
                      <button
                        type="button"
                        className={`header-link-menu-btn ${activeLinkCount > 0 ? "is-active" : ""} ${linkMenuOpen ? "is-open" : ""}`}
                        data-testid="chart-link-menu-btn"
                        aria-haspopup="menu"
                        aria-expanded={linkMenuOpen}
                        data-tooltip={messages.linkMenuTitle}
                        data-tooltip-placement="bottom"
                        onClick={() => setLinkMenuOpen((v) => !v)}
                      >
                        <Link2 size={12} aria-hidden="true" />
                        <span>{messages.linkMenuLabel}</span>
                        {activeLinkCount > 0 && (
                          <span className="header-link-count">{activeLinkCount}</span>
                        )}
                        <span className="header-link-caret" aria-hidden="true">
                          ▾
                        </span>
                      </button>
                      {linkMenuOpen && (
                        <div
                          className="link-menu-popover"
                          data-testid="chart-link-menu-popover"
                          role="dialog"
                          aria-label={messages.linkMenuAria}
                        >
                          {LINKAGE_KEYS.map((key) => (
                            <label
                              key={key}
                              className="link-menu-item"
                              data-tooltip={messages.linkageItems[key].title}
                              data-tooltip-placement="left"
                            >
                              <input
                                type="checkbox"
                                data-testid={`link-toggle-${key}`}
                                checked={linkageSettings[key]}
                                onChange={() => toggleLinkage(key)}
                              />
                              <span>{messages.linkageItems[key].label}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </>
            )}
          </div>

          <div className="header-status">
            <button
              type="button"
              className={`btn-secondary btn-xs header-vela-toggle-btn ${useVelaWorkspace ? "is-active" : ""}`}
              data-testid="vela-workspace-toggle"
              aria-pressed={useVelaWorkspace}
              onClick={toggleVelaWorkspace}
            >
              <Layers size={12} aria-hidden="true" />
              <span>
                {useVelaWorkspace
                  ? locale === "zh-CN"
                    ? "切回 Dockview"
                    : "Legacy Dockview"
                  : locale === "zh-CN"
                    ? "Vela 工作台"
                    : "Vela Workspace"}
              </span>
            </button>
            {!useVelaWorkspace && (
              <button
                type="button"
                className="btn-secondary btn-xs header-downloads-btn"
                data-testid="open-downloads-btn"
                onClick={() => openDownloadsModal(activeInstrument ?? undefined)}
              >
                <Database size={12} aria-hidden="true" />
                <span>{messages.openDownloadsBtn}</span>
                {activeDownloadCount > 0 && (
                  <span className="header-count-badge">{activeDownloadCount}</span>
                )}
              </button>
            )}

            <button
              type="button"
              className="btn-icon header-theme-btn"
              aria-label={theme === "dark" ? messages.lightMode : messages.darkMode}
              data-tooltip={theme === "dark" ? messages.lightMode : messages.darkMode}
              data-tooltip-placement="bottom"
              onClick={toggleTheme}
            >
              {theme === "dark" ? (
                <Sun size={14} aria-hidden="true" />
              ) : (
                <Moon size={14} aria-hidden="true" />
              )}
            </button>

            <div className="header-settings-wrap" ref={settingsRef}>
              <button
                type="button"
                className={`btn-icon header-settings-btn ${settingsMenuOpen ? "is-active" : ""}`}
                data-testid="header-settings-btn"
                aria-label={messages.settingsBtnAria}
                aria-expanded={settingsMenuOpen}
                data-tooltip={messages.settingsBtnAria}
                data-tooltip-placement="bottom"
                onClick={() => setSettingsMenuOpen((v) => !v)}
              >
                <Settings size={14} aria-hidden="true" />
              </button>
              {settingsMenuOpen && (
                <div
                  className="settings-popover"
                  data-testid="header-settings-popover"
                  role="dialog"
                  aria-label={messages.settingsBtnAria}
                >
                  <label className="keep-daemon-toggle">
                    <input
                      type="checkbox"
                      checked={keepDaemonOnClose}
                      onChange={() => void toggleKeepDaemonOnClose()}
                    />
                    <span>{messages.keepDaemon}</span>
                  </label>
                </div>
              )}
            </div>

            {!useVelaWorkspace && systemMode !== "LATCHED_STOP" && (
              <button
                type="button"
                className="btn-danger-outline btn-xs header-stop-btn"
                onClick={() => void triggerLatchingStop(messages.manualStopReason)}
              >
                <OctagonAlert size={12} aria-hidden="true" />
                <span>{messages.triggerLatchingStop}</span>
              </button>
            )}

            <button
              type="button"
              className="btn-secondary btn-xs header-locale-btn"
              data-testid="locale-toggle"
              aria-label={messages.localeButtonAria}
              data-tooltip={messages.localeButtonAria}
              data-tooltip-placement="bottom"
              onClick={toggleLocale}
            >
              <Languages size={12} aria-hidden="true" />
              <span>{messages.localeButtonText}</span>
            </button>
          </div>
        </header>

        {systemMode === "LATCHED_STOP" && (
          <div className="latching-stop-banner" role="alert" data-testid="latching-stop-banner">
            <div className="latching-stop-copy">
              <strong>{messages.latchedStopTitle}</strong>
              {messages.latchedStopBody}
            </div>
            <button
              type="button"
              className="btn-unlock-stop"
              onClick={() => void releaseLatchingStop()}
            >
              {messages.unlockSystem}
            </button>
          </div>
        )}

        {errorBanner && (
          <div className="error-banner" role="status">
            <span>
              {messages.gatewayErrorPrefix}
              {errorBanner}
            </span>
            <button type="button" className="btn-secondary btn-xs" onClick={() => void refreshAll()}>
              {messages.retry}
            </button>
          </div>
        )}

        {drawingNotice && (
          <div className="drawing-notice-toast" role="alert" data-testid="drawing-notice-toast">
            <span>{drawingNotice}</span>
            <button
              type="button"
              className="drawing-notice-close"
              aria-label={messages.cancelBtn}
              data-tooltip={messages.cancelBtn}
              data-tooltip-placement="top"
              onClick={() => setDrawingNotice(null)}
            >
              ×
            </button>
          </div>
        )}

        <main className="workbench-main">
          {useVelaWorkspace ? (
            <VelaWorkbenchHost
              gatewayClient={gatewayClient}
              venues={venues}
              venueCapabilities={venueCapabilities}
              instruments={instruments}
              theme={theme}
              locale={locale}
              initialSymbol={instrumentId}
              initialTimeframe={timeframe}
              snapshotReplay={focusedReplay}
              onExitSnapshotReplay={() => exitSnapshotReplay(focusedPane.id)}
              onAlertCreated={() => {
                void refreshVelaAlertsAndAudits();
              }}
              onPluginConfigSynced={() => {
                void refreshVelaPluginsAndAudits();
              }}
              onProtectedDeleteBlocked={handleProtectedDeleteBlocked}
              onOpenDownloads={() => openDownloadsModal(activeInstrument ?? undefined)}
            />
          ) : isMobile ? (
            <div className="mobile-workbench">
              <div className="mobile-tabs" role="tablist" aria-label={messages.mobileTabsAria}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === "chart"}
                  className={`mobile-tab-btn ${mobileTab === "chart" ? "is-active" : ""}`}
                  onClick={() => setMobileTab("chart")}
                >
                  {messages.mobileChart}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === "plugins-overlays"}
                  className={`mobile-tab-btn ${mobileTab === "plugins-overlays" ? "is-active" : ""}`}
                  onClick={() => setMobileTab("plugins-overlays")}
                >
                  {messages.mobilePlugins}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === "draft-inbox"}
                  className={`mobile-tab-btn ${mobileTab === "draft-inbox" ? "is-active" : ""}`}
                  onClick={() => setMobileTab("draft-inbox")}
                >
                  {messages.mobileDrafts(drafts.length)}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === "research"}
                  data-testid="mobile-tab-research"
                  className={`mobile-tab-btn ${mobileTab === "research" ? "is-active" : ""}`}
                  onClick={() => setMobileTab("research")}
                >
                  {messages.inspectorResearchTab}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === "alerts-audit"}
                  className={`mobile-tab-btn ${mobileTab === "alerts-audit" ? "is-active" : ""}`}
                  onClick={() => setMobileTab("alerts-audit")}
                >
                  {messages.mobileAlerts}
                </button>
              </div>
              <div className="mobile-panel-host">
                {mobileTab === "chart" && <ChartPane />}
                {mobileTab === "plugins-overlays" && <PluginsOverlaysPanel />}
                {mobileTab === "draft-inbox" && <ProposalDraftInboxPanel />}
                {mobileTab === "research" && <ResearchPanel />}
                {mobileTab === "alerts-audit" && <AlertsAuditPanel />}
              </div>
            </div>
          ) : (
            <div className="workbench-desktop-layout">
              <div className="workbench-center-col">
                <div className="workbench-upper-row">
                  <DrawingToolbar
                    state={focusedToolbarState}
                    disabled={Boolean(focusedReplay)}
                    onSelectTool={(tool) => {
                      if (paneReplayByIdRef.current[focusedPane.id]) return;
                      paneDrawingHandlesRef.current.get(focusedPane.id)?.bridge.setTool(tool);
                    }}
                    onToggleMeasure={() => {
                      if (paneReplayByIdRef.current[focusedPane.id]) return;
                      paneDrawingHandlesRef.current.get(focusedPane.id)?.bridge.toggleMeasure();
                    }}
                    onToggleEraser={() => {
                      if (paneReplayByIdRef.current[focusedPane.id]) return;
                      paneDrawingHandlesRef.current.get(focusedPane.id)?.bridge.toggleEraser();
                    }}
                    onCycleSnapMode={() => {
                      if (paneReplayByIdRef.current[focusedPane.id]) return;
                      paneDrawingHandlesRef.current.get(focusedPane.id)?.bridge.cycleSnapMode();
                    }}
                    onToggleStayMode={() => {
                      if (paneReplayByIdRef.current[focusedPane.id]) return;
                      paneDrawingHandlesRef.current.get(focusedPane.id)?.bridge.toggleStayMode();
                    }}
                    onUndo={() => {
                      if (paneReplayByIdRef.current[focusedPane.id]) return;
                      paneDrawingHandlesRef.current.get(focusedPane.id)?.bridge.undo();
                    }}
                    onRedo={() => {
                      if (paneReplayByIdRef.current[focusedPane.id]) return;
                      paneDrawingHandlesRef.current.get(focusedPane.id)?.bridge.redo();
                    }}
                    onDeleteSelected={() =>
                      paneReplayByIdRef.current[focusedPane.id]
                        ? false
                        : (paneDrawingHandlesRef.current
                            .get(focusedPane.id)
                            ?.bridge.tryDeleteSelected() ?? false)
                    }
                    onCancelActive={() =>
                      paneReplayByIdRef.current[focusedPane.id]
                        ? false
                        : (paneDrawingHandlesRef.current
                            .get(focusedPane.id)
                            ?.bridge.cancelToolAndMode() ?? false)
                    }
                    onReturnFocusToChart={() =>
                      paneDrawingHandlesRef.current.get(focusedPane.id)?.focusChart()
                    }
                  />
                  <div className="workbench-chart-stage">
                    <ChartWorkspace
                      ref={workspaceRef}
                      paneBindings={paneBindings}
                      focusedPaneId={focusedPane.id}
                      theme={theme}
                      linkageSettings={linkageSettings}
                      initialDockviewLayout={latestDockviewLayoutRef.current}
                      layoutResetVersion={layoutResetVersion}
                      onFocusPane={focusPane}
                      onClosePane={closePane}
                      onSidePanelsChange={handleSidePanelsChange}
                      onLayoutSnapshot={(json) => {
                        latestDockviewLayoutRef.current = json;
                      }}
                      onFallbackToDefault={handleWorkspaceFallback}
                    />
                  </div>
                </div>

                <div className="bottom-console-shell">
                  <div className="bottom-console-bar" data-testid="bottom-console-bar">
                    <div className="bottom-console-tabs">
                      <button
                        type="button"
                        className={`bottom-tab-btn ${bottomConsoleTab === "alerts" ? "is-active" : ""}`}
                        data-testid="bottom-tab-alerts"
                        onClick={() => toggleBottomConsole("alerts")}
                      >
                        <Bell size={12} aria-hidden="true" />
                        <span>{messages.bottomAlertsTab(activeAlertCount)}</span>
                      </button>
                      <button
                        type="button"
                        className={`bottom-tab-btn ${bottomConsoleTab === "triggers" ? "is-active" : ""}`}
                        data-testid="bottom-tab-triggers"
                        onClick={() => toggleBottomConsole("triggers")}
                      >
                        <ScrollText size={12} aria-hidden="true" />
                        <span>{messages.bottomTriggersTab(triggers.length)}</span>
                      </button>
                      <button
                        type="button"
                        className={`bottom-tab-btn ${bottomConsoleTab === "snapshots" ? "is-active" : ""}`}
                        data-testid="bottom-tab-snapshots"
                        onClick={() => toggleBottomConsole("snapshots")}
                      >
                        <Camera size={12} aria-hidden="true" />
                        <span>{messages.bottomSnapshotsTab(snapshots.length)}</span>
                      </button>
                      <button
                        type="button"
                        className={`bottom-tab-btn ${bottomConsoleTab === "audit" ? "is-active" : ""}`}
                        data-testid="bottom-tab-audit"
                        onClick={() => toggleBottomConsole("audit")}
                      >
                        <ShieldCheck size={12} aria-hidden="true" />
                        <span>{messages.bottomAuditTab(audits.length)}</span>
                      </button>
                    </div>
                    <button
                      type="button"
                      className="btn-icon-xs bottom-toggle-btn"
                      data-testid="toggle-bottom-console"
                      aria-label={messages.toggleBottomConsoleAria}
                      aria-expanded={bottomConsoleTab !== null}
                      data-tooltip={messages.toggleBottomConsoleAria}
                      data-tooltip-placement="top"
                      onClick={() =>
                        setBottomConsoleTab((prev) => (prev === null ? "alerts" : null))
                      }
                    >
                      {bottomConsoleTab !== null ? (
                        <ChevronDown size={14} aria-hidden="true" />
                      ) : (
                        <ChevronUp size={14} aria-hidden="true" />
                      )}
                    </button>
                  </div>

                  {bottomConsoleTab !== null && (
                    <section
                      className="bottom-console-drawer"
                      data-testid="bottom-console-drawer"
                    >
                      <AlertsAuditPanel section={bottomConsoleTab} />
                    </section>
                  )}
                </div>
              </div>

              <aside className="workbench-right-rail" data-testid="workbench-right-rail">
                <button
                  type="button"
                  className={`right-rail-btn ${rightInspectorTab === "plugins" ? "is-active" : openSideTabs.includes("plugins") ? "is-open" : ""}`}
                  data-testid="right-rail-plugins"
                  aria-label={messages.pluginsTitle}
                  data-tooltip={messages.pluginsTitle}
                  data-tooltip-placement="left"
                  onClick={() => toggleRightInspector("plugins")}
                >
                  <SlidersHorizontal size={16} aria-hidden="true" />
                  <span className="rail-label">{messages.inspectorPluginsTab}</span>
                </button>
                <button
                  type="button"
                  className={`right-rail-btn ${rightInspectorTab === "overlays" ? "is-active" : openSideTabs.includes("overlays") ? "is-open" : ""}`}
                  data-testid="right-rail-overlays"
                  aria-label={messages.overlaysTitle}
                  data-tooltip={messages.overlaysTitle}
                  data-tooltip-placement="left"
                  onClick={() => toggleRightInspector("overlays")}
                >
                  <Layers size={16} aria-hidden="true" />
                  <span className="rail-label">{messages.inspectorOverlaysTab}</span>
                </button>
                <button
                  type="button"
                  className={`right-rail-btn ${rightInspectorTab === "drafts" ? "is-active" : openSideTabs.includes("drafts") ? "is-open" : ""}`}
                  data-testid="right-rail-drafts"
                  aria-label={messages.panelDraftInbox}
                  data-tooltip={messages.panelDraftInbox}
                  data-tooltip-placement="left"
                  onClick={() => toggleRightInspector("drafts")}
                >
                  <Bot size={16} aria-hidden="true" />
                  {pendingDraftCount > 0 && (
                    <span className="rail-badge">{pendingDraftCount}</span>
                  )}
                  <span className="rail-label">{messages.inspectorDraftsTab}</span>
                </button>
                <button
                  type="button"
                  className={`right-rail-btn ${rightInspectorTab === "orderbook" ? "is-active" : openSideTabs.includes("orderbook") ? "is-open" : ""}`}
                  data-testid="right-rail-orderbook"
                  aria-label={messages.orderBookDepthTitle}
                  data-tooltip={messages.orderBookDepthTitle}
                  data-tooltip-placement="left"
                  onClick={() => toggleRightInspector("orderbook")}
                >
                  <BookOpen size={16} aria-hidden="true" />
                  <span className="rail-label">{messages.inspectorOrderBookTab}</span>
                </button>
                <button
                  type="button"
                  className={`right-rail-btn ${rightInspectorTab === "research" ? "is-active" : openSideTabs.includes("research") ? "is-open" : ""}`}
                  data-testid="right-rail-research"
                  aria-label={messages.researchTitle}
                  data-tooltip={messages.researchTitle}
                  data-tooltip-placement="left"
                  onClick={() => toggleRightInspector("research")}
                >
                  <FlaskConical size={16} aria-hidden="true" />
                  <span className="rail-label">{messages.inspectorResearchTab}</span>
                </button>
              </aside>
            </div>
          )}
        </main>

        <footer className="workbench-statusbar" data-testid="workbench-statusbar">
          <div className="statusbar-left">
            <span className={`ws-pill ws-${wsStatus}`}>
              {wsStatus === "connected"
                ? messages.wsLive
                : wsStatus === "connecting"
                  ? messages.wsConnecting
                  : messages.wsHttp}
            </span>
            <span
              className={`mode-badge ${systemMode === "LATCHED_STOP" ? "mode-latched" : "mode-normal"}`}
              data-testid="system-mode-badge"
            >
              {messages.systemMode[systemMode]}
            </span>
          </div>
          <div className="statusbar-right">
            <span className="statusbar-meta mono-small">{focusedEffectiveInstrumentId}</span>
            {activeInstrument && (
              <span className="statusbar-meta mono-small">
                tick {activeInstrument.priceTick}
              </span>
            )}
            <span className="statusbar-meta">
              {enabledPluginCount}/{plugins.length} {messages.railPlugins} ·{" "}
              {focusedEffectiveFilteredOverlays.length} {messages.railOverlays}
            </span>
          </div>
        </footer>

        <InstrumentPickerModal
          open={pickerOpen}
          onClose={() => {
            pickerIntentRef.current = { kind: "replace", paneId: null };
            setPickerOpen(false);
          }}
          onOpenDownloadForInstrument={(inst) => openDownloadsModal(inst)}
        />
        <DataDownloadsModal
          open={downloadsOpen}
          onClose={() => setDownloadsOpen(false)}
          preselectedInstrument={downloadPreselectInstrument}
        />
        <WorkbenchTooltipLayer />
      </div>
    </WorkbenchContext.Provider>
  );
}
