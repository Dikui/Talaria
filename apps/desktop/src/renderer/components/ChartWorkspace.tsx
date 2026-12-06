import "dockview-react/dist/styles/dockview.css";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  DockviewReact,
  themeDark,
  themeLight,
  type DockviewApi,
  type DockviewGroupPanel,
  type DockviewReadyEvent,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
  type SerializedDockview,
} from "dockview-react";
import { Maximize2, Minimize2, X } from "lucide-react";
import { TIMEFRAMES, type Timeframe } from "@talaria/types";
import {
  DEFAULT_LINKAGE_SETTINGS,
  type ChartLinkageSettings,
} from "../../chart/chart-sync-hub.js";
import {
  useWorkbench,
  type ChartPaneBinding,
  type ChartPaneSlot,
  type WorkbenchTheme,
} from "../context/WorkbenchContext.js";
import { ChartPane } from "./ChartPane.js";

export const WORKBENCH_LAYOUT_STORAGE_KEY = "talaria.workbench.layout.v1" as const;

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
      validPanes.push({
        id: pane.id,
        instrumentId: pane.instrumentId,
        timeframe: pane.timeframe,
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

interface ChartWorkspaceRuntimeContextValue {
  readonly bindingsById: ReadonlyMap<string, ChartPaneBinding>;
  readonly focusedPaneId: string;
  readonly totalChartPanes: number;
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
      <span className="dv-chart-tab-title" title={binding?.instrumentId ?? label}>
        {label}
      </span>
      {canClose && (
        <button
          type="button"
          className="dv-chart-tab-close"
          data-testid={`pane-close-btn-${paneId}`}
          aria-label={t.paneCloseAria}
          title={t.paneCloseAria}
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
        title={label}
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
};

const DOCKVIEW_TAB_COMPONENTS = {
  chart: ChartTabRenderer,
};

function chooseNewPanelPosition(
  api: DockviewApi,
): { referenceGroup: DockviewGroupPanel; direction: "right" | "below" } | undefined {
  const groups = api.groups;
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
    const fallbackGroup = api.activeGroup ?? bestGroup;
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

export interface ChartWorkspaceProps {
  readonly paneBindings: readonly ChartPaneBinding[];
  readonly focusedPaneId: string;
  readonly theme: WorkbenchTheme;
  readonly linkageSettings: ChartLinkageSettings;
  readonly initialDockviewLayout: SerializedDockview | null;
  readonly layoutResetVersion: number;
  readonly onFocusPane: (paneId: string) => void;
  readonly onClosePane: (paneId: string) => void;
  readonly onLayoutSnapshot?: (dockviewJson: SerializedDockview) => void;
  readonly onFallbackToDefault?: () => void;
}

export function ChartWorkspace({
  paneBindings,
  focusedPaneId,
  theme,
  linkageSettings,
  initialDockviewLayout,
  layoutResetVersion,
  onFocusPane,
  onClosePane,
  onLayoutSnapshot,
  onFallbackToDefault,
}: ChartWorkspaceProps) {
  const { instruments, messages: t } = useWorkbench();

  const apiRef = useRef<DockviewApi | null>(null);
  const resizeMapRef = useRef<Map<string, () => void>>(new Map());
  const isRestoringRef = useRef<boolean>(false);
  const isUnmountingRef = useRef<boolean>(false);
  const lastResetVersionRef = useRef<number>(layoutResetVersion);
  const initialLayoutRef = useRef<SerializedDockview | null>(initialDockviewLayout);
  initialLayoutRef.current = initialDockviewLayout;

  const paneBindingsRef = useRef(paneBindings);
  paneBindingsRef.current = paneBindings;
  const focusedPaneIdRef = useRef(focusedPaneId);
  focusedPaneIdRef.current = focusedPaneId;
  const linkageSettingsRef = useRef(linkageSettings);
  linkageSettingsRef.current = linkageSettings;
  const instrumentsRef = useRef(instruments);
  instrumentsRef.current = instruments;
  const onFocusPaneRef = useRef(onFocusPane);
  onFocusPaneRef.current = onFocusPane;
  const onClosePaneRef = useRef(onClosePane);
  onClosePaneRef.current = onClosePane;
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

  const registerResize = useCallback(
    (paneId: string, resizeFn: () => void) => {
      resizeMapRef.current.set(paneId, resizeFn);
      return () => {
        if (resizeMapRef.current.get(paneId) === resizeFn) {
          resizeMapRef.current.delete(paneId);
        }
      };
    },
    [],
  );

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

  const persistSnapshot = useCallback((api: DockviewApi) => {
    if (isRestoringRef.current || isUnmountingRef.current) return;
    const bindings = paneBindingsRef.current;
    if (bindings.length === 0) return;

    const slots: ChartPaneSlot[] = bindings.map((b) => ({
      id: b.paneId,
      instrumentId: b.instrumentId,
      timeframe: b.timeframe,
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

  const populateDefaultPanels = useCallback((api: DockviewApi, bindings: readonly ChartPaneBinding[]) => {
    isRestoringRef.current = true;
    try {
      api.clear();
      for (const binding of bindings) {
        const position = chooseNewPanelPosition(api);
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
  }, []);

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
            expectedIds.size > 0 &&
            Array.from(expectedIds).every((id) => actualIds.has(id));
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

      scheduleResizeAll();
      persistSnapshot(api);
    },
    [persistSnapshot, populateDefaultPanels, scheduleResizeAll],
  );

  // Subscribe to Dockview lifecycle events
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
      if (activePanel && paneBindingsRef.current.some((b) => b.paneId === activePanel.id)) {
        onFocusPaneRef.current(activePanel.id);
        persistSnapshot(api);
      }
      scheduleResizeAll();
    });

    const dRemove = api.onDidRemovePanel((panel) => {
      if (isRestoringRef.current || isUnmountingRef.current) return;
      if (paneBindingsRef.current.some((b) => b.paneId === panel.id)) {
        onClosePaneRef.current(panel.id);
      }
    });

    const dLayout = api.onDidLayoutChange(() => {
      if (isRestoringRef.current || isUnmountingRef.current) return;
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
      dRemove.dispose();
      dLayout.dispose();
      dMax.dispose();
    };
  }, [persistSnapshot, readyTick, scheduleResizeAll]);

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
    scheduleResizeAll();
    persistSnapshot(api);
  }, [layoutResetVersion, paneBindings, persistSnapshot, populateDefaultPanels, scheduleResizeAll]);

  // Reconcile newly added or externally removed chart panels + update tab titles
  useEffect(() => {
    const api = apiRef.current;
    if (!api || isRestoringRef.current) return;

    const bindingIds = new Set(paneBindings.map((b) => b.paneId));
    let mutated = false;

    for (const panel of [...api.panels]) {
      if (!bindingIds.has(panel.id)) {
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
        const position = chooseNewPanelPosition(api);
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

    if (mutated) {
      scheduleResizeAll();
    }
    persistSnapshot(api);
  }, [focusedPaneId, instruments, linkageSettings, paneBindings, persistSnapshot, scheduleResizeAll]);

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
      registerResize,
      triggerResize,
      focusPaneFromInteraction,
    }),
    [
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
}
