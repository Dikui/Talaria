import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { VelaWorkspace, type VelaWorkspaceOptions } from "@luxalgo/vela/workspace";
import { registerLocale } from "@luxalgo/vela/plugin";
import enLocale from "@luxalgo/vela/locales/en";
import zhHansLocale from "@luxalgo/vela/locales/zh-Hans";
import type {
  Instrument,
  Timeframe,
  VenueDataCapability,
  VenueDescriptor,
} from "@talaria/types";
import {
  VELA_WORKSPACE_TIMEFRAMES,
  TalariaGatewayProvider,
  createTalariaGatewayProviders,
  talariaTimeframeToVela,
  velaTimeframeToTalaria,
} from "../../chart/talaria-data-provider.js";
import {
  bindTalariaWorkspaceChrome,
  ensureTalariaWorkspaceChromeRegistered,
  notifyTalariaAlertTrigger,
  updateTalariaWorkspaceChrome,
  type TalariaAlertsDockState,
  type TalariaChromeCallbacks,
  type TalariaChromePortals,
  type TalariaChromeSnapshot,
} from "../../chart/vela-workspace-chrome.js";
import { WorkbenchContext } from "../context/WorkbenchContext.js";
import type { TalariaGatewayClient } from "../lib/gateway-client.js";
import { AlertsAuditPanel } from "./AlertsAuditPanel.js";
import { PerpMicrostructurePanel } from "./PerpMicrostructurePanel.js";
import { ProposalDraftInboxPanel } from "./ProposalDraftInboxPanel.js";
import { ResearchPanel } from "./ResearchPanel.js";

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
  destroy: VelaWorkspace["destroy"];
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
  readonly onOpenDownloads?: () => void;
  readonly onWorkspaceLifecycle?: (ws: VelaWorkspaceLike) => (() => void) | void;
  readonly canMountWorkspace?: () => boolean;
  readonly createWorkspace?: (
    container: HTMLElement,
    options: VelaWorkspaceOptions,
  ) => VelaWorkspaceLike;
}

let localesRegistered = false;

function ensureVelaLocalesRegistered(): void {
  ensureTalariaWorkspaceChromeRegistered();
  if (localesRegistered) return;
  registerLocale(enLocale);
  registerLocale(zhHansLocale);
  localesRegistered = true;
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

export function VelaWorkbenchHost({
  gatewayClient,
  venues,
  venueCapabilities = [],
  instruments,
  theme,
  locale,
  initialSymbol,
  initialTimeframe = "1h",
  initialLayout = "4",
  onOpenDownloads,
  onWorkspaceLifecycle,
  canMountWorkspace = defaultCanMountVelaWorkspace,
  createWorkspace = defaultCreateWorkspace,
}: VelaWorkbenchHostProps) {
  const workbenchCtx = useContext(WorkbenchContext);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef<VelaWorkspaceLike | null>(null);
  const providersRef = useRef<Map<string, TalariaGatewayProvider>>(new Map());
  const registeredVenuesRef = useRef<Set<string>>(new Set());
  const prevInstrumentCountsRef = useRef<Map<string, number>>(new Map());
  const onWorkspaceLifecycleRef = useRef(onWorkspaceLifecycle);
  onWorkspaceLifecycleRef.current = onWorkspaceLifecycle;

  const [portals, setPortals] = useState<TalariaChromePortals>({
    drafts: null,
    research: null,
    microstructure: null,
    alertsDockBody: null,
  });
  const [alertsDockState, setAlertsDockState] = useState<TalariaAlertsDockState>({
    open: false,
    section: "all",
    highlighted: false,
    unreadCount: 0,
    covered: false,
  });

  const [mountError, setMountError] = useState<string | null>(null);
  const [mountedMode, setMountedMode] = useState<"vela" | "fallback">("vela");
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
  const copy = useMemo(
    () => ({
      badge: isZh ? "Vela 工作台" : "Vela Workspace",
      gatewayOnly: isZh ? "经由 Permission Gateway" : "Via Permission Gateway",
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
      replayStart: isZh ? "多图回放" : "Bar Replay",
      replayStop: isZh ? "退出回放" : "Exit Replay",
      replayPlay: isZh ? "播放" : "Play",
      replayPause: isZh ? "暂停" : "Pause",
      replayStep: isZh ? "步进" : "Step",
      fallbackTitle: isZh
        ? "当前运行环境不支持画布渲染（Headless / 无 Canvas），已保留网关 Provider 与工作台配置"
        : "Canvas rendering is unavailable in this environment; Permission Gateway providers remain wired",
      attributionPrefix: isZh ? "图表引擎：" : "Charts powered by",
    }),
    [isZh],
  );

  const syncFocusedStreams = useCallback(() => {
    const ws = workspaceRef.current;
    if (!ws || !gatewayClient.setFocusedStreams) return;
    const targets: Array<{ readonly instrumentId: string; readonly timeframe: Timeframe }> = [];
    const seen = new Set<string>();
    for (const cell of ws.cells()) {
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

  const chromeSnapshot: TalariaChromeSnapshot = useMemo(() => {
    const drafts = workbenchCtx?.drafts ?? [];
    const pendingDraftCount = drafts.filter((d) => d.status === "PENDING_REVIEW").length;
    const alerts = workbenchCtx?.alerts ?? [];
    const activeAlertCount = alerts.filter((a) => a.enabled).length;
    const bars = workbenchCtx?.bars ?? [];
    const latestPrice =
      workbenchCtx?.latestDerivatives?.mark_price?.value ??
      bars[bars.length - 1]?.close ??
      null;

    return {
      locale,
      theme,
      instrumentId: workbenchCtx?.instrumentId ?? initialSymbol ?? "",
      activeInstrument: workbenchCtx?.activeInstrument ?? null,
      systemMode: workbenchCtx?.systemMode ?? "ANALYSIS_ONLY",
      pendingDraftCount,
      activeAlertCount,
      triggerCount: workbenchCtx?.triggers.length ?? 0,
      snapshotCount: workbenchCtx?.snapshots?.length ?? 0,
      auditCount: workbenchCtx?.audits.length ?? 0,
      plugins: workbenchCtx?.plugins ?? [],
      marketDataSubpanes: [],
      latestPrice,
      inSnapshotReplay: Boolean(workbenchCtx?.focusedReplay),
      freezingSnapshot: Boolean(workbenchCtx?.freezingSnapshot),
    };
  }, [initialSymbol, locale, theme, workbenchCtx]);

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
    onFreezeSnapshot: async () => {
      const ctx = workbenchCtxRef.current;
      if (ctx?.freezeCurrentSnapshot) {
        return ctx.freezeCurrentSnapshot();
      }
      return null;
    },
    onTriggerLatchingStop: async (reason) => {
      await workbenchCtxRef.current?.triggerLatchingStop(reason);
    },
    onReleaseLatchingStop: async () => {
      await workbenchCtxRef.current?.releaseLatchingStop();
    },
    onTogglePlugin: async (pluginId, enabled, params) => {
      await workbenchCtxRef.current?.togglePlugin(pluginId, enabled, params);
    },
    onCreatePriceAlert: async (input) => {
      await workbenchCtxRef.current?.createAlertRule(input);
    },
    onPortalsChange: (nextPortals) => {
      setPortals(nextPortals);
    },
    onAlertsDockStateChange: (nextDockState) => {
      setAlertsDockState(nextDockState);
    },
  };

  const syncActiveMarketToContext = useCallback(() => {
    const ws = workspaceRef.current;
    const ctx = workbenchCtxRef.current;
    if (!ws || !ctx || ctx.focusedReplay) return;
    const activeCell = ws.active;
    if (!activeCell) return;
    if (activeCell.symbol && activeCell.symbol !== ctx.instrumentId) {
      ctx.setInstrumentId(activeCell.symbol);
    }
    const tf = velaTimeframeToTalaria(activeCell.timeframe);
    if (tf && tf !== ctx.timeframe) {
      ctx.setTimeframe(tf);
    }
  }, []);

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
    canMountWorkspace,
    createWorkspace,
  };

  useEffect(() => {
    ensureVelaLocalesRegistered();
    const host = containerRef.current;
    const boot = initialConfigRef.current;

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
      onBarsLoaded: ({ instrumentId, barCount }) => {
        setLastBarsLoaded({ instrumentId, barCount });
        refreshReplaySnapshot();
      },
    });
    providersRef.current = bundle.instances;
    registeredVenuesRef.current = new Set(bundle.instances.keys());

    for (const [venueName] of bundle.instances) {
      const count = boot.instruments.filter(
        (i) => i.venue.trim().toLowerCase() === venueName && i.active !== false,
      ).length;
      prevInstrumentCountsRef.current.set(venueName, count);
    }

    if (!host || !boot.canMountWorkspace()) {
      setMountedMode("fallback");
      return () => {
        for (const p of providersRef.current.values()) p.destroy();
        providersRef.current.clear();
        registeredVenuesRef.current.clear();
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

    let ws: VelaWorkspaceLike | null = null;
    try {
      ws = boot.createWorkspace(host, wsOptions);
      workspaceRef.current = ws;
      setMountedMode("vela");
      setMountError(null);
    } catch (err) {
      setMountedMode("fallback");
      setMountError(err instanceof Error ? err.message : String(err));
      return () => {
        for (const p of providersRef.current.values()) p.destroy();
        providersRef.current.clear();
        registeredVenuesRef.current.clear();
      };
    }

    const stableChromeCallbacks: TalariaChromeCallbacks = {
      onOpenDownloads: () => chromeCallbacksRef.current.onOpenDownloads?.(),
      onFreezeSnapshot: () =>
        chromeCallbacksRef.current.onFreezeSnapshot?.() ?? Promise.resolve(null),
      onTriggerLatchingStop: (reason) =>
        chromeCallbacksRef.current.onTriggerLatchingStop?.(reason) ?? Promise.resolve(),
      onReleaseLatchingStop: () =>
        chromeCallbacksRef.current.onReleaseLatchingStop?.() ?? Promise.resolve(),
      onTogglePlugin: (pluginId, enabled, params) =>
        chromeCallbacksRef.current.onTogglePlugin?.(pluginId, enabled, params) ??
        Promise.resolve(),
      onCreatePriceAlert: (input) =>
        chromeCallbacksRef.current.onCreatePriceAlert?.(input) ?? Promise.resolve(),
      onPortalsChange: (nextPortals) => chromeCallbacksRef.current.onPortalsChange?.(nextPortals),
      onAlertsDockStateChange: (nextDockState) =>
        chromeCallbacksRef.current.onAlertsDockStateChange?.(nextDockState),
    };
    const unbindChrome = bindTalariaWorkspaceChrome(
      ws.root,
      chromeSnapshotRef.current,
      stableChromeCallbacks,
    );
    const lifecycleCleanup = onWorkspaceLifecycleRef.current?.(ws);

    const cellMarketUnsubs = new Map<string, () => void>();
    const bindCellEvents = (cellId: string) => {
      const cell = ws?.cells().find((c) => c.id === cellId);
      if (!cell || cellMarketUnsubs.has(cellId)) return;
      const offMarket = cell.chart.on("market:changed", () => {
        syncFocusedStreams();
        syncActiveMarketToContext();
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
      ws.on("cell:created", ({ id }) => {
        bindCellEvents(id);
        syncFocusedStreams();
      }),
      ws.on("cell:destroyed", ({ id }) => {
        cellMarketUnsubs.get(id)?.();
        cellMarketUnsubs.delete(id);
        syncFocusedStreams();
      }),
      ws.on("cell:active", () => {
        syncFocusedStreams();
        syncActiveMarketToContext();
        refreshReplaySnapshot();
      }),
      ws.replay.on("replay:start", refreshReplaySnapshot),
      ws.replay.on("replay:step", refreshReplaySnapshot),
      ws.replay.on("replay:play", refreshReplaySnapshot),
      ws.replay.on("replay:pause", refreshReplaySnapshot),
      ws.replay.on("replay:end", refreshReplaySnapshot),
    ];

    syncFocusedStreams();
    refreshReplaySnapshot();

    return () => {
      for (const off of unsubs) off();
      for (const off of cellMarketUnsubs.values()) off();
      cellMarketUnsubs.clear();
      if (typeof lifecycleCleanup === "function") {
        lifecycleCleanup();
      }
      unbindChrome();
      setPortals({
        drafts: null,
        research: null,
        microstructure: null,
        alertsDockBody: null,
      });
      ws?.destroy();
      workspaceRef.current = null;
      for (const p of providersRef.current.values()) p.destroy();
      providersRef.current.clear();
      registeredVenuesRef.current.clear();
      host.replaceChildren();
    };
  }, [
    gatewayClient,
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
      const nextCount = instruments.filter(
        (i) => i.venue.trim().toLowerCase() === venueName && i.active !== false,
      ).length;

      if (!provider) {
        provider = new TalariaGatewayProvider({
          venue: venueName,
          displayName: v.displayName,
          gatewayClient,
          instruments,
          supportedTimeframes: cap?.bars.supportedTimeframes,
          onLoadingChange: (count) => setLoadingCount(count),
          onBarsLoaded: ({ instrumentId, barCount }) => {
            setLastBarsLoaded({ instrumentId, barCount });
            refreshReplaySnapshot();
          },
        });
        providersRef.current.set(venueName, provider);
      } else {
        provider.setInstruments(instruments);
        if (cap?.bars.supportedTimeframes) {
          provider.setSupportedTimeframes(cap.bars.supportedTimeframes);
        }
      }

      const prevCount = prevInstrumentCountsRef.current.get(venueName) ?? 0;
      const shouldRegister =
        !registeredVenuesRef.current.has(venueName) || (prevCount === 0 && nextCount > 0);
      prevInstrumentCountsRef.current.set(venueName, nextCount);

      if (ws && shouldRegister) {
        try {
          ws.chart.data.registerProvider(venueName, provider);
          registeredVenuesRef.current.add(venueName);
        } catch {
          // Ignore if workspace chart is not initialized in fallback mode.
        }
      }
    }

    // If cells started empty because instruments hadn't arrived yet, seed active cell.
    if (ws && instruments.length > 0) {
      const { primary } = resolveInitialSymbols(instruments, venues, initialSymbol);
      if (primary && ws.cells().every((cell) => !cell.symbol)) {
        try {
          ws.active.setSymbol(primary);
        } catch {
          // Ignore if cell cannot accept symbol yet.
        }
      }
    }
  }, [gatewayClient, initialSymbol, instruments, refreshReplaySnapshot, venueCapabilities, venues]);

  const handleToggleReplay = useCallback(async () => {
    const ws = workspaceRef.current;
    if (!ws) return;
    if (ws.replay.state.active) {
      ws.replay.stop();
      refreshReplaySnapshot();
      return;
    }
    const bounds = ws.replay.bounds;
    if (!bounds || bounds.last <= bounds.first) return;
    const midpoint = Math.floor((bounds.first + bounds.last) / 2);
    await ws.replay.start({ from: midpoint });
    refreshReplaySnapshot();
  }, [refreshReplaySnapshot]);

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

  const registeredVenueList = Array.from(
    new Set([
      ...venues.filter((v) => v.status === "ACTIVE").map((v) => v.venue.toLowerCase()),
      ...providersRef.current.keys(),
    ]),
  );

  const isDark = theme === "dark";
  const borderColor = isDark ? "rgba(148, 163, 184, 0.2)" : "rgba(15, 23, 42, 0.14)";
  const barBg = isDark ? "#0f172a" : "#f8fafc";
  const textColor = isDark ? "#e2e8f0" : "#0f172a";
  const mutedColor = isDark ? "#94a3b8" : "#475569";
  const surfaceBg = isDark ? "#0b1120" : "#ffffff";

  return (
    <section
      className={`vela-workbench-host theme-${theme}`}
      data-testid="vela-workbench-host"
      data-theme={theme}
      data-locale={toVelaLocale(locale)}
      data-mode={mountedMode}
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
      <div
        className="vela-host-strip"
        data-testid="vela-host-strip"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "4px 10px",
          borderBottom: `1px solid ${borderColor}`,
          background: barBg,
          fontSize: 12,
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span
            style={{
              fontWeight: 600,
              padding: "2px 6px",
              borderRadius: 4,
              border: `1px solid ${borderColor}`,
            }}
          >
            {copy.badge}
          </span>
          <span style={{ color: mutedColor }}>{copy.gatewayOnly}</span>
          {loadingCount > 0 && (
            <span data-testid="vela-loading-state" style={{ color: "#38bdf8" }}>
              {copy.loading}
            </span>
          )}
        </div>

        <div
          data-testid="vela-replay-controls"
          style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
        >
          <button
            type="button"
            className="btn-secondary btn-xs"
            data-testid="vela-replay-toggle"
            disabled={!replayState.active && !replayState.hasBounds}
            onClick={() => void handleToggleReplay()}
          >
            {replayState.active ? copy.replayStop : copy.replayStart}
          </button>
          {replayState.active && (
            <>
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="vela-replay-play"
                onClick={handleToggleReplayPlay}
              >
                {replayState.playing ? copy.replayPause : copy.replayPlay}
              </button>
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="vela-replay-step"
                onClick={handleStepReplay}
              >
                {copy.replayStep}
              </button>
              {replayState.cursorTime !== null && (
                <span data-testid="vela-replay-cursor" style={{ color: mutedColor }}>
                  {new Date(replayState.cursorTime).toISOString()} ({replayState.remaining})
                </span>
              )}
            </>
          )}
        </div>
      </div>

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
        lastBarsLoaded.barCount === 0 && (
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
        style={{
          position: "relative",
          flex: "1 1 auto",
          minWidth: 0,
          minHeight: 0,
          width: "100%",
          height: "100%",
        }}
      >
        <div
          ref={containerRef}
          data-testid="vela-workspace-container"
          style={{ width: "100%", height: "100%", minWidth: 0, minHeight: 0 }}
        />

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
              Providers: {registeredVenueList.join(", ") || "none"}
            </div>
          </div>
        )}
      </div>

      <footer
        data-testid="vela-attribution"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "3px 10px",
          borderTop: `1px solid ${borderColor}`,
          background: barBg,
          color: mutedColor,
          fontSize: 11,
          flexShrink: 0,
        }}
      >
        <span>
          {copy.attributionPrefix}{" "}
          <a
            href="https://velacharts.dev"
            target="_blank"
            rel="noreferrer"
            style={{ color: textColor, textDecoration: "underline" }}
          >
            Vela
          </a>{" "}
          (Apache-2.0)
        </span>
        <span>{registeredVenueList.map((v) => v.toUpperCase()).join(" · ") || "GATEWAY"}</span>
      </footer>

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
        portals.alertsDockBody &&
        createPortal(<AlertsAuditPanel section={alertsDockState.section} />, portals.alertsDockBody)}
    </section>
  );
}
