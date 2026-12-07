import "dockview-react/dist/styles/dockview.css";
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  DockviewReact,
  themeDark,
  themeLight,
  type DockviewApi,
  type DockviewGroupPanel,
  type DockviewReadyEvent,
  type IDockviewHeaderActionsProps,
  type IDockviewPanel,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
  type SerializedDockview,
} from "dockview-react";
import {
  BookOpen,
  Bot,
  FlaskConical,
  Layers,
  Maximize2,
  Minimize2,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { TIMEFRAMES, type Timeframe } from "@talaria/types";
import {
  DEFAULT_LINKAGE_SETTINGS,
  type ChartLinkageSettings,
} from "../../chart/chart-sync-hub.js";
import {
  useWorkbench,
  type ChartPaneBinding,
  type ChartPaneSlot,
  type ChartPriceScaleMode,
  type RightInspectorTab,
  type WorkbenchTheme,
} from "../context/WorkbenchContext.js";
import type { WorkbenchMessages } from "../lib/i18n.js";
import { sanitizeMarketDataSubpanes } from "../lib/market-data-subpanes.js";
import { ChartPane } from "./ChartPane.js";
import { PerpMicrostructurePanel } from "./PerpMicrostructurePanel.js";
import { PluginsOverlaysPanel } from "./PluginsOverlaysPanel.js";
import { ProposalDraftInboxPanel } from "./ProposalDraftInboxPanel.js";
import { ResearchPanel } from "./ResearchPanel.js";

export const WORKBENCH_LAYOUT_STORAGE_KEY = "talaria.workbench.layout.v1" as const;

export const SIDE_PANEL_IDS: Readonly<Record<RightInspectorTab, string>> = {
  plugins: "side-plugins",
  overlays: "side-overlays",
  drafts: "side-drafts",
  orderbook: "side-orderbook",
  research: "side-research",
};

const SIDE_TAB_BY_PANEL_ID: Readonly<Record<string, RightInspectorTab>> = {
  "side-plugins": "plugins",
  "side-overlays": "overlays",
  "side-drafts": "drafts",
  "side-orderbook": "orderbook",
  "side-research": "research",
};

export function isSidePanelId(panelId: string): boolean {
  return panelId in SIDE_TAB_BY_PANEL_ID;
}

export function sideTabFromPanelId(panelId: string): RightInspectorTab | null {
  return SIDE_TAB_BY_PANEL_ID[panelId] ?? null;
}

export interface PersistedChartWorkspaceState {
  readonly version: 1;
  readonly panes: readonly ChartPaneSlot[];
  readonly focusedPaneId: string;
  readonly dockview: SerializedDockview;
  readonly linkage?: ChartLinkageSettings;
}

export function sanitizeLinkageSettings(value: unknown): ChartLinkageSettings {
  if (!value || typeof value !== "object") {
    return { ...DEFAULT_LINKAGE_SETTINGS };
  }
  const candidate = value as Partial<Record<keyof ChartLinkageSettings, unknown>>;
  return {
    symbol:
      typeof candidate.symbol === "boolean" ? candidate.symbol : DEFAULT_LINKAGE_SETTINGS.symbol,
    timeframe:
      typeof candidate.timeframe === "boolean"
        ? candidate.timeframe
        : DEFAULT_LINKAGE_SETTINGS.timeframe,
    crosshair:
      typeof candidate.crosshair === "boolean"
        ? candidate.crosshair
        : DEFAULT_LINKAGE_SETTINGS.crosshair,
    viewport:
      typeof candidate.viewport === "boolean"
        ? candidate.viewport
        : DEFAULT_LINKAGE_SETTINGS.viewport,
    drawings:
      typeof candidate.drawings === "boolean"
        ? candidate.drawings
        : DEFAULT_LINKAGE_SETTINGS.drawings,
  };
}

const VALID_TIMEFRAME_SET = new Set<string>(TIMEFRAMES);

function isValidTimeframe(value: unknown): value is Timeframe {
  return typeof value === "string" && VALID_TIMEFRAME_SET.has(value);
}

function isValidPaneSlot(value: unknown): value is ChartPaneSlot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ChartPaneSlot>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.trim().length > 0 &&
    !isSidePanelId(candidate.id) &&
    typeof candidate.instrumentId === "string" &&
    candidate.instrumentId.trim().length > 0 &&
    isValidTimeframe(candidate.timeframe)
  );
}

function isValidSerializedDockview(value: unknown): value is SerializedDockview {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SerializedDockview>;
  return Boolean(
    candidate.grid &&
      typeof candidate.grid === "object" &&
      candidate.panels &&
      typeof candidate.panels === "object" &&
      Object.keys(candidate.panels).length > 0,
  );
}

export function loadPersistedWorkspaceLayout(
  storage?: Storage,
): PersistedChartWorkspaceState | null {
  const targetStorage =
    storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
  if (!targetStorage) return null;

  try {
    const raw = targetStorage.getItem(WORKBENCH_LAYOUT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedChartWorkspaceState> | null;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
      return null;
    }
    if (!Array.isArray(parsed.panes) || parsed.panes.length === 0) {
      return null;
    }
    const seenIds = new Set<string>();
    const validPanes: ChartPaneSlot[] = [];
    for (const pane of parsed.panes) {
      if (!isValidPaneSlot(pane) || seenIds.has(pane.id)) {
        return null;
      }
      seenIds.add(pane.id);
      const priceScaleMode: ChartPriceScaleMode | undefined =
        pane.priceScaleMode === "linear" || pane.priceScaleMode === "log"
          ? pane.priceScaleMode
          : undefined;
      const showVolume = typeof pane.showVolume === "boolean" ? pane.showVolume : undefined;
      const marketDataSubpanes = sanitizeMarketDataSubpanes(pane.marketDataSubpanes);
      validPanes.push({
        id: pane.id,
        instrumentId: pane.instrumentId,
        timeframe: pane.timeframe,
        ...(priceScaleMode !== undefined ? { priceScaleMode } : {}),
        ...(showVolume !== undefined ? { showVolume } : {}),
        ...(marketDataSubpanes.length > 0 ? { marketDataSubpanes } : {}),
      });
    }
    if (!isValidSerializedDockview(parsed.dockview)) {
      return null;
    }
    const dockviewPanels = parsed.dockview.panels as Record<string, unknown>;
    for (const pane of validPanes) {
      if (!(pane.id in dockviewPanels)) {
        return null;
      }
    }
    const focusedPaneId =
      typeof parsed.focusedPaneId === "string" && seenIds.has(parsed.focusedPaneId)
        ? parsed.focusedPaneId
        : validPanes[0]!.id;
    return {
      version: 1,
      panes: validPanes,
      focusedPaneId,
      dockview: parsed.dockview,
      linkage: sanitizeLinkageSettings(parsed.linkage),
    };
  } catch {
    return null;
  }
}

export function savePersistedWorkspaceLayout(
  state: PersistedChartWorkspaceState,
  storage?: Storage,
): void {
  const targetStorage =
    storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
  if (!targetStorage) return;

  try {
    targetStorage.setItem(WORKBENCH_LAYOUT_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

export function clearPersistedWorkspaceLayout(storage?: Storage): void {
  const targetStorage =
    storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
  if (!targetStorage) return;

  try {
    targetStorage.removeItem(WORKBENCH_LAYOUT_STORAGE_KEY);
  } catch {
    // Ignore storage removal failures
  }
}

function formatChartTabLabel(
  instrumentId: string,
  timeframe: Timeframe,
  instruments: ReturnType<typeof useWorkbench>["instruments"],
): string {
  const inst = instruments.find((item) => item.instrumentId === instrumentId);
  const pair = inst
    ? `${inst.baseAsset}/${inst.quoteAsset}`
    : instrumentId
        .replace(/^[A-Z0-9_]+:/i, "")
        .replace(/-(?:PERP|SPOT)$/i, "")
        .replace("-", "/");
  return `${pair} · ${timeframe}`;
}

function getSideTabShortTitle(tab: RightInspectorTab, t: WorkbenchMessages): string {
  switch (tab) {
    case "plugins":
      return t.inspectorPluginsTab;
    case "overlays":
      return t.inspectorOverlaysTab;
    case "drafts":
      return t.inspectorDraftsTab;
    case "orderbook":
      return t.inspectorOrderBookTab;
    case "research":
      return t.inspectorResearchTab;
  }
}

function getSideTabFullTitle(tab: RightInspectorTab, t: WorkbenchMessages): string {
  switch (tab) {
    case "plugins":
      return t.pluginsTitle;
    case "overlays":
      return t.overlaysTitle;
    case "drafts":
      return t.draftInboxTitle;
    case "orderbook":
      return t.orderBookDepthTitle;
    case "research":
      return t.researchTitle;
  }
}

interface ChartWorkspaceRuntimeContextValue {
  readonly bindingsById: ReadonlyMap<string, ChartPaneBinding>;
  readonly focusedPaneId: string;
  readonly totalChartPanes: number;
  readonly activeSideTab: RightInspectorTab | null;
  readonly registerResize: (paneId: string, resizeFn: () => void) => () => void;
  readonly triggerResize: (paneId: string) => void;
  readonly focusPaneFromInteraction: (paneId: string) => void;
}

const ChartWorkspaceRuntimeContext = createContext<ChartWorkspaceRuntimeContextValue | null>(null);

function useChartWorkspaceRuntime(): ChartWorkspaceRuntimeContextValue {
  const ctx = useContext(ChartWorkspaceRuntimeContext);
  if (!ctx) {
    throw new Error("ChartWorkspaceRuntimeContext must be used inside ChartWorkspace");
  }
  return ctx;
}

function ChartPanelRenderer(props: IDockviewPanelProps<{ paneId?: string }>) {
  const paneId = props.params?.paneId ?? props.api.id;
  const { bindingsById, registerResize, triggerResize, focusPaneFromInteraction } =
    useChartWorkspaceRuntime();
  const binding = bindingsById.get(paneId);

  const registerForPane = useCallback(
    (resizeFn: () => void) => registerResize(paneId, resizeFn),
    [paneId, registerResize],
  );

  useEffect(() => {
    const dimDisposable = props.api.onDidDimensionsChange(() => {
      triggerResize(paneId);
    });
    const visDisposable = props.api.onDidVisibilityChange((event) => {
      if (event.isVisible) {
        triggerResize(paneId);
      }
    });
    return () => {
      dimDisposable.dispose();
      visDisposable.dispose();
    };
  }, [paneId, props.api, triggerResize]);

  if (!binding) {
    return null;
  }

  return (
    <div
      className={`dv-chart-panel-host${binding.isMultiPane ? " is-multi-pane" : ""}${binding.isFocused ? " is-focused" : ""}`}
      data-testid={`chart-grid-cell-${paneId}`}
      data-pane-focused={binding.isFocused ? "true" : "false"}
      onMouseDownCapture={() => {
        if (!props.api.isActive) {
          props.api.setActive();
        }
        focusPaneFromInteraction(paneId);
      }}
    >
      <ChartPane pane={binding} onRegisterResize={registerForPane} />
    </div>
  );
}

function SidePanelRenderer(props: IDockviewPanelProps<{ tab?: RightInspectorTab }>) {
  const tab = props.params?.tab ?? sideTabFromPanelId(props.api.id) ?? "plugins";
  const {
    messages: t,
    plugins,
    overlays,
    filteredOverlays,
    drafts,
    instrumentId,
  } = useWorkbench();

  const pendingDraftCount = drafts.filter((d) => d.status === "PENDING_REVIEW").length;
  const title = getSideTabFullTitle(tab, t);
  const summaryText =
    tab === "plugins"
      ? t.pluginsLoadedCount(plugins.length)
      : tab === "overlays"
        ? t.overlaysShownCount(filteredOverlays.length, overlays.length)
        : tab === "drafts"
          ? t.pendingDraftsCount(pendingDraftCount)
          : instrumentId;

  return (
    <div
      className="dv-side-panel-host"
      data-testid={`docked-side-panel-${tab}`}
      data-side-tab={tab}
    >
      <div className="dv-side-panel-subheader">
        <strong>{title}</strong>
        <span className="muted-count">{summaryText}</span>
      </div>
      <div className="dv-side-panel-body">
        {tab === "plugins" && <PluginsOverlaysPanel section="plugins" compactHeader />}
        {tab === "overlays" && <PluginsOverlaysPanel section="overlays" compactHeader />}
        {tab === "drafts" && <ProposalDraftInboxPanel compactHeader />}
        {tab === "orderbook" && <PerpMicrostructurePanel compactHeader />}
        {tab === "research" && <ResearchPanel compactHeader />}
      </div>
    </div>
  );
}

function ChartTabRenderer(props: IDockviewPanelHeaderProps<{ paneId?: string }>) {
  const paneId = props.params?.paneId ?? props.api.id;
  const { instruments, messages: t } = useWorkbench();
  const { bindingsById, focusedPaneId, totalChartPanes, focusPaneFromInteraction } =
    useChartWorkspaceRuntime();
  const binding = bindingsById.get(paneId);
  const label = binding
    ? formatChartTabLabel(binding.instrumentId, binding.timeframe, instruments)
    : props.api.title || paneId;
  const isFocused = paneId === focusedPaneId;
  const canClose = totalChartPanes > 1;

  return (
    <div
      className={`dv-chart-tab${isFocused ? " is-focused" : ""}`}
      data-testid={`chart-tab-${paneId}`}
      onMouseDown={() => {
        focusPaneFromInteraction(paneId);
      }}
    >
      <span
        className={`dv-chart-tab-dot${isFocused ? " is-focused" : ""}`}
        aria-hidden="true"
      />
      <span
        className="dv-chart-tab-title"
        data-tooltip={binding?.instrumentId ?? label}
        data-tooltip-placement="bottom"
      >
        {label}
      </span>
      {canClose && (
        <button
          type="button"
          className="dv-chart-tab-close"
          data-testid={`pane-close-btn-${paneId}`}
          aria-label={t.paneCloseAria}
          data-tooltip={t.paneCloseAria}
          data-tooltip-placement="bottom"
          onMouseDown={(e) => {
            e.stopPropagation();
          }}
          onClick={(e) => {
            e.stopPropagation();
            props.api.close();
          }}
        >
          <X size={11} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function SideTabIcon({ tab }: { readonly tab: RightInspectorTab }) {
  switch (tab) {
    case "plugins":
      return <SlidersHorizontal size={11} aria-hidden="true" />;
    case "overlays":
      return <Layers size={11} aria-hidden="true" />;
    case "drafts":
      return <Bot size={11} aria-hidden="true" />;
    case "orderbook":
      return <BookOpen size={11} aria-hidden="true" />;
    case "research":
      return <FlaskConical size={11} aria-hidden="true" />;
  }
}

function SideTabRenderer(props: IDockviewPanelHeaderProps<{ tab?: RightInspectorTab }>) {
  const tab = props.params?.tab ?? sideTabFromPanelId(props.api.id) ?? "plugins";
  const { drafts, messages: t } = useWorkbench();
  const { activeSideTab } = useChartWorkspaceRuntime();
  const pendingDraftCount =
    tab === "drafts" ? drafts.filter((d) => d.status === "PENDING_REVIEW").length : 0;
  const label = getSideTabShortTitle(tab, t);
  const fullTitle = getSideTabFullTitle(tab, t);
  const isActive = activeSideTab === tab;

  return (
    <div
      className={`dv-side-tab${isActive ? " is-active" : ""}`}
      data-testid={`side-tab-${tab}`}
      data-tooltip={fullTitle}
      data-tooltip-placement="bottom"
    >
      <SideTabIcon tab={tab} />
      <span className="dv-side-tab-title">{label}</span>
      {pendingDraftCount > 0 && <span className="dv-side-tab-badge">{pendingDraftCount}</span>}
      <button
        type="button"
        className="dv-chart-tab-close"
        data-testid={`side-close-btn-${tab}`}
        aria-label={t.closeInspectorAria}
        data-tooltip={t.closeInspectorAria}
        data-tooltip-placement="bottom"
        onMouseDown={(e) => {
          e.stopPropagation();
        }}
        onClick={(e) => {
          e.stopPropagation();
          props.api.close();
        }}
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

function GroupHeaderActions(props: IDockviewHeaderActionsProps) {
  const { messages: t } = useWorkbench();
  const [isMaximized, setIsMaximized] = useState<boolean>(() => props.api.isMaximized());

  useEffect(() => {
    setIsMaximized(props.api.isMaximized());
    const d1 = props.containerApi.onDidMaximizedGroupChange(() => {
      setIsMaximized(props.api.isMaximized());
    });
    const d2 = props.containerApi.onDidLayoutChange(() => {
      setIsMaximized(props.api.isMaximized());
    });
    return () => {
      d1.dispose();
      d2.dispose();
    };
  }, [props.api, props.containerApi]);

  const label = isMaximized ? t.paneRestoreAria : t.paneMaximizeAria;

  return (
    <div className="dv-group-actions">
      <button
        type="button"
        className={`dv-group-action-btn${isMaximized ? " is-active" : ""}`}
        data-testid={`pane-maximize-btn-${props.group.id}`}
        aria-label={label}
        aria-pressed={isMaximized}
        data-tooltip={label}
        data-tooltip-placement="bottom"
        onMouseDown={(e) => {
          e.stopPropagation();
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (props.api.isMaximized()) {
            props.api.exitMaximized();
          } else {
            props.api.maximize();
          }
        }}
      >
        {isMaximized ? (
          <Minimize2 size={12} aria-hidden="true" />
        ) : (
          <Maximize2 size={12} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

const DOCKVIEW_COMPONENTS = {
  chart: ChartPanelRenderer,
  sidePanel: SidePanelRenderer,
};

const DOCKVIEW_TAB_COMPONENTS = {
  chart: ChartTabRenderer,
  sidePanel: SideTabRenderer,
};

function chooseNewChartPanelPosition(
  api: DockviewApi,
): { referenceGroup: DockviewGroupPanel; direction: "right" | "below" } | undefined {
  const chartGroups = api.groups.filter((group) =>
    group.panels.some((panel) => !isSidePanelId(panel.id)),
  );
  const groups = chartGroups.length > 0 ? chartGroups : api.groups;
  if (groups.length === 0) {
    return undefined;
  }

  let bestGroup = groups[0]!;
  let bestArea = -1;
  for (const group of groups) {
    const area = group.api.width * group.api.height;
    if (area > bestArea) {
      bestArea = area;
      bestGroup = group;
    }
  }

  if (bestArea <= 0) {
    const fallbackGroup =
      api.activeGroup && groups.includes(api.activeGroup) ? api.activeGroup : bestGroup;
    return {
      referenceGroup: fallbackGroup,
      direction: groups.length % 2 === 1 ? "right" : "below",
    };
  }

  const direction: "right" | "below" =
    bestGroup.api.width >= bestGroup.api.height * 1.15 ? "right" : "below";
  return {
    referenceGroup: bestGroup,
    direction,
  };
}

function addOrActivateSidePanelInApi(
  api: DockviewApi,
  tab: RightInspectorTab,
  t: WorkbenchMessages,
  mode: "open" | "toggle",
): void {
  const panelId = SIDE_PANEL_IDS[tab];
  const existing = api.getPanel(panelId);

  if (existing) {
    if (mode === "toggle" && api.activePanel?.id === panelId) {
      existing.api.close();
      return;
    }
    if (api.hasMaximizedGroup() && !existing.api.isMaximized()) {
      api.exitMaximizedGroup();
    }
    existing.api.setActive();
    return;
  }

  if (api.hasMaximizedGroup()) {
    api.exitMaximizedGroup();
  }

  const existingSidePanel = api.panels.find((p: IDockviewPanel) => isSidePanelId(p.id));
  if (existingSidePanel) {
    api.addPanel({
      id: panelId,
      component: "sidePanel",
      tabComponent: "sidePanel",
      title: getSideTabFullTitle(tab, t),
      params: { tab },
      position: { referenceGroup: existingSidePanel.group, direction: "within" },
    });
  } else {
    api.addPanel({
      id: panelId,
      component: "sidePanel",
      tabComponent: "sidePanel",
      title: getSideTabFullTitle(tab, t),
      params: { tab },
      position: { direction: "right" },
      initialWidth: tab === "research" ? 420 : 336,
      minimumWidth: 260,
    });
  }
}

export interface ChartWorkspaceHandle {
  openSidePanel(tab: RightInspectorTab): void;
  toggleSidePanel(tab: RightInspectorTab): void;
}

export interface ChartWorkspaceProps {
  readonly paneBindings: readonly ChartPaneBinding[];
  readonly focusedPaneId: string;
  readonly theme: WorkbenchTheme;
  readonly linkageSettings: ChartLinkageSettings;
  readonly initialDockviewLayout: SerializedDockview | null;
  readonly layoutResetVersion: number;
  readonly onFocusPane: (paneId: string) => void;
  readonly onClosePane: (paneId: string) => void;
  readonly onSidePanelsChange?: (
    openTabs: readonly RightInspectorTab[],
    activeSideTab: RightInspectorTab | null,
  ) => void;
  readonly onLayoutSnapshot?: (dockviewJson: SerializedDockview) => void;
  readonly onFallbackToDefault?: () => void;
}

export const ChartWorkspace = forwardRef<ChartWorkspaceHandle, ChartWorkspaceProps>(
  function ChartWorkspace(
    {
      paneBindings,
      focusedPaneId,
      theme,
      linkageSettings,
      initialDockviewLayout,
      layoutResetVersion,
      onFocusPane,
      onClosePane,
      onSidePanelsChange,
      onLayoutSnapshot,
      onFallbackToDefault,
    },
    ref,
  ) {
    const { instruments, messages: t } = useWorkbench();

    const apiRef = useRef<DockviewApi | null>(null);
    const resizeMapRef = useRef<Map<string, () => void>>(new Map());
    const isRestoringRef = useRef<boolean>(false);
    const isUnmountingRef = useRef<boolean>(false);
    const lastResetVersionRef = useRef<number>(layoutResetVersion);
    const pendingSideActionRef = useRef<{
      readonly tab: RightInspectorTab;
      readonly mode: "open" | "toggle";
    } | null>(null);
    const initialLayoutRef = useRef<SerializedDockview | null>(initialDockviewLayout);
    initialLayoutRef.current = initialDockviewLayout;

    const [activeSideTab, setActiveSideTab] = useState<RightInspectorTab | null>(null);
    const linkageSettingsRef = useRef(linkageSettings);
    linkageSettingsRef.current = linkageSettings;

    const paneBindingsRef = useRef(paneBindings);
    paneBindingsRef.current = paneBindings;
    const focusedPaneIdRef = useRef(focusedPaneId);
    focusedPaneIdRef.current = focusedPaneId;
    const instrumentsRef = useRef(instruments);
    instrumentsRef.current = instruments;
    const messagesRef = useRef(t);
    messagesRef.current = t;
    const onFocusPaneRef = useRef(onFocusPane);
    onFocusPaneRef.current = onFocusPane;
    const onClosePaneRef = useRef(onClosePane);
    onClosePaneRef.current = onClosePane;
    const onSidePanelsChangeRef = useRef(onSidePanelsChange);
    onSidePanelsChangeRef.current = onSidePanelsChange;
    const onLayoutSnapshotRef = useRef(onLayoutSnapshot);
    onLayoutSnapshotRef.current = onLayoutSnapshot;
    const onFallbackToDefaultRef = useRef(onFallbackToDefault);
    onFallbackToDefaultRef.current = onFallbackToDefault;

    const scheduleResizeAll = useCallback(() => {
      const run = () => {
        for (const fn of resizeMapRef.current.values()) {
          fn();
        }
      };
      run();
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(run);
      }
    }, []);

    const registerResize = useCallback((paneId: string, resizeFn: () => void) => {
      resizeMapRef.current.set(paneId, resizeFn);
      return () => {
        if (resizeMapRef.current.get(paneId) === resizeFn) {
          resizeMapRef.current.delete(paneId);
        }
      };
    }, []);

    const triggerResize = useCallback((paneId: string) => {
      const run = () => {
        resizeMapRef.current.get(paneId)?.();
      };
      run();
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(run);
      }
    }, []);

    const focusPaneFromInteraction = useCallback((paneId: string) => {
      if (paneBindingsRef.current.some((b) => b.paneId === paneId)) {
        onFocusPaneRef.current(paneId);
      }
    }, []);

    const syncSidePanelsState = useCallback((api: DockviewApi) => {
      const openTabs: RightInspectorTab[] = [];
      for (const panel of api.panels) {
        const tab = sideTabFromPanelId(panel.id);
        if (tab && !openTabs.includes(tab)) {
          openTabs.push(tab);
        }
      }
      const activeFromDockview = api.activePanel ? sideTabFromPanelId(api.activePanel.id) : null;
      const nextActiveSideTab =
        activeFromDockview ??
        (() => {
          const visiblePanel = api.panels.find(
            (panel) => isSidePanelId(panel.id) && panel.api.isVisible,
          );
          return visiblePanel ? sideTabFromPanelId(visiblePanel.id) : null;
        })();
      setActiveSideTab(nextActiveSideTab);
      onSidePanelsChangeRef.current?.(openTabs, nextActiveSideTab);
    }, []);

    const persistSnapshot = useCallback((api: DockviewApi) => {
      if (isRestoringRef.current || isUnmountingRef.current) return;
      const bindings = paneBindingsRef.current;
      if (bindings.length === 0) return;

      const slots: ChartPaneSlot[] = bindings.map((b) => ({
        id: b.paneId,
        instrumentId: b.replay ? b.replay.previousInstrumentId : b.instrumentId,
        timeframe: b.replay ? b.replay.previousTimeframe : b.timeframe,
        ...(b.priceScaleMode === "log" ? { priceScaleMode: "log" as const } : {}),
        ...(b.showVolume === false ? { showVolume: false } : {}),
        ...(b.marketDataSubpanes && b.marketDataSubpanes.length > 0
          ? { marketDataSubpanes: [...b.marketDataSubpanes] }
          : {}),
      }));
      const dockviewJson = api.toJSON();
      onLayoutSnapshotRef.current?.(dockviewJson);
      savePersistedWorkspaceLayout({
        version: 1,
        panes: slots,
        focusedPaneId: focusedPaneIdRef.current,
        dockview: dockviewJson,
        linkage: linkageSettingsRef.current,
      });
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        openSidePanel(tab: RightInspectorTab) {
          const api = apiRef.current;
          if (!api) {
            pendingSideActionRef.current = { tab, mode: "open" };
            return;
          }
          addOrActivateSidePanelInApi(api, tab, messagesRef.current, "open");
          syncSidePanelsState(api);
          scheduleResizeAll();
          persistSnapshot(api);
        },
        toggleSidePanel(tab: RightInspectorTab) {
          const api = apiRef.current;
          if (!api) {
            pendingSideActionRef.current = { tab, mode: "toggle" };
            return;
          }
          addOrActivateSidePanelInApi(api, tab, messagesRef.current, "toggle");
          syncSidePanelsState(api);
          scheduleResizeAll();
          persistSnapshot(api);
        },
      }),
      [persistSnapshot, scheduleResizeAll, syncSidePanelsState],
    );

    const populateDefaultPanels = useCallback(
      (api: DockviewApi, bindings: readonly ChartPaneBinding[]) => {
        isRestoringRef.current = true;
        try {
          api.clear();
          for (const binding of bindings) {
            const position = chooseNewChartPanelPosition(api);
            api.addPanel({
              id: binding.paneId,
              component: "chart",
              tabComponent: "chart",
              title: formatChartTabLabel(
                binding.instrumentId,
                binding.timeframe,
                instrumentsRef.current,
              ),
              params: { paneId: binding.paneId },
              ...(position ? { position } : {}),
            });
          }
          const targetPanel = api.getPanel(focusedPaneIdRef.current) ?? api.panels[0];
          targetPanel?.api.setActive();
        } finally {
          isRestoringRef.current = false;
        }
      },
      [],
    );

    const handleReady = useCallback(
      (event: DockviewReadyEvent) => {
        const api = event.api;
        apiRef.current = api;

        const savedLayout = initialLayoutRef.current;
        let restored = false;
        if (savedLayout) {
          isRestoringRef.current = true;
          try {
            api.fromJSON(savedLayout);
            const expectedIds = new Set(paneBindingsRef.current.map((b) => b.paneId));
            const actualIds = new Set(api.panels.map((p) => p.id));
            const allMatch =
              expectedIds.size > 0 && Array.from(expectedIds).every((id) => actualIds.has(id));
            if (allMatch) {
              restored = true;
            }
          } catch {
            restored = false;
          } finally {
            isRestoringRef.current = false;
          }
          if (!restored) {
            clearPersistedWorkspaceLayout();
            onFallbackToDefaultRef.current?.();
            populateDefaultPanels(api, [
              paneBindingsRef.current[0] ?? {
                paneId: "pane-0",
                instrumentId: "BINANCE:BTC-USDT-PERP",
                timeframe: "1h",
                isFocused: true,
                isMultiPane: false,
                loading: true,
                loadingMoreHistory: false,
                hasMoreHistory: true,
                loadedMarket: null,
                bars: [],
                seriesByPlugin: {},
                seriesMetaByPlugin: {},
                filteredOverlays: [],
                latestDerivatives: {},
                onFocus: () => {},
                onSetTimeframe: () => {},
                onOpenSymbolPicker: () => {},
                onLoadMoreHistory: async () => {},
                onRefreshPane: async () => {},
              },
            ]);
          }
        }

        if (!restored) {
          populateDefaultPanels(api, paneBindingsRef.current);
        } else {
          const targetPanel = api.getPanel(focusedPaneIdRef.current) ?? api.panels[0];
          targetPanel?.api.setActive();
        }

        if (pendingSideActionRef.current) {
          const pending = pendingSideActionRef.current;
          pendingSideActionRef.current = null;
          addOrActivateSidePanelInApi(api, pending.tab, messagesRef.current, pending.mode);
        }

        syncSidePanelsState(api);
        scheduleResizeAll();
        persistSnapshot(api);
      },
      [persistSnapshot, populateDefaultPanels, scheduleResizeAll, syncSidePanelsState],
    );

    useEffect(() => {
      isUnmountingRef.current = false;
      return () => {
        isUnmountingRef.current = true;
      };
    }, []);

    const [readyTick, setReadyTick] = useState(0);
    const onDockviewReady = useCallback(
      (event: DockviewReadyEvent) => {
        handleReady(event);
        setReadyTick((v) => v + 1);
      },
      [handleReady],
    );

    useEffect(() => {
      const api = apiRef.current;
      if (!api) return;

      const dActive = api.onDidActivePanelChange((event) => {
        if (isRestoringRef.current || isUnmountingRef.current) return;
        const activePanel = event.panel;
        if (activePanel && !isSidePanelId(activePanel.id)) {
          if (paneBindingsRef.current.some((b) => b.paneId === activePanel.id)) {
            onFocusPaneRef.current(activePanel.id);
          }
        }
        syncSidePanelsState(api);
        persistSnapshot(api);
        scheduleResizeAll();
      });

      const dAdd = api.onDidAddPanel(() => {
        if (isRestoringRef.current || isUnmountingRef.current) return;
        syncSidePanelsState(api);
        persistSnapshot(api);
      });

      const dRemove = api.onDidRemovePanel((panel) => {
        if (isRestoringRef.current || isUnmountingRef.current) return;
        if (isSidePanelId(panel.id)) {
          syncSidePanelsState(api);
          scheduleResizeAll();
          persistSnapshot(api);
          return;
        }
        if (paneBindingsRef.current.some((b) => b.paneId === panel.id)) {
          onClosePaneRef.current(panel.id);
        }
      });

      const dLayout = api.onDidLayoutChange(() => {
        if (isRestoringRef.current || isUnmountingRef.current) return;
        syncSidePanelsState(api);
        scheduleResizeAll();
        persistSnapshot(api);
      });

      const dMax = api.onDidMaximizedGroupChange(() => {
        if (isRestoringRef.current || isUnmountingRef.current) return;
        scheduleResizeAll();
        persistSnapshot(api);
      });

      return () => {
        dActive.dispose();
        dAdd.dispose();
        dRemove.dispose();
        dLayout.dispose();
        dMax.dispose();
      };
    }, [persistSnapshot, readyTick, scheduleResizeAll, syncSidePanelsState]);

    // Handle explicit layout reset
    useEffect(() => {
      const api = apiRef.current;
      if (!api) return;
      if (layoutResetVersion === lastResetVersionRef.current) return;
      lastResetVersionRef.current = layoutResetVersion;

      if (api.hasMaximizedGroup()) {
        api.exitMaximizedGroup();
      }
      populateDefaultPanels(api, paneBindings);
      syncSidePanelsState(api);
      scheduleResizeAll();
      persistSnapshot(api);
    }, [
      layoutResetVersion,
      paneBindings,
      persistSnapshot,
      populateDefaultPanels,
      scheduleResizeAll,
      syncSidePanelsState,
    ]);

    // Reconcile chart panels and update chart/side tab titles
    useEffect(() => {
      const api = apiRef.current;
      if (!api || isRestoringRef.current) return;

      const bindingIds = new Set(paneBindings.map((b) => b.paneId));
      let mutated = false;

      for (const panel of [...api.panels]) {
        if (!isSidePanelId(panel.id) && !bindingIds.has(panel.id)) {
          isRestoringRef.current = true;
          try {
            api.removePanel(panel);
            mutated = true;
          } finally {
            isRestoringRef.current = false;
          }
        }
      }

      for (const binding of paneBindings) {
        const existing = api.getPanel(binding.paneId);
        const nextTitle = formatChartTabLabel(
          binding.instrumentId,
          binding.timeframe,
          instruments,
        );
        if (!existing) {
          if (api.hasMaximizedGroup()) {
            api.exitMaximizedGroup();
          }
          const position = chooseNewChartPanelPosition(api);
          const created = api.addPanel({
            id: binding.paneId,
            component: "chart",
            tabComponent: "chart",
            title: nextTitle,
            params: { paneId: binding.paneId },
            ...(position ? { position } : {}),
          });
          if (binding.paneId === focusedPaneId) {
            created.api.setActive();
          }
          mutated = true;
        } else if (existing.title !== nextTitle) {
          existing.api.setTitle(nextTitle);
          mutated = true;
        }
      }

      for (const panel of api.panels) {
        const sideTab = sideTabFromPanelId(panel.id);
        if (sideTab) {
          const nextTitle = getSideTabFullTitle(sideTab, t);
          if (panel.title !== nextTitle) {
            panel.api.setTitle(nextTitle);
          }
        }
      }

      if (mutated) {
        scheduleResizeAll();
      }
      persistSnapshot(api);
    }, [
      focusedPaneId,
      instruments,
      linkageSettings,
      paneBindings,
      persistSnapshot,
      scheduleResizeAll,
      t,
    ]);

    const bindingsById = useMemo(() => {
      const map = new Map<string, ChartPaneBinding>();
      for (const binding of paneBindings) {
        map.set(binding.paneId, binding);
      }
      return map;
    }, [paneBindings]);

    const runtimeContext = useMemo<ChartWorkspaceRuntimeContextValue>(
      () => ({
        bindingsById,
        focusedPaneId,
        totalChartPanes: paneBindings.length,
        activeSideTab,
        registerResize,
        triggerResize,
        focusPaneFromInteraction,
      }),
      [
        activeSideTab,
        bindingsById,
        focusPaneFromInteraction,
        focusedPaneId,
        paneBindings.length,
        registerResize,
        triggerResize,
      ],
    );

    return (
      <ChartWorkspaceRuntimeContext.Provider value={runtimeContext}>
        <div
          className="chart-workspace-dockview"
          data-testid="workbench-chart-workspace"
          data-pane-count={paneBindings.length}
          aria-label={t.chartWorkspaceAria}
        >
          <DockviewReact
            className="talaria-dockview"
            theme={theme === "dark" ? themeDark : themeLight}
            components={DOCKVIEW_COMPONENTS}
            tabComponents={DOCKVIEW_TAB_COMPONENTS}
            defaultTabComponent={ChartTabRenderer}
            rightHeaderActionsComponent={GroupHeaderActions}
            onReady={onDockviewReady}
          />
        </div>
      </ChartWorkspaceRuntimeContext.Provider>
    );
  },
);
