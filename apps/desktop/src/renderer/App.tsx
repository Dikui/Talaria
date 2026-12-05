import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DockviewReact,
  themeDark,
  themeLight,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewPanelProps,
} from "dockview-react";
import {
  Bell,
  BookOpen,
  Bot,
  ChevronDown,
  ChevronUp,
  Database,
  Languages,
  Layers,
  Moon,
  OctagonAlert,
  PanelRightClose,
  Plus,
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
  type SystemTradingMode,
  type Timeframe,
  type VenueDataCapability,
  type VenueDescriptor,
  type ViewingCacheStats,
} from "@talaria/types";
import { AlertsAuditPanel } from "./components/AlertsAuditPanel.js";
import { ChartPane } from "./components/ChartPane.js";
import { DataDownloadsModal } from "./components/DataDownloadsModal.js";
import { InstrumentPickerModal } from "./components/InstrumentPickerModal.js";
import { PerpMicrostructurePanel } from "./components/PerpMicrostructurePanel.js";
import { PluginsOverlaysPanel } from "./components/PluginsOverlaysPanel.js";
import { ProposalDraftInboxPanel } from "./components/ProposalDraftInboxPanel.js";
import {
  OVERLAY_KIND_GROUP_MAP,
  WorkbenchContext,
  type BottomConsoleTab,
  type OverlayKindFilterGroup,
  type RightInspectorTab,
  type WorkbenchContextValue,
  type WorkbenchTheme,
} from "./context/WorkbenchContext.js";
import { formatDisplayPrice } from "./lib/format.js";
import type {
  PluginDescriptor,
  TalariaGatewayClient,
  WsConnectionStatus,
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
];

const INITIAL_CHART_BARS = 200;
const HISTORY_PAGE_BARS = 300;
const MAX_COMPUTE_STATE_BARS = 2000;

type MobileTabId = "chart" | "plugins-overlays" | "draft-inbox" | "alerts-audit";

const PANEL_COMPONENTS: Record<string, React.FunctionComponent<IDockviewPanelProps>> = {
  chart: ChartPane,
};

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

export interface AppProps {
  readonly gatewayClient: TalariaGatewayClient;
  readonly initialKeepDaemonOnClose?: boolean;
  readonly initialLocale?: WorkbenchLocale;
}

export function App({
  gatewayClient,
  initialKeepDaemonOnClose = false,
  initialLocale,
}: AppProps) {
  const [instrumentId, setInstrumentId] = useState<string>("BINANCE:BTC-USDT-PERP");
  const [timeframe, setTimeframe] = useState<Timeframe>("1m");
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
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingMoreHistory, setLoadingMoreHistory] = useState<boolean>(false);
  const [hasMoreHistory, setHasMoreHistory] = useState<boolean>(true);
  const [loadedMarket, setLoadedMarket] = useState<{
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
  }>({ instrumentId: "BINANCE:BTC-USDT-PERP", timeframe: "1m" });
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [bars, setBars] = useState<readonly BarRecord[]>([]);
  const [seriesByPlugin, setSeriesByPlugin] = useState<
    Readonly<Record<string, readonly CoreIndicatorPoint[]>>
  >({});
  const [seriesMetaByPlugin, setSeriesMetaByPlugin] = useState<
    Readonly<Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>>
  >({});
  const [latestDerivatives, setLatestDerivatives] = useState<
    Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>
  >({});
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
  const [overlays, setOverlays] = useState<readonly ChartOverlay[]>([]);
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
  const [audits, setAudits] = useState<readonly AuditRecord[]>([]);
  const [inspectedSnapshot, setInspectedSnapshot] = useState<EvidenceSnapshot | null>(null);

  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 768 : false,
  );
  const [dockviewEpoch, setDockviewEpoch] = useState<number>(0);
  const prevMobileRef = useRef<boolean>(isMobile);
  const dockviewApiRef = useRef<DockviewApi | null>(null);
  const extraChartSeqRef = useRef<number>(1);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const [mobileTab, setMobileTab] = useState<MobileTabId>("chart");

  const [rightInspectorTab, setRightInspectorTab] = useState<RightInspectorTab | null>(null);
  const [bottomConsoleTab, setBottomConsoleTab] = useState<BottomConsoleTab | null>(null);
  const [focusedPluginId, setFocusedPluginId] = useState<string | null>(null);
  const [settingsMenuOpen, setSettingsMenuOpen] = useState<boolean>(false);
  const [chartPanelCount, setChartPanelCount] = useState<number>(1);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const marketRequestSeqRef = useRef<number>(0);
  const bootstrappedRef = useRef<boolean>(false);
  const bootstrappedClientRef = useRef<TalariaGatewayClient | null>(null);
  const loadedMarketRef = useRef<{ instrumentId: string; timeframe: Timeframe } | null>(null);
  const loadingRef = useRef<boolean>(loading);
  loadingRef.current = loading;
  const loadingMoreHistoryRef = useRef<boolean>(false);
  const barsRef = useRef<readonly BarRecord[]>([]);
  barsRef.current = bars;
  const historyComputeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (historyComputeTimerRef.current !== null) {
        clearTimeout(historyComputeTimerRef.current);
        historyComputeTimerRef.current = null;
      }
    };
  }, []);

  const scheduleChartStateRefresh = useCallback(
    (
      targetInstrumentId: string,
      targetTimeframe: Timeframe,
      estimatedBarCount: number,
      reqSeq: number,
    ) => {
      if (historyComputeTimerRef.current !== null) {
        clearTimeout(historyComputeTimerRef.current);
      }
      historyComputeTimerRef.current = setTimeout(() => {
        historyComputeTimerRef.current = null;
        if (reqSeq !== marketRequestSeqRef.current) {
          return;
        }
        const computeLimit = Math.min(
          Math.max(barsRef.current.length, estimatedBarCount, INITIAL_CHART_BARS),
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
            if (reqSeq !== marketRequestSeqRef.current) {
              return;
            }
            setSeriesByPlugin(chartState.seriesByPlugin);
            setSeriesMetaByPlugin(chartState.seriesMetaByPlugin ?? {});
            setOverlays(mergeOverlays(overlayList, chartState.overlays));
          })
          .catch(() => {});
      }, 250);
    },
    [gatewayClient],
  );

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
      const nextMobile = window.innerWidth < 768;
      if (prevMobileRef.current && !nextMobile) {
        setDockviewEpoch((n) => n + 1);
      }
      prevMobileRef.current = nextMobile;
      setIsMobile(nextMobile);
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

  const refreshAll = useCallback(async () => {
    const reqSeq = ++marketRequestSeqRef.current;
    const targetInstrumentId = instrumentId;
    const targetTimeframe = timeframe;
    if (historyComputeTimerRef.current !== null) {
      clearTimeout(historyComputeTimerRef.current);
      historyComputeTimerRef.current = null;
    }
    loadingMoreHistoryRef.current = false;
    setLoadingMoreHistory(false);
    setHasMoreHistory(true);
    setLoading(true);
    setErrorBanner(null);
    void gatewayClient
      .setFocusedStreams?.([{ instrumentId: targetInstrumentId, timeframe: targetTimeframe }])
      ?.catch(() => {});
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
        gatewayClient.queryBars(targetInstrumentId, targetTimeframe, cutoffTs, 200),
        gatewayClient.computeChartState(targetInstrumentId, targetTimeframe, cutoffTs, 200),
        gatewayClient.listPlugins(),
        gatewayClient.listOverlays(targetInstrumentId, targetTimeframe),
        gatewayClient.listDrafts(undefined, "PENDING_REVIEW"),
        gatewayClient.listAlertRules(targetInstrumentId),
        gatewayClient.listAlertTriggers(50),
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
      if (reqSeq !== marketRequestSeqRef.current) {
        return;
      }

      setVenues(venueList);
      setVenueCapabilities(venueCapabilityList);
      setInstruments(instrumentList);
      if (
        instrumentList.length > 0 &&
        !instrumentList.some((item) => item.instrumentId === targetInstrumentId)
      ) {
        setInstrumentId(instrumentList[0]!.instrumentId);
      }
      setBars(barsView.bars);
      setLoadedMarket({
        instrumentId: targetInstrumentId,
        timeframe: targetTimeframe,
      });
      const mergedDerivs: Partial<Record<DerivativeKind, DerivativeRecord>> = {};
      for (const rec of barsView.derivatives) {
        const prev = mergedDerivs[rec.kind];
        if (!prev || rec.tsEvent >= prev.tsEvent) {
          mergedDerivs[rec.kind] = rec;
        }
      }
      Object.assign(mergedDerivs, latestDerivMap);
      setLatestDerivatives(mergedDerivs);
      setLatestOrderBook(microState.latestOrderBook);
      setRecentLiquidations(microState.recentLiquidations);
      setMicrostructureCoverage(microState.coverage);
      setPinnedCollectors(pinnedState.instrumentIds);
      setSeriesByPlugin(chartState.seriesByPlugin);
      setSeriesMetaByPlugin(chartState.seriesMetaByPlugin ?? {});
      setOverlays(mergeOverlays(overlayList, chartState.overlays));
      setPlugins(pluginList);
      setDrafts(draftList);
      setAlerts(alertList);
      setTriggers(triggerList);
      setAudits(auditList);
      setSystemMode(sysState.mode);
      setFeedStatuses(feedStatusList);
      knownDownloadJobIdsRef.current = new Set(downloadJobList.map((j) => j.jobId));
      setDownloadJobs(downloadJobList);
      setLocalDatasets(localDatasetList);
      setViewingCacheStats(viewingCacheStatsRes);
      bootstrappedRef.current = true;
      loadedMarketRef.current = {
        instrumentId: targetInstrumentId,
        timeframe: targetTimeframe,
      };
      void gatewayClient
        .setFocusedStreams?.([{ instrumentId: targetInstrumentId, timeframe: targetTimeframe }])
        ?.catch(() => {});
    } catch (error) {
      if (reqSeq === marketRequestSeqRef.current) {
        setErrorBanner(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (reqSeq === marketRequestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [gatewayClient, instrumentId, timeframe]);

  const refreshMarket = useCallback(
    async (
      targetInstrumentId: string,
      targetTimeframe: Timeframe,
      instrumentChanged: boolean,
    ) => {
      const reqSeq = ++marketRequestSeqRef.current;
      if (historyComputeTimerRef.current !== null) {
        clearTimeout(historyComputeTimerRef.current);
        historyComputeTimerRef.current = null;
      }
      loadingMoreHistoryRef.current = false;
      setLoadingMoreHistory(false);
      setHasMoreHistory(true);
      if (instrumentChanged) {
        setLatestDerivatives({});
        setLatestOrderBook(null);
        setRecentLiquidations([]);
        setMicrostructureCoverage(null);
      }
      setLoading(true);
      setErrorBanner(null);
      void gatewayClient
        .setFocusedStreams?.([{ instrumentId: targetInstrumentId, timeframe: targetTimeframe }])
        ?.catch(() => {});

      const cutoffTs = Date.now();
      const barsPromise = gatewayClient.queryBars(
        targetInstrumentId,
        targetTimeframe,
        cutoffTs,
        INITIAL_CHART_BARS,
      );
      const secondaryPromise = Promise.all([
        gatewayClient.computeChartState(
          targetInstrumentId,
          targetTimeframe,
          cutoffTs,
          INITIAL_CHART_BARS,
        ),
        gatewayClient.listOverlays(targetInstrumentId, targetTimeframe),
        instrumentChanged
          ? gatewayClient.listAlertRules(targetInstrumentId)
          : Promise.resolve(null),
        instrumentChanged && gatewayClient.getLatestDerivatives
          ? gatewayClient.getLatestDerivatives(targetInstrumentId).catch(() => ({}))
          : Promise.resolve(null),
        instrumentChanged && gatewayClient.getMicrostructureState
          ? gatewayClient.getMicrostructureState(targetInstrumentId, 50).catch(() => ({
              instrumentId: targetInstrumentId,
              latestOrderBook: null,
              recentLiquidations: [] as readonly LiquidationRecord[],
              coverage: null,
            }))
          : Promise.resolve(null),
        gatewayClient.getFeedStatuses
          ? gatewayClient.getFeedStatuses().catch(() => [] as readonly FeedStreamStatus[])
          : Promise.resolve(null),
      ]);

      try {
        const barsView = await barsPromise;
        if (reqSeq !== marketRequestSeqRef.current) {
          return;
        }
        setBars(barsView.bars);
        setLoadedMarket({
          instrumentId: targetInstrumentId,
          timeframe: targetTimeframe,
        });
        setSeriesByPlugin({});
        setOverlays([]);
        loadedMarketRef.current = {
          instrumentId: targetInstrumentId,
          timeframe: targetTimeframe,
        };
        setLoading(false);

        if (instrumentChanged) {
          const mergedDerivs: Partial<Record<DerivativeKind, DerivativeRecord>> = {};
          for (const rec of barsView.derivatives) {
            const prev = mergedDerivs[rec.kind];
            if (!prev || rec.tsEvent >= prev.tsEvent) {
              mergedDerivs[rec.kind] = rec;
            }
          }
          setLatestDerivatives((prev) => ({ ...mergedDerivs, ...prev }));
        }
      } catch (error) {
        if (reqSeq === marketRequestSeqRef.current) {
          setErrorBanner(error instanceof Error ? error.message : String(error));
          setLoading(false);
        }
        void secondaryPromise.catch(() => {});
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
        if (reqSeq !== marketRequestSeqRef.current) {
          return;
        }
        setSeriesByPlugin(chartState.seriesByPlugin);
        setSeriesMetaByPlugin(chartState.seriesMetaByPlugin ?? {});
        setOverlays(mergeOverlays(overlayList, chartState.overlays));
        if (alertList !== null) {
          setAlerts(alertList);
        }
        if (latestDerivMap !== null) {
          setLatestDerivatives((prev) => ({ ...prev, ...latestDerivMap }));
        }
        if (microState !== null) {
          setLatestOrderBook(microState.latestOrderBook);
          setRecentLiquidations(microState.recentLiquidations);
          setMicrostructureCoverage(microState.coverage);
        }
        if (feedStatusList !== null) {
          setFeedStatuses(feedStatusList);
        }
      } catch (error) {
        if (reqSeq === marketRequestSeqRef.current) {
          setErrorBanner(error instanceof Error ? error.message : String(error));
        }
      }
    },
    [gatewayClient],
  );

  useEffect(() => {
    if (bootstrappedClientRef.current !== gatewayClient) {
      bootstrappedClientRef.current = gatewayClient;
      bootstrappedRef.current = false;
      loadedMarketRef.current = null;
    }
    if (!bootstrappedRef.current) {
      void refreshAll();
      return;
    }
    const prevLoaded = loadedMarketRef.current;
    if (
      !prevLoaded ||
      prevLoaded.instrumentId !== instrumentId ||
      prevLoaded.timeframe !== timeframe
    ) {
      const instrumentChanged = prevLoaded?.instrumentId !== instrumentId;
      void refreshMarket(instrumentId, timeframe, instrumentChanged);
    }
  }, [gatewayClient, instrumentId, refreshAll, refreshMarket, timeframe]);

  useEffect(() => {
    const unsubscribe = gatewayClient.subscribeEvents(
      (event: CoreEvent) => {
        if (event.type === "market.tick") {
          const loaded = loadedMarketRef.current;
          if (
            loaded?.instrumentId === instrumentId &&
            loaded?.timeframe === timeframe &&
            event.tick.instrumentId === instrumentId &&
            event.tick.timeframe === timeframe &&
            event.tick.bar.instrumentId === instrumentId &&
            event.tick.bar.timeframe === timeframe
          ) {
            setBars((prev) => {
              const idx = prev.findIndex((b) => b.tsEvent === event.tick.bar.tsEvent);
              if (idx >= 0) {
                const next = [...prev];
                next[idx] = event.tick.bar;
                return next;
              }
              return [...prev, event.tick.bar];
            });
          }
        } else if (event.type === "market.bars_backfilled") {
          const loaded = loadedMarketRef.current;
          if (
            loaded?.instrumentId === event.instrumentId &&
            loaded?.timeframe === event.timeframe &&
            event.instrumentId === instrumentId &&
            event.timeframe === timeframe &&
            event.bars.length > 0
          ) {
            const validBars = event.bars.filter(
              (b) => b.instrumentId === instrumentId && b.timeframe === timeframe,
            );
            if (validBars.length > 0) {
              const reqSeq = marketRequestSeqRef.current;
              const estimatedCount = barsRef.current.length + validBars.length;
              setBars((prev) => {
                const byTs = new Map<number, BarRecord>();
                for (const b of prev) {
                  byTs.set(b.tsEvent, b);
                }
                for (const b of validBars) {
                  const existing = byTs.get(b.tsEvent);
                  if (!existing || (b.revision ?? 1) >= (existing.revision ?? 1)) {
                    byTs.set(b.tsEvent, b);
                  }
                }
                return Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
              });
              scheduleChartStateRefresh(event.instrumentId, event.timeframe, estimatedCount, reqSeq);
            }
          }
        } else if (event.type === "market.derivative") {
          if (event.record.instrumentId === instrumentId) {
            setLatestDerivatives((prev) => {
              const existing = prev[event.record.kind];
              if (!existing || event.record.tsEvent >= existing.tsEvent) {
                return { ...prev, [event.record.kind]: event.record };
              }
              return prev;
            });
          }
        } else if (event.type === "market.liquidation") {
          if (event.record.instrumentId === instrumentId) {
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
          if (event.record.instrumentId === instrumentId) {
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
          if (event.instrumentId === instrumentId && event.timeframe === timeframe) {
            setSeriesByPlugin((prev) => ({
              ...prev,
              [event.pluginId]: event.series,
            }));
            if (event.seriesMeta) {
              setSeriesMetaByPlugin((prev) => ({
                ...prev,
                [event.pluginId]: event.seriesMeta!,
              }));
            }
            setOverlays((prev) => {
              const others = prev.filter(
                (o) => !(o.source === "DETERMINISTIC" && o.pluginId === event.pluginId),
              );
              return mergeOverlays(others, event.overlays);
            });
          }
        } else if (event.type === "overlay.updated") {
          if (event.overlay.instrumentId === instrumentId) {
            void gatewayClient
              .listOverlays(instrumentId, timeframe)
              .then(setOverlays)
              .catch(() => {});
          }
        } else if (event.type === "alert.triggered") {
          setTriggers((prev) => [event.trigger, ...prev].slice(0, 50));
        } else if (event.type === "system.mode_changed") {
          setSystemMode(event.nextMode);
        }
      },
      (status) => setWsStatus(status),
    );
    return unsubscribe;
  }, [gatewayClient, instrumentId, refreshLocalDatasets, scheduleChartStateRefresh, timeframe]);

  const filteredOverlays = useMemo(() => {
    const allowedKinds = new Set(
      activeKindGroups.flatMap((group) => OVERLAY_KIND_GROUP_MAP[group]),
    );
    return overlays.filter(
      (ov) => ov.active && activeSources.includes(ov.source) && allowedKinds.has(ov.kind),
    );
  }, [overlays, activeSources, activeKindGroups]);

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

  useEffect(() => {
    const api = dockviewApiRef.current;
    if (!api) return;
    for (const panel of api.panels) {
      if (panel.id === "chart") {
        panel.api.setTitle(messages.panelChart);
      } else if (panel.id === "plugins-overlays") {
        panel.api.setTitle(messages.panelPluginsOverlays);
      } else if (panel.id === "alerts-audit") {
        panel.api.setTitle(messages.panelAlertsAudit);
      } else if (panel.id === "draft-inbox") {
        panel.api.setTitle(messages.panelDraftInbox);
      } else {
        const extraMatch = /^chart-(\d+)$/.exec(panel.id);
        if (extraMatch) {
          panel.api.setTitle(messages.panelChartExtra(Number(extraMatch[1])));
        }
      }
    }
  }, [messages]);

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
        const [pluginList, chartState, overlayList, auditList] = await Promise.all([
          gatewayClient.listPlugins(),
          gatewayClient.computeChartState(instrumentId, timeframe, Date.now(), 200),
          gatewayClient.listOverlays(instrumentId, timeframe),
          gatewayClient.listAuditRecords(20),
        ]);
        setPlugins(pluginList);
        setSeriesByPlugin(chartState.seriesByPlugin);
        setSeriesMetaByPlugin(chartState.seriesMetaByPlugin ?? {});
        setOverlays(mergeOverlays(overlayList, chartState.overlays));
        setAudits(auditList);
      });
    },
    [gatewayClient, instrumentId, runMutation, timeframe],
  );

  const addHumanKeyLevel = useCallback(
    async (title: string, price: DecimalStr) => {
      await runMutation(async () => {
        const nowTs = Date.now();
        const startTs = bars[0]?.tsEvent ?? nowTs;
        const overlay: ChartOverlay = {
          overlayId: `ov-human-${nowTs}-${Math.random().toString(36).slice(2, 8)}`,
          instrumentId,
          timeframe,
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
        const [overlayList, auditList] = await Promise.all([
          gatewayClient.listOverlays(instrumentId, timeframe),
          gatewayClient.listAuditRecords(20),
        ]);
        setOverlays((prev) => mergeOverlays(overlayList, prev.filter((o) => o.source === "DETERMINISTIC")));
        setAudits(auditList);
      });
    },
    [bars, gatewayClient, instrumentId, runMutation, timeframe],
  );

  const editOverlayAsHuman = useCallback(
    async (overlayId: string, title: string, price?: DecimalStr) => {
      await runMutation(async () => {
        const existing = overlays.find((o) => o.overlayId === overlayId);
        const patch = {
          title,
          ...(price && existing?.geometry.kind === "key_level"
            ? { geometry: { ...existing.geometry, price } }
            : {}),
        };
        await gatewayClient.editOverlayAsHuman(overlayId, patch);
        const [overlayList, auditList] = await Promise.all([
          gatewayClient.listOverlays(instrumentId, timeframe),
          gatewayClient.listAuditRecords(20),
        ]);
        setOverlays(overlayList);
        setAudits(auditList);
      });
    },
    [gatewayClient, instrumentId, overlays, runMutation, timeframe],
  );

  const reviewDraft = useCallback(
    async (draftId: string, decision: "APPROVED" | "REJECTED") => {
      await runMutation(async () => {
        await gatewayClient.reviewDraft(draftId, decision);
        const [draftList, overlayList, auditList] = await Promise.all([
          gatewayClient.listDrafts(undefined, "PENDING_REVIEW"),
          gatewayClient.listOverlays(instrumentId, timeframe),
          gatewayClient.listAuditRecords(20),
        ]);
        setDrafts(draftList);
        setOverlays(overlayList);
        setAudits(auditList);
      });
    },
    [gatewayClient, instrumentId, runMutation, timeframe],
  );

  const createAlertRule = useCallback(
    async (input: {
      readonly name: string;
      readonly kind: "price_cross_above" | "price_cross_below" | "overlay_touch";
      readonly value: string;
    }) => {
      await runMutation(async () => {
        const nowTs = Date.now();
        const condition: AlertRule["condition"] =
          input.kind === "overlay_touch"
            ? { kind: "overlay_touch", overlayId: input.value }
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
    async (snapshotId: string) => {
      await runMutation(async () => {
        const snapshot = await gatewayClient.getSnapshot(snapshotId);
        setInspectedSnapshot(snapshot);
      });
    },
    [gatewayClient, runMutation],
  );

  const clearInspectedSnapshot = useCallback(() => {
    setInspectedSnapshot(null);
  }, []);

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

  const activeInstrument = useMemo(
    () => instruments.find((i) => i.instrumentId === instrumentId) ?? null,
    [instruments, instrumentId],
  );

  const activeVenue = useMemo(() => {
    if (activeInstrument?.venue) return activeInstrument.venue;
    if (instrumentId.includes(":")) {
      return instrumentId.split(":")[0]!.toLowerCase();
    }
    return venues.find((v) => v.status === "ACTIVE")?.venue ?? "binance";
  }, [activeInstrument, instrumentId, venues]);

  const activeVenueShortLabel = useMemo(() => {
    return (
      venues.find((v) => v.venue === activeVenue)?.shortName ??
      (activeVenue === "okx" ? "OKX" : "Binance")
    );
  }, [venues, activeVenue]);

  const activeContractType: ContractType = useMemo(() => {
    if (activeInstrument) return activeInstrument.contractType;
    return instrumentId.endsWith("-SPOT") ? "spot" : "perpetual";
  }, [activeInstrument, instrumentId]);

  const activePairLabel = useMemo(() => {
    if (activeInstrument) {
      return `${activeInstrument.baseAsset}/${activeInstrument.quoteAsset}`;
    }
    return instrumentId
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

  const selectInstrumentFromVenue = useCallback(
    async (venue: string, nextInstrumentId: string) => {
      await runMutation(async () => {
        const selected = await gatewayClient.selectVenueInstrument(venue, nextInstrumentId);
        const [instrumentList, auditList] = await Promise.all([
          gatewayClient.listInstruments(),
          gatewayClient.listAuditRecords(20),
        ]);
        setInstruments(instrumentList);
        setAudits(auditList);
        setInstrumentId(selected.instrumentId);
      });
    },
    [gatewayClient, runMutation],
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

  const loadMoreHistory = useCallback(
    async (explicitBeforeTs?: number) => {
      if (loadingRef.current || loadingMoreHistoryRef.current || !hasMoreHistory) {
        return;
      }
      const currentBars = barsRef.current;
      const oldestTs = explicitBeforeTs ?? currentBars[0]?.tsEvent;
      if (oldestTs === undefined) {
        return;
      }
      const reqSeq = marketRequestSeqRef.current;
      const targetInstrumentId = instrumentId;
      const targetTimeframe = timeframe;
      loadingMoreHistoryRef.current = true;
      setLoadingMoreHistory(true);
      try {
        const olderView = await gatewayClient.queryBars(
          targetInstrumentId,
          targetTimeframe,
          Date.now(),
          HISTORY_PAGE_BARS,
          false,
          oldestTs,
        );
        if (reqSeq !== marketRequestSeqRef.current) {
          return;
        }
        const olderBars = olderView.bars.filter((b) => b.tsEvent < oldestTs);
        if (olderBars.length === 0) {
          setHasMoreHistory(false);
          return;
        }

        let mergedCount = currentBars.length + olderBars.length;
        setBars((prev) => {
          const byTs = new Map<number, BarRecord>();
          for (const b of olderBars) {
            byTs.set(b.tsEvent, b);
          }
          for (const b of prev) {
            byTs.set(b.tsEvent, b);
          }
          const merged = Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
          mergedCount = merged.length;
          return merged;
        });

        scheduleChartStateRefresh(targetInstrumentId, targetTimeframe, mergedCount, reqSeq);
      } catch (error) {
        if (reqSeq === marketRequestSeqRef.current) {
          setErrorBanner(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (reqSeq === marketRequestSeqRef.current) {
          loadingMoreHistoryRef.current = false;
          setLoadingMoreHistory(false);
        }
      }
    },
    [gatewayClient, hasMoreHistory, instrumentId, scheduleChartStateRefresh, timeframe],
  );

  const openRightInspector = useCallback(
    (tab: RightInspectorTab, focusPluginId?: string) => {
      setRightInspectorTab(tab);
      setFocusedPluginId(focusPluginId ?? null);
    },
    [],
  );

  const toggleRightInspector = useCallback((tab: RightInspectorTab) => {
    setRightInspectorTab((prev) => (prev === tab ? null : tab));
    setFocusedPluginId(null);
  }, []);

  const openBottomConsole = useCallback((tab: BottomConsoleTab) => {
    setBottomConsoleTab(tab);
  }, []);

  const toggleBottomConsole = useCallback((tab: BottomConsoleTab) => {
    setBottomConsoleTab((prev) => (prev === tab ? null : tab));
  }, []);

  const contextValue: WorkbenchContextValue = {
    instrumentId,
    activeInstrument,
    activeVenue,
    timeframe,
    venues,
    venueCapabilities,
    instruments,
    theme,
    locale,
    messages,
    wsStatus,
    systemMode,
    keepDaemonOnClose,
    loading,
    loadingMoreHistory,
    hasMoreHistory,
    loadedMarket,
    errorBanner,
    bars,
    seriesByPlugin,
    seriesMetaByPlugin,
    latestDerivatives,
    latestOrderBook,
    recentLiquidations,
    microstructureCoverage,
    pinnedCollectors,
    feedStatuses,
    downloadJobs,
    localDatasets,
    viewingCacheStats,
    overlays,
    filteredOverlays,
    activeSources,
    activeKindGroups,
    plugins,
    drafts,
    alerts,
    triggers,
    audits,
    inspectedSnapshot,
    rightInspectorTab,
    bottomConsoleTab,
    focusedPluginId,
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
    inspectSnapshot,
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
  };

  const handleDockviewReady = useCallback((event: DockviewReadyEvent) => {
    const api = event.api;
    dockviewApiRef.current = api;
    api.onDidAddPanel(() => {
      setChartPanelCount(api.panels.length);
    });
    api.onDidRemovePanel(() => {
      setChartPanelCount(api.panels.length);
    });
    if (api.panels.length > 0) {
      setChartPanelCount(api.panels.length);
      return;
    }

    const t = messagesRef.current;
    api.addPanel({
      id: "chart",
      component: "chart",
      title: t.panelChart,
    });
    setChartPanelCount(api.panels.length);
  }, []);

  const addExtraChartPane = useCallback(() => {
    const api = dockviewApiRef.current;
    if (!api) return;
    extraChartSeqRef.current += 1;
    const seq = extraChartSeqRef.current;
    api.addPanel({
      id: `chart-${seq}`,
      component: "chart",
      title: messagesRef.current.panelChartExtra(seq),
      position: { referencePanel: "chart", direction: "within" },
    });
  }, []);

  const pendingDraftCount = drafts.filter((d) => d.status === "PENDING_REVIEW").length;
  const activeAlertCount = alerts.filter((a) => a.enabled).length;
  const activeDownloadCount = downloadJobs.filter(
    (j) => j.state === "RUNNING" || j.state === "QUEUED",
  ).length;
  const enabledPluginCount = plugins.filter((p) => p.config?.enabled ?? true).length;
  const liveHeaderPrice = formatDisplayPrice(
    latestDerivatives.mark_price?.value ?? bars[bars.length - 1]?.close,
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
            <button
              type="button"
              className="instrument-picker-trigger"
              data-testid="instrument-picker-trigger"
              title={instrumentId}
              aria-label={messages.venuePickerAria}
              onClick={() => setPickerOpen(true)}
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
              <button
                type="button"
                className="btn-icon header-add-chart-btn"
                aria-label={messages.addChart}
                title={messages.addChart}
                onClick={addExtraChartPane}
              >
                <Plus size={14} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="header-status">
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

            <button
              type="button"
              className="btn-icon header-theme-btn"
              aria-label={theme === "dark" ? messages.lightMode : messages.darkMode}
              title={theme === "dark" ? messages.lightMode : messages.darkMode}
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
                title={messages.settingsBtnAria}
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

            {systemMode !== "LATCHED_STOP" && (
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

        <main className="workbench-main">
          {isMobile ? (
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
                {mobileTab === "alerts-audit" && <AlertsAuditPanel />}
              </div>
            </div>
          ) : (
            <div className="workbench-desktop-layout">
              <div className="workbench-center-col">
                <div className="workbench-upper-row">
                  <div
                    className={
                      chartPanelCount <= 1
                        ? "workbench-chart-stage dockview-single-chart"
                        : "workbench-chart-stage"
                    }
                  >
                    <DockviewReact
                      key={dockviewEpoch}
                      className="workbench-dockview"
                      theme={theme === "dark" ? themeDark : themeLight}
                      components={PANEL_COMPONENTS}
                      onReady={handleDockviewReady}
                    />
                  </div>

                  {rightInspectorTab !== null && (
                    <aside
                      className="right-inspector-drawer"
                      data-testid="right-inspector-drawer"
                    >
                      <div className="inspector-tabs-header">
                        <div className="inspector-header-title">
                          <strong>
                            {rightInspectorTab === "plugins"
                              ? messages.pluginsTitle
                              : rightInspectorTab === "overlays"
                                ? messages.overlaysTitle
                                : rightInspectorTab === "drafts"
                                  ? messages.draftInboxTitle
                                  : messages.orderBookDepthTitle}
                          </strong>
                          <span className="muted-count">
                            {rightInspectorTab === "plugins"
                              ? messages.pluginsLoadedCount(plugins.length)
                              : rightInspectorTab === "overlays"
                                ? messages.overlaysShownCount(
                                    filteredOverlays.length,
                                    overlays.length,
                                  )
                                : rightInspectorTab === "drafts"
                                  ? messages.pendingDraftsCount(pendingDraftCount)
                                  : instrumentId}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn-icon-xs"
                          data-testid="close-right-inspector"
                          aria-label={messages.closeInspectorAria}
                          title={messages.closeInspectorAria}
                          onClick={() => {
                            setRightInspectorTab(null);
                            setFocusedPluginId(null);
                          }}
                        >
                          <PanelRightClose size={14} aria-hidden="true" />
                        </button>
                      </div>

                      <div className="inspector-drawer-body">
                        {rightInspectorTab === "plugins" && (
                          <PluginsOverlaysPanel section="plugins" compactHeader />
                        )}
                        {rightInspectorTab === "overlays" && (
                          <PluginsOverlaysPanel section="overlays" compactHeader />
                        )}
                        {rightInspectorTab === "drafts" && (
                          <ProposalDraftInboxPanel compactHeader />
                        )}
                        {rightInspectorTab === "orderbook" && (
                          <PerpMicrostructurePanel compactHeader />
                        )}
                      </div>
                    </aside>
                  )}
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
                  className={`right-rail-btn ${rightInspectorTab === "plugins" ? "is-active" : ""}`}
                  data-testid="right-rail-plugins"
                  aria-label={messages.pluginsTitle}
                  title={messages.pluginsTitle}
                  onClick={() => toggleRightInspector("plugins")}
                >
                  <SlidersHorizontal size={16} aria-hidden="true" />
                  <span className="rail-label">{messages.inspectorPluginsTab}</span>
                </button>
                <button
                  type="button"
                  className={`right-rail-btn ${rightInspectorTab === "overlays" ? "is-active" : ""}`}
                  data-testid="right-rail-overlays"
                  aria-label={messages.overlaysTitle}
                  title={messages.overlaysTitle}
                  onClick={() => toggleRightInspector("overlays")}
                >
                  <Layers size={16} aria-hidden="true" />
                  <span className="rail-label">{messages.inspectorOverlaysTab}</span>
                </button>
                <button
                  type="button"
                  className={`right-rail-btn ${rightInspectorTab === "drafts" ? "is-active" : ""}`}
                  data-testid="right-rail-drafts"
                  aria-label={messages.panelDraftInbox}
                  title={messages.panelDraftInbox}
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
                  className={`right-rail-btn ${rightInspectorTab === "orderbook" ? "is-active" : ""}`}
                  data-testid="right-rail-orderbook"
                  aria-label={messages.orderBookDepthTitle}
                  title={messages.orderBookDepthTitle}
                  onClick={() => toggleRightInspector("orderbook")}
                >
                  <BookOpen size={16} aria-hidden="true" />
                  <span className="rail-label">{messages.inspectorOrderBookTab}</span>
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
            <span className="statusbar-meta mono-small">{instrumentId}</span>
            {activeInstrument && (
              <span className="statusbar-meta mono-small">
                tick {activeInstrument.priceTick}
              </span>
            )}
            <span className="statusbar-meta">
              {enabledPluginCount}/{plugins.length} {messages.railPlugins} ·{" "}
              {filteredOverlays.length} {messages.railOverlays}
            </span>
          </div>
        </footer>

        <InstrumentPickerModal
          open={pickerOpen}
          onClose={() => setPickerOpen(false)}
          onOpenDownloadForInstrument={(inst) => openDownloadsModal(inst)}
        />
        <DataDownloadsModal
          open={downloadsOpen}
          onClose={() => setDownloadsOpen(false)}
          preselectedInstrument={downloadPreselectInstrument}
        />
      </div>
    </WorkbenchContext.Provider>
  );
}
