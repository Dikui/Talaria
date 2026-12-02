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
  OUTPUT_SOURCES,
  TIMEFRAMES,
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
import { PluginsOverlaysPanel } from "./components/PluginsOverlaysPanel.js";
import { ProposalDraftInboxPanel } from "./components/ProposalDraftInboxPanel.js";
import {
  OVERLAY_KIND_GROUP_MAP,
  WorkbenchContext,
  type OverlayKindFilterGroup,
  type WorkbenchContextValue,
  type WorkbenchTheme,
} from "./context/WorkbenchContext.js";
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

const HEADER_QUICK_TIMEFRAMES: readonly Timeframe[] = ["1m", "15m", "1h", "4h", "1d"];
const ALL_KIND_GROUPS: readonly OverlayKindFilterGroup[] = [
  "KEY_LEVEL",
  "MARKET_STRUCTURE",
  "TRENDLINE",
  "CHANNEL",
  "ANNOTATION",
];

type MobileTabId = "chart" | "plugins-overlays" | "draft-inbox" | "alerts-audit";

const PANEL_COMPONENTS: Record<string, React.FunctionComponent<IDockviewPanelProps>> = {
  chart: ChartPane,
  "plugins-overlays": PluginsOverlaysPanel,
  "draft-inbox": ProposalDraftInboxPanel,
  "alerts-audit": AlertsAuditPanel,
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
    setLoading(true);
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
        gatewayClient.queryBars(instrumentId, timeframe, cutoffTs, 200),
        gatewayClient.computeChartState(instrumentId, timeframe, cutoffTs, 200),
        gatewayClient.listPlugins(),
        gatewayClient.listOverlays(instrumentId, timeframe),
        gatewayClient.listDrafts(undefined, "PENDING_REVIEW"),
        gatewayClient.listAlertRules(instrumentId),
        gatewayClient.listAlertTriggers(50),
        gatewayClient.listAuditRecords(20),
        gatewayClient.getSystemState(),
        gatewayClient.getLatestDerivatives
          ? gatewayClient.getLatestDerivatives(instrumentId).catch(() => ({}))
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
          ? gatewayClient.getMicrostructureState(instrumentId, 50).catch(() => ({
              instrumentId,
              latestOrderBook: null,
              recentLiquidations: [],
              coverage: null,
            }))
          : Promise.resolve({
              instrumentId,
              latestOrderBook: null,
              recentLiquidations: [] as readonly LiquidationRecord[],
              coverage: null,
            }),
        gatewayClient.listPinnedCollectors
          ? gatewayClient.listPinnedCollectors().catch(() => ({ instrumentIds: [] }))
          : Promise.resolve({ instrumentIds: [] as readonly string[] }),
      ]);

      setVenues(venueList);
      setVenueCapabilities(venueCapabilityList);
      setInstruments(instrumentList);
      if (
        instrumentList.length > 0 &&
        !instrumentList.some((item) => item.instrumentId === instrumentId)
      ) {
        setInstrumentId(instrumentList[0]!.instrumentId);
      }
      setBars(barsView.bars);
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
    } catch (error) {
      setErrorBanner(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [gatewayClient, instrumentId, timeframe]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    void gatewayClient.setFocusedStreams?.([{ instrumentId, timeframe }])?.catch(() => {});
  }, [gatewayClient, instrumentId, timeframe]);

  useEffect(() => {
    const unsubscribe = gatewayClient.subscribeEvents(
      (event: CoreEvent) => {
        if (event.type === "market.tick") {
          if (
            event.tick.instrumentId === instrumentId &&
            event.tick.timeframe === timeframe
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
  }, [gatewayClient, instrumentId, refreshLocalDatasets, timeframe]);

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
  };

  const handleDockviewReady = useCallback((event: DockviewReadyEvent) => {
    const api = event.api;
    dockviewApiRef.current = api;
    if (api.panels.length > 0) return;

    const t = messagesRef.current;
    api.addPanel({
      id: "chart",
      component: "chart",
      title: t.panelChart,
    });
    api.addPanel({
      id: "plugins-overlays",
      component: "plugins-overlays",
      title: t.panelPluginsOverlays,
      position: { referencePanel: "chart", direction: "right" },
    });
    api.addPanel({
      id: "alerts-audit",
      component: "alerts-audit",
      title: t.panelAlertsAudit,
      position: { referencePanel: "chart", direction: "below" },
    });
    api.addPanel({
      id: "draft-inbox",
      component: "draft-inbox",
      title: t.panelDraftInbox,
      position: { referencePanel: "plugins-overlays", direction: "below" },
    });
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
            <span className="brand-sub">{messages.brandSub}</span>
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
              <span className="picker-trigger-venue">{activeVenueShortLabel}</span>
              <span className="picker-trigger-divider" aria-hidden="true">|</span>
              <span className="picker-trigger-instrument">{activePairLabel}</span>
              <span className={`trigger-contract-tag contract-${activeContractType}`}>
                {messages.contractTypes[activeContractType]}
              </span>
              <span className="picker-trigger-caret" aria-hidden="true">▾</span>
            </button>

            <div className="timeframe-group" role="group" aria-label={messages.timeframeAria}>
              {HEADER_QUICK_TIMEFRAMES.map((tf) => (
                <button
                  key={tf}
                  type="button"
                  className={`tf-btn ${timeframe === tf ? "is-active" : ""}`}
                  title={messages.timeframeTooltip(tf)}
                  onClick={() => setTimeframe(tf)}
                >
                  {tf}
                </button>
              ))}
            </div>

            <select
              className="compact-input header-tf-select"
              data-testid="timeframe-select"
              aria-label={messages.timeframeSelectAria}
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as Timeframe)}
            >
              {TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
          </div>

          <div className="header-status">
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

            <label className="keep-daemon-toggle">
              <input
                type="checkbox"
                checked={keepDaemonOnClose}
                onChange={() => void toggleKeepDaemonOnClose()}
              />
              <span>{messages.keepDaemon}</span>
            </label>

            {!isMobile && (
              <button
                type="button"
                className="btn-secondary btn-xs header-add-chart-btn"
                onClick={addExtraChartPane}
              >
                {messages.addChart}
              </button>
            )}

            <button
              type="button"
              className="btn-secondary btn-xs header-downloads-btn"
              data-testid="open-downloads-btn"
              onClick={() => openDownloadsModal(activeInstrument ?? undefined)}
            >
              {messages.openDownloadsBtn}
              {downloadJobs.some((j) => j.state === "RUNNING" || j.state === "QUEUED")
                ? ` (${downloadJobs.filter((j) => j.state === "RUNNING" || j.state === "QUEUED").length})`
                : ""}
            </button>

            <button
              type="button"
              className="btn-secondary btn-xs header-theme-btn"
              onClick={toggleTheme}
            >
              {theme === "dark" ? messages.lightMode : messages.darkMode}
            </button>

            {systemMode !== "LATCHED_STOP" && (
              <button
                type="button"
                className="btn-danger-outline btn-xs header-stop-btn"
                onClick={() => void triggerLatchingStop(messages.manualStopReason)}
              >
                {messages.triggerLatchingStop}
              </button>
            )}

            <button
              type="button"
              className="btn-secondary btn-xs header-locale-btn"
              data-testid="locale-toggle"
              aria-label={messages.localeButtonAria}
              onClick={toggleLocale}
            >
              {messages.localeButtonText}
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
            <DockviewReact
              key={dockviewEpoch}
              className="workbench-dockview"
              theme={theme === "dark" ? themeDark : themeLight}
              components={PANEL_COMPONENTS}
              onReady={handleDockviewReady}
            />
          )}
        </main>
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
