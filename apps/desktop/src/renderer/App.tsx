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
  assertDecimalStr,
  type AlertRule,
  type AlertTriggerEvent,
  type AuditRecord,
  type BarRecord,
  type ChartOverlay,
  type CoreEvent,
  type CoreIndicatorPoint,
  type DecimalStr,
  type EvidenceSnapshot,
  type Instrument,
  type OutputSource,
  type ProposalDraft,
  type SystemTradingMode,
  type Timeframe,
} from "@talaria/types";
import { AlertsAuditPanel } from "./components/AlertsAuditPanel.js";
import { ChartPane } from "./components/ChartPane.js";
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

const DEFAULT_INSTRUMENTS = ["BTC-USDT-PERP", "ETH-USDT-PERP"] as const;
const TIMEFRAME_OPTIONS: readonly Timeframe[] = ["1m", "5m", "15m", "1h"];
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

export interface AppProps {
  readonly gatewayClient: TalariaGatewayClient;
  readonly initialKeepDaemonOnClose?: boolean;
}

export function App({ gatewayClient, initialKeepDaemonOnClose = false }: AppProps) {
  const [instrumentId, setInstrumentId] = useState<string>("BTC-USDT-PERP");
  const [timeframe, setTimeframe] = useState<Timeframe>("1m");
  const [instruments, setInstruments] = useState<readonly Instrument[]>([]);
  const [theme, setTheme] = useState<WorkbenchTheme>("dark");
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

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setErrorBanner(null);
    try {
      const cutoffTs = Date.now();
      const [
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
      ] = await Promise.all([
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
      ]);

      setInstruments(instrumentList);
      setBars(barsView.bars);
      setSeriesByPlugin(chartState.seriesByPlugin);
      setOverlays(mergeOverlays(overlayList, chartState.overlays));
      setPlugins(pluginList);
      setDrafts(draftList);
      setAlerts(alertList);
      setTriggers(triggerList);
      setAudits(auditList);
      setSystemMode(sysState.mode);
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
        } else if (event.type === "plugin.evaluated") {
          if (event.instrumentId === instrumentId && event.timeframe === timeframe) {
            setSeriesByPlugin((prev) => ({
              ...prev,
              [event.pluginId]: event.series,
            }));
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
  }, [gatewayClient, instrumentId, timeframe]);

  const filteredOverlays = useMemo(() => {
    const allowedKinds = new Set(
      activeKindGroups.flatMap((group) => OVERLAY_KIND_GROUP_MAP[group]),
    );
    return overlays.filter(
      (ov) => ov.active && activeSources.includes(ov.source) && allowedKinds.has(ov.kind),
    );
  }, [overlays, activeSources, activeKindGroups]);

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

  const instrumentChoices = useMemo(() => {
    const ids = new Set<string>(DEFAULT_INSTRUMENTS);
    for (const inst of instruments) {
      ids.add(inst.instrumentId);
    }
    return Array.from(ids);
  }, [instruments]);

  const contextValue: WorkbenchContextValue = {
    instrumentId,
    timeframe,
    instruments,
    theme,
    wsStatus,
    systemMode,
    keepDaemonOnClose,
    loading,
    errorBanner,
    bars,
    seriesByPlugin,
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
    refreshAll,
  };

  const handleDockviewReady = useCallback((event: DockviewReadyEvent) => {
    const api = event.api;
    dockviewApiRef.current = api;
    if (api.panels.length > 0) return;

    api.addPanel({
      id: "chart",
      component: "chart",
      title: "Chart Pane",
    });
    api.addPanel({
      id: "plugins-overlays",
      component: "plugins-overlays",
      title: "Plugins & Overlays",
      position: { referencePanel: "chart", direction: "right" },
    });
    api.addPanel({
      id: "alerts-audit",
      component: "alerts-audit",
      title: "Alerts & Audit",
      position: { referencePanel: "chart", direction: "below" },
    });
    api.addPanel({
      id: "draft-inbox",
      component: "draft-inbox",
      title: "Proposal Draft Inbox",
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
      title: `Chart Pane ${seq}`,
      position: { referencePanel: "chart", direction: "within" },
    });
  }, []);

  return (
    <WorkbenchContext.Provider value={contextValue}>
      <div className={`workbench-shell theme-${theme}`} data-workbench-theme={theme}>
        <header className="workbench-header">
          <div className="header-brand">
            <span className="brand-mark">TALARIA</span>
            <span className="brand-sub">Deterministic Workbench</span>
          </div>

          <div className="header-controls">
            <label className="header-select-label">
              <span>Instrument</span>
              <select
                aria-label="Instrument switcher"
                value={instrumentId}
                onChange={(e) => setInstrumentId(e.target.value)}
              >
                {instrumentChoices.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </label>

            <div className="timeframe-group" role="group" aria-label="Timeframe switcher">
              {TIMEFRAME_OPTIONS.map((tf) => (
                <button
                  key={tf}
                  type="button"
                  className={`tf-btn ${timeframe === tf ? "is-active" : ""}`}
                  onClick={() => setTimeframe(tf)}
                >
                  {tf}
                </button>
              ))}
            </div>
          </div>

          <div className="header-status">
            <span className={`ws-pill ws-${wsStatus}`}>
              {wsStatus === "connected" ? "WS LIVE" : wsStatus === "connecting" ? "WS CONNECTING" : "HTTP"}
            </span>
            <span
              className={`mode-badge ${systemMode === "LATCHED_STOP" ? "mode-latched" : "mode-normal"}`}
              data-testid="system-mode-badge"
            >
              {systemMode}
            </span>

            <label className="keep-daemon-toggle">
              <input
                type="checkbox"
                checked={keepDaemonOnClose}
                onChange={() => void toggleKeepDaemonOnClose()}
              />
              <span>Keep Daemon</span>
            </label>

            {!isMobile && (
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={addExtraChartPane}
              >
                + Chart
              </button>
            )}

            <button
              type="button"
              className="btn-secondary btn-xs"
              onClick={toggleTheme}
            >
              {theme === "dark" ? "Light Mode" : "Dark Mode"}
            </button>

            {systemMode !== "LATCHED_STOP" && (
              <button
                type="button"
                className="btn-danger-outline btn-xs"
                onClick={() => void triggerLatchingStop("Manual workbench stop")}
              >
                Trigger Latching Stop
              </button>
            )}
          </div>
        </header>

        {systemMode === "LATCHED_STOP" && (
          <div className="latching-stop-banner" role="alert" data-testid="latching-stop-banner">
            <div className="latching-stop-copy">
              <strong>LATCHED_STOP ACTIVE</strong> — System execution seam is locked. Only an authenticated HUMAN operator can release this stop.
            </div>
            <button
              type="button"
              className="btn-unlock-stop"
              onClick={() => void releaseLatchingStop()}
            >
              Unlock System
            </button>
          </div>
        )}

        {errorBanner && (
          <div className="error-banner" role="status">
            <span>Gateway error: {errorBanner}</span>
            <button type="button" className="btn-secondary btn-xs" onClick={() => void refreshAll()}>
              Retry
            </button>
          </div>
        )}

        <main className="workbench-main">
          {isMobile ? (
            <div className="mobile-workbench">
              <div className="mobile-tabs" role="tablist" aria-label="Workbench panels">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === "chart"}
                  className={`mobile-tab-btn ${mobileTab === "chart" ? "is-active" : ""}`}
                  onClick={() => setMobileTab("chart")}
                >
                  Chart
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === "plugins-overlays"}
                  className={`mobile-tab-btn ${mobileTab === "plugins-overlays" ? "is-active" : ""}`}
                  onClick={() => setMobileTab("plugins-overlays")}
                >
                  Plugins
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === "draft-inbox"}
                  className={`mobile-tab-btn ${mobileTab === "draft-inbox" ? "is-active" : ""}`}
                  onClick={() => setMobileTab("draft-inbox")}
                >
                  Drafts ({drafts.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === "alerts-audit"}
                  className={`mobile-tab-btn ${mobileTab === "alerts-audit" ? "is-active" : ""}`}
                  onClick={() => setMobileTab("alerts-audit")}
                >
                  Alerts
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
      </div>
    </WorkbenchContext.Provider>
  );
}
