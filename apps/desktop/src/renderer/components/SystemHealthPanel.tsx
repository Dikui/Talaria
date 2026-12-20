import { useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  RefreshCw,
  ShieldAlert,
  Target,
  X,
} from "lucide-react";
import {
  ANOMALY_CATEGORIES,
  NOOP_HEALTH_READER,
  type AnomalyCategory,
  type AnomalySeverity,
  type AnomalyStatus,
  type ComponentCheckStatus,
  type FeedStreamStatus,
  type HealthState,
  type Instrument,
  type SystemAnomalyRecord,
  type SystemHealthSummary,
} from "@talaria/types";
import { WorkbenchContext } from "../context/WorkbenchContext.js";
import { formatLocalTimestamp } from "../lib/format.js";
import {
  getWorkbenchMessages,
  localizeHealthAnomalyMessage,
  localizeHealthResolutionReason,
  localizeHealthSummaryNotice,
  type WorkbenchLocale,
  type WorkbenchMessages,
} from "../lib/i18n.js";
import type { DesktopNotificationResult } from "../../shared/bridge.js";

export interface StatusbarHealthIndicator {
  readonly state: HealthState;
  readonly activeAnomalyCount: number;
  readonly affectedInstruments: readonly string[];
  readonly affectedFeeds: readonly string[];
  readonly tooltip: string;
}

const SEVERITY_ORDER: Readonly<Record<AnomalySeverity, number>> = {
  critical: 4,
  error: 3,
  warn: 2,
  info: 1,
};

const MIN_REFRESH_VISUAL_MS = 320;
const REFRESH_SUCCESS_DISPLAY_MS = 1800;
const REFRESH_ERROR_DISPLAY_MS = 2600;

type RefreshFeedbackState = "idle" | "refreshing" | "success" | "error";
type TestNotificationState = "idle" | "sending" | "sent" | "error";

const CHECK_STATUS_ORDER: Readonly<Record<ComponentCheckStatus, number>> = {
  fail: 3,
  warn: 2,
  pass: 1,
};

/**
 * Formats an epoch millisecond timestamp in local timezone `YYYY-MM-DD HH:mm:ss`.
 */
export function formatHealthTimestamp(ts: number): string {
  return formatLocalTimestamp(ts);
}

/**
 * Computes the tri-state upstream/system health indicator shown in the workbench statusbar.
 * Strictly separates upstream/system health from local daemon WS connectivity.
 */
export function computeStatusbarHealthIndicator(input: {
  readonly systemHealth: SystemHealthSummary;
  readonly systemAnomalies: readonly SystemAnomalyRecord[];
  readonly feedStatuses: readonly FeedStreamStatus[];
  readonly messages: WorkbenchMessages;
}): StatusbarHealthIndicator {
  const activeAnomalies = input.systemAnomalies.filter((a) => a.status === "active");
  const activeAnomalyCount = Math.max(input.systemHealth.counts.activeTotal, activeAnomalies.length);

  const unhealthyFeeds = input.feedStatuses.filter(
    (s) =>
      s.mode === "STALE" ||
      s.mode === "OFFLINE" ||
      s.mode === "RECONNECTING" ||
      s.mode === "BACKFILLING",
  );

  const hasRedFeed = input.feedStatuses.some(
    (s) => s.mode === "STALE" || s.mode === "OFFLINE",
  );
  const hasAmberFeed = input.feedStatuses.some(
    (s) => s.mode === "BACKFILLING" || s.mode === "RECONNECTING",
  );

  const hasRedAnomaly =
    input.systemHealth.status === "unhealthy" ||
    input.systemHealth.counts.bySeverity.error > 0 ||
    input.systemHealth.counts.bySeverity.critical > 0 ||
    activeAnomalies.some((a) => a.severity === "error" || a.severity === "critical");

  const hasAmberAnomaly =
    input.systemHealth.status === "degraded" ||
    input.systemHealth.counts.bySeverity.warn > 0 ||
    activeAnomalies.some((a) => a.severity === "warn");

  let state: HealthState = "healthy";
  if (hasRedFeed || hasRedAnomaly) {
    state = "unhealthy";
  } else if (hasAmberFeed || hasAmberAnomaly) {
    state = "degraded";
  }

  const instrumentSet = new Set<string>(input.systemHealth.affectedInstruments);
  for (const anomaly of activeAnomalies) {
    if (anomaly.instrumentId) {
      instrumentSet.add(anomaly.instrumentId);
    }
  }
  for (const feed of unhealthyFeeds) {
    if (feed.instrumentId) {
      instrumentSet.add(feed.instrumentId);
    }
  }
  const affectedInstruments = Array.from(instrumentSet);

  const affectedFeeds = unhealthyFeeds.map(
    (f) => `${f.streamKey} (${input.messages.feedStatus[f.mode] ?? f.mode})`,
  );

  const lines: string[] = [];
  if (input.systemHealth.summaryNotice) {
    lines.push(
      localizeHealthSummaryNotice(
        input.systemHealth.summaryNotice,
        input.messages.localeButtonText.startsWith("中文") ? "zh-CN" : "en",
      ),
    );
  } else if (state === "healthy" && activeAnomalyCount === 0 && unhealthyFeeds.length === 0) {
    lines.push(input.messages.systemHealthUi.tooltipHealthy);
  }
  if (affectedInstruments.length > 0) {
    lines.push(input.messages.systemHealthUi.tooltipAffectedInstruments(affectedInstruments));
  }
  if (affectedFeeds.length > 0) {
    lines.push(input.messages.systemHealthUi.tooltipAffectedFeeds(affectedFeeds));
  }
  if (lines.length === 0) {
    lines.push(input.messages.systemHealthUi.pillLabels[state]);
  }

  return {
    state,
    activeAnomalyCount,
    affectedInstruments,
    affectedFeeds,
    tooltip: lines.join("\n"),
  };
}

export interface SystemHealthPanelProps {
  readonly open?: boolean;
  readonly onClose?: () => void;
  readonly systemHealth?: SystemHealthSummary;
  readonly systemAnomalies?: readonly SystemAnomalyRecord[];
  readonly instruments?: readonly Instrument[];
  readonly locale?: WorkbenchLocale;
  readonly onFocusInstrument?: (instrumentId: string) => void;
  readonly onOpenDownloads?: (instrument?: Instrument) => void;
  readonly onRefresh?: () => Promise<boolean | void> | boolean | void;
  readonly onTestNotification?: () => Promise<DesktopNotificationResult>;
  readonly onOpenNotifications?: () => void;
}

export function SystemHealthPanel(props: SystemHealthPanelProps) {
  const ctx = useContext(WorkbenchContext);
  const open = props.open ?? ctx?.systemHealthPanelOpen ?? false;
  const onClose = props.onClose ?? (() => ctx?.setSystemHealthPanelOpen?.(false));
  const systemHealth = props.systemHealth ?? ctx?.systemHealth ?? NOOP_HEALTH_READER.getSummary();
  const systemAnomalies = props.systemAnomalies ?? ctx?.systemAnomalies ?? [];
  const instruments = props.instruments ?? ctx?.instruments ?? [];
  const locale = props.locale ?? ctx?.locale ?? "zh-CN";
  const t = getWorkbenchMessages(locale).systemHealthUi;

  const onFocusInstrument =
    props.onFocusInstrument ??
    ((instrumentId: string) => {
      ctx?.setInstrumentId(instrumentId);
    });
  const onOpenDownloads =
    props.onOpenDownloads ??
    ((instrument?: Instrument) => {
      ctx?.openDownloadsModal(instrument ?? ctx?.activeInstrument ?? undefined);
    });
  const onRefresh = props.onRefresh ?? ctx?.refreshSystemHealth;
  const onOpenNotifications =
    props.onOpenNotifications ??
    (ctx?.setNotificationSettingsOpen
      ? () => ctx.setNotificationSettingsOpen?.(true)
      : undefined);
  const effectiveTestNotification =
    props.onTestNotification ??
    (typeof window !== "undefined" ? window.talariaBridge?.sendTestNotification : undefined);

  const [statusFilter, setStatusFilter] = useState<AnomalyStatus>("active");
  const [categoryFilter, setCategoryFilter] = useState<"all" | AnomalyCategory>("all");
  const [instrumentFilter, setInstrumentFilter] = useState<string>("all");
  const [collapsedCategories, setCollapsedCategories] = useState<ReadonlySet<AnomalyCategory>>(
    () => new Set(),
  );
  const [refreshState, setRefreshState] = useState<RefreshFeedbackState>("idle");
  const [lastSyncedTs, setLastSyncedTs] = useState<number | null>(null);
  const [testNotifState, setTestNotifState] = useState<TestNotificationState>("idle");
  const [testNotifError, setTestNotifError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const refreshResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshMinDelayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshSeqRef = useRef(0);
  const testNotifResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const testNotifSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (refreshResetTimerRef.current !== null) {
        clearTimeout(refreshResetTimerRef.current);
        refreshResetTimerRef.current = null;
      }
      if (refreshMinDelayTimerRef.current !== null) {
        clearTimeout(refreshMinDelayTimerRef.current);
        refreshMinDelayTimerRef.current = null;
      }
      if (testNotifResetTimerRef.current !== null) {
        clearTimeout(testNotifResetTimerRef.current);
        testNotifResetTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!open) {
      refreshSeqRef.current += 1;
      testNotifSeqRef.current += 1;
      if (refreshResetTimerRef.current !== null) {
        clearTimeout(refreshResetTimerRef.current);
        refreshResetTimerRef.current = null;
      }
      if (refreshMinDelayTimerRef.current !== null) {
        clearTimeout(refreshMinDelayTimerRef.current);
        refreshMinDelayTimerRef.current = null;
      }
      if (testNotifResetTimerRef.current !== null) {
        clearTimeout(testNotifResetTimerRef.current);
        testNotifResetTimerRef.current = null;
      }
      setRefreshState("idle");
      setTestNotifState("idle");
      setTestNotifError(null);
    }
  }, [open]);

  const notificationSettingsOpen = Boolean(ctx?.notificationSettingsOpen);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (notificationSettingsOpen || document.querySelector('[aria-modal="true"]')) {
          return;
        }
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose, notificationSettingsOpen]);

  const activeAnomalies = useMemo(
    () => systemAnomalies.filter((a) => a.status === "active"),
    [systemAnomalies],
  );
  const resolvedAnomalies = useMemo(
    () => systemAnomalies.filter((a) => a.status === "resolved"),
    [systemAnomalies],
  );

  const availableInstruments = useMemo(() => {
    const ids = new Set<string>();
    for (const anomaly of systemAnomalies) {
      if (anomaly.instrumentId) {
        ids.add(anomaly.instrumentId);
      }
    }
    return Array.from(ids).sort();
  }, [systemAnomalies]);

  const effectiveInstrumentFilter =
    instrumentFilter === "all" || availableInstruments.includes(instrumentFilter)
      ? instrumentFilter
      : "all";

  const filteredAnomalies = useMemo(() => {
    const base = statusFilter === "active" ? activeAnomalies : resolvedAnomalies;
    return base
      .filter((a) => {
        if (categoryFilter !== "all" && a.category !== categoryFilter) {
          return false;
        }
        if (
          effectiveInstrumentFilter !== "all" &&
          a.instrumentId !== effectiveInstrumentFilter
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const sevDiff = SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity];
        if (sevDiff !== 0) return sevDiff;
        return b.lastSeenTs - a.lastSeenTs;
      });
  }, [activeAnomalies, resolvedAnomalies, statusFilter, categoryFilter, effectiveInstrumentFilter]);

  const groupedAnomalies = useMemo(() => {
    const groups = new Map<AnomalyCategory, SystemAnomalyRecord[]>();
    for (const anomaly of filteredAnomalies) {
      const existing = groups.get(anomaly.category);
      if (existing) {
        existing.push(anomaly);
      } else {
        groups.set(anomaly.category, [anomaly]);
      }
    }
    return ANOMALY_CATEGORIES.filter((cat) => groups.has(cat)).map((cat) => ({
      category: cat,
      items: groups.get(cat)!,
    }));
  }, [filteredAnomalies]);

  const sortedChecks = useMemo(() => {
    return [...systemHealth.checks].sort((a, b) => {
      const diff = CHECK_STATUS_ORDER[b.status] - CHECK_STATUS_ORDER[a.status];
      if (diff !== 0) return diff;
      return a.componentId.localeCompare(b.componentId);
    });
  }, [systemHealth.checks]);

  if (!open) {
    return null;
  }

  const toggleCategoryCollapse = (category: AnomalyCategory) => {
    setCollapsedCategories((prev) => {
      const next = new Set(prev);
      if (next.has(category)) {
        next.delete(category);
      } else {
        next.add(category);
      }
      return next;
    });
  };

  const handleRefresh = async () => {
    if (!onRefresh || refreshState === "refreshing") return;
    if (refreshResetTimerRef.current !== null) {
      clearTimeout(refreshResetTimerRef.current);
      refreshResetTimerRef.current = null;
    }
    if (refreshMinDelayTimerRef.current !== null) {
      clearTimeout(refreshMinDelayTimerRef.current);
      refreshMinDelayTimerRef.current = null;
    }
    const seq = ++refreshSeqRef.current;
    const startedAt = Date.now();
    setRefreshState("refreshing");

    let ok = true;
    try {
      const result = await onRefresh();
      if (result === false) {
        ok = false;
      }
    } catch {
      ok = false;
    }

    const remainingMs = MIN_REFRESH_VISUAL_MS - (Date.now() - startedAt);
    if (remainingMs > 0) {
      await new Promise<void>((resolve) => {
        refreshMinDelayTimerRef.current = setTimeout(() => {
          refreshMinDelayTimerRef.current = null;
          resolve();
        }, remainingMs);
      });
    }

    if (!mountedRef.current || refreshSeqRef.current !== seq) {
      return;
    }

    if (ok) {
      setLastSyncedTs(Date.now());
      setRefreshState("success");
      refreshResetTimerRef.current = setTimeout(() => {
        refreshResetTimerRef.current = null;
        if (mountedRef.current && refreshSeqRef.current === seq) {
          setRefreshState("idle");
        }
      }, REFRESH_SUCCESS_DISPLAY_MS);
    } else {
      setRefreshState("error");
      refreshResetTimerRef.current = setTimeout(() => {
        refreshResetTimerRef.current = null;
        if (mountedRef.current && refreshSeqRef.current === seq) {
          setRefreshState("idle");
        }
      }, REFRESH_ERROR_DISPLAY_MS);
    }
  };

  const handleTestNotification = async () => {
    if (!effectiveTestNotification || testNotifState === "sending") return;
    if (testNotifResetTimerRef.current !== null) {
      clearTimeout(testNotifResetTimerRef.current);
      testNotifResetTimerRef.current = null;
    }
    const seq = ++testNotifSeqRef.current;
    setTestNotifState("sending");
    setTestNotifError(null);

    let result: DesktopNotificationResult;
    try {
      result = await effectiveTestNotification();
    } catch (error) {
      result = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    if (!mountedRef.current || testNotifSeqRef.current !== seq) {
      return;
    }

    if (result.ok) {
      setTestNotifState("sent");
      testNotifResetTimerRef.current = setTimeout(() => {
        testNotifResetTimerRef.current = null;
        if (mountedRef.current && testNotifSeqRef.current === seq) {
          setTestNotifState("idle");
        }
      }, REFRESH_SUCCESS_DISPLAY_MS);
    } else {
      setTestNotifState("error");
      setTestNotifError(result.error ?? "");
      testNotifResetTimerRef.current = setTimeout(() => {
        testNotifResetTimerRef.current = null;
        if (mountedRef.current && testNotifSeqRef.current === seq) {
          setTestNotifState("idle");
        }
      }, REFRESH_ERROR_DISPLAY_MS);
    }
  };

  const effectiveUpdatedTs = Math.max(systemHealth.updatedTs, lastSyncedTs ?? 0);

  const resolveInstrumentObject = (anomaly: SystemAnomalyRecord): Instrument | undefined => {
    if (anomaly.instrumentId) {
      return instruments.find((item) => item.instrumentId === anomaly.instrumentId);
    }
    if (anomaly.venue) {
      return instruments.find(
        (item) => item.venue.toLowerCase() === anomaly.venue!.toLowerCase(),
      );
    }
    return undefined;
  };

  const activeTabCount = Math.max(systemHealth.counts.activeTotal, activeAnomalies.length);
  const resolvedTabCount = Math.max(systemHealth.counts.resolvedTotal, resolvedAnomalies.length);

  return (
    <section
      className="system-health-panel"
      data-testid="system-health-panel"
      role="dialog"
      aria-label={t.panelTitle}
    >
      <header className="system-health-panel-header">
        <div className="system-health-title-group">
          <div className="system-health-title-row">
            <Activity size={14} aria-hidden="true" />
            <h2 className="system-health-title">{t.panelTitle}</h2>
            <span
              className={`health-state-pill is-${systemHealth.status}`}
              data-testid="system-health-panel-state"
            >
              {t.pillLabels[systemHealth.status]}
            </span>
          </div>
          <div className="system-health-subtitle">
            <span>{t.panelSubtitle}</span>
            {effectiveUpdatedTs > 0 && (
              <span
                className={`mono-small system-health-updated-at${
                  refreshState === "success" ? " is-just-refreshed" : ""
                }`}
                data-testid="system-health-updated-at"
              >
                · {t.updatedLabel(formatHealthTimestamp(effectiveUpdatedTs))}
              </span>
            )}
          </div>
        </div>
        <div className="system-health-header-actions">
          {onOpenNotifications && (
            <button
              type="button"
              className="btn-secondary btn-xs system-health-refresh-btn"
              data-testid="system-health-open-notifications"
              onClick={onOpenNotifications}
            >
              <span>{t.openNotificationSettingsBtn}</span>
            </button>
          )}
          {effectiveTestNotification && (
            <button
              type="button"
              className={`btn-secondary btn-xs system-health-refresh-btn system-health-test-notif-btn is-${
                testNotifState === "sent"
                  ? "success"
                  : testNotifState === "sending"
                    ? "refreshing"
                    : testNotifState === "error"
                      ? "error"
                      : "idle"
              }`}
              data-testid="system-health-test-notification"
              data-notif-state={testNotifState}
              disabled={testNotifState === "sending"}
              onClick={() => void handleTestNotification()}
            >
              {testNotifState === "sent" ? (
                <CheckCircle2 size={12} aria-hidden="true" />
              ) : testNotifState === "error" ? (
                <AlertTriangle size={12} aria-hidden="true" />
              ) : (
                <Bell size={12} aria-hidden="true" />
              )}
              <span>
                {testNotifState === "sending"
                  ? t.testNotificationSendingBtn
                  : testNotifState === "sent"
                    ? t.testNotificationSentBtn
                    : testNotifState === "error"
                      ? t.testNotificationFailedBtn
                      : t.testNotificationBtn}
              </span>
            </button>
          )}
          {onRefresh && (
            <button
              type="button"
              className={`btn-secondary btn-xs system-health-refresh-btn is-${refreshState}`}
              data-testid="system-health-refresh"
              data-refresh-state={refreshState}
              aria-busy={refreshState === "refreshing"}
              disabled={refreshState === "refreshing"}
              onClick={() => void handleRefresh()}
            >
              {refreshState === "success" ? (
                <CheckCircle2 size={12} aria-hidden="true" />
              ) : refreshState === "error" ? (
                <AlertTriangle size={12} aria-hidden="true" />
              ) : (
                <RefreshCw
                  size={12}
                  className={refreshState === "refreshing" ? "spin-icon" : undefined}
                  aria-hidden="true"
                />
              )}
              <span>
                {refreshState === "refreshing"
                  ? t.refreshingBtn
                  : refreshState === "success"
                    ? t.refreshedBtn
                    : refreshState === "error"
                      ? t.refreshFailedBtn
                      : t.refreshBtn}
              </span>
            </button>
          )}
          <button
            type="button"
            className="btn-icon system-health-close-btn"
            data-testid="system-health-close"
            aria-label={t.closeBtnAria}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="system-health-panel-body">
        {testNotifError !== null && (
          <div
            className="system-health-notice is-unhealthy system-health-notif-feedback"
            data-testid="system-health-test-notification-error"
            role="alert"
          >
            <AlertTriangle size={14} aria-hidden="true" />
            <span className="health-wrap-text">
              {t.testNotificationFailedHint(testNotifError || undefined)}
            </span>
          </div>
        )}
        {systemHealth.summaryNotice && (
          <div
            className={`system-health-notice is-${systemHealth.status}`}
            data-testid="system-health-summary-notice"
          >
            <ShieldAlert size={14} aria-hidden="true" />
            <span className="health-wrap-text">
              {localizeHealthSummaryNotice(systemHealth.summaryNotice, locale)}
            </span>
          </div>
        )}

        {systemHealth.affectedInstruments.length > 0 && (
          <div className="system-health-affected-row">
            <span className="system-health-section-label">{t.affectedInstrumentsHeading}</span>
            <div className="system-health-affected-chips">
              {systemHealth.affectedInstruments.map((instId) => (
                <button
                  key={instId}
                  type="button"
                  className="health-instrument-chip"
                  data-testid={`health-affected-instrument-${instId}`}
                  onClick={() => onFocusInstrument(instId)}
                >
                  <Target size={11} aria-hidden="true" />
                  <span>{instId}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="system-health-section" data-testid="system-health-checks">
          <div className="system-health-section-head">
            <h3 className="system-health-section-title">
              {t.checksHeading(sortedChecks.length)}
            </h3>
          </div>
          {sortedChecks.length === 0 ? (
            <div className="system-health-checks-empty">{t.checksEmpty}</div>
          ) : (
            <div className="system-health-check-grid">
              {sortedChecks.map((check) => (
                <div
                  key={check.componentId}
                  className={`health-check-card is-${check.status}`}
                  data-testid={`health-check-${check.componentId}`}
                >
                  <div className="health-check-card-top">
                    <span className={`health-check-badge is-${check.status}`}>
                      {t.checkStatusLabels[check.status]}
                    </span>
                    <span className="health-check-layer">
                      {t.layerLabels[check.sourceLayer]}
                    </span>
                    <span className="health-check-time mono-small">
                      {formatHealthTimestamp(check.checkedTs)}
                    </span>
                  </div>
                  <div className="health-check-id mono-small health-wrap-text">
                    {check.componentId}
                  </div>
                  {check.message && (
                    <div className="health-check-msg health-wrap-text">{check.message}</div>
                  )}
                  {check.instrumentId && (
                    <div className="health-check-footer">
                      <button
                        type="button"
                        className="health-link-btn"
                        onClick={() => onFocusInstrument(check.instrumentId!)}
                      >
                        <Target size={11} aria-hidden="true" />
                        <span>{check.instrumentId}</span>
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="system-health-section" data-testid="system-health-anomalies-section">
          <div className="system-health-anomalies-toolbar">
            <h3 className="system-health-section-title">{t.anomaliesHeading}</h3>
            <div className="health-status-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={statusFilter === "active"}
                className={`health-tab-btn${statusFilter === "active" ? " is-active" : ""}`}
                data-testid="health-status-filter-active"
                onClick={() => setStatusFilter("active")}
              >
                {t.statusActiveTab(activeTabCount)}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={statusFilter === "resolved"}
                className={`health-tab-btn${statusFilter === "resolved" ? " is-active" : ""}`}
                data-testid="health-status-filter-resolved"
                onClick={() => setStatusFilter("resolved")}
              >
                {t.statusResolvedTab(resolvedTabCount)}
              </button>
            </div>
          </div>

          <div className="health-filter-bar">
            <div className="health-category-chips">
              <button
                type="button"
                className={`health-filter-chip${categoryFilter === "all" ? " is-active" : ""}`}
                data-testid="health-category-filter-all"
                onClick={() => setCategoryFilter("all")}
              >
                {t.categoryAll}
              </button>
              {ANOMALY_CATEGORIES.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={`health-filter-chip${categoryFilter === cat ? " is-active" : ""}`}
                  data-testid={`health-category-filter-${cat}`}
                  onClick={() => setCategoryFilter(cat)}
                >
                  {t.categoryLabels[cat]}
                </button>
              ))}
            </div>

            {availableInstruments.length > 0 && (
              <select
                className="health-instrument-select"
                data-testid="health-instrument-filter"
                aria-label={t.instrumentAll}
                value={effectiveInstrumentFilter}
                onChange={(e) => setInstrumentFilter(e.target.value)}
              >
                <option value="all">{t.instrumentAll}</option>
                {availableInstruments.map((instId) => (
                  <option key={instId} value={instId}>
                    {instId}
                  </option>
                ))}
              </select>
            )}
          </div>

          {groupedAnomalies.length === 0 ? (
            <div className="system-health-empty" data-testid="system-health-empty">
              {statusFilter === "active" &&
              categoryFilter === "all" &&
              effectiveInstrumentFilter === "all" ? (
                <>
                  <CheckCircle2 size={18} className="health-empty-icon-ok" aria-hidden="true" />
                  <div className="health-empty-copy">
                    <strong>{t.emptyHealthyTitle}</strong>
                    <span>{t.emptyHealthyBody}</span>
                  </div>
                </>
              ) : (
                <div className="health-empty-copy">
                  <span>
                    {statusFilter === "resolved" ? t.emptyResolvedBody : t.emptyFilteredBody}
                  </span>
                </div>
              )}
            </div>
          ) : (
            <div className="health-anomaly-groups">
              {groupedAnomalies.map(({ category, items }) => {
                const isExpanded = !collapsedCategories.has(category);
                return (
                  <div
                    key={category}
                    className="health-anomaly-group"
                    data-testid={`anomaly-group-${category}`}
                  >
                    <button
                      type="button"
                      className="health-anomaly-group-header"
                      data-testid={`anomaly-group-toggle-${category}`}
                      aria-expanded={isExpanded}
                      aria-label={t.groupToggleAria(t.categoryLabels[category], isExpanded)}
                      onClick={() => toggleCategoryCollapse(category)}
                    >
                      <span className="health-group-chevron">
                        {isExpanded ? (
                          <ChevronDown size={13} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={13} aria-hidden="true" />
                        )}
                      </span>
                      <span className="health-group-title">{t.categoryLabels[category]}</span>
                      <span className="health-group-count mono-small">{items.length}</span>
                    </button>

                    {isExpanded && (
                      <div className="health-anomaly-list">
                        {items.map((anomaly) => {
                          const targetInstrument = resolveInstrumentObject(anomaly);
                          return (
                            <article
                              key={anomaly.anomalyId}
                              className={`health-anomaly-item is-${anomaly.severity}`}
                              data-testid={`anomaly-item-${anomaly.anomalyId}`}
                              data-severity={anomaly.severity}
                            >
                              <div className="health-anomaly-top">
                                <span
                                  className={`health-severity-badge is-${anomaly.severity}`}
                                  data-testid={`anomaly-severity-${anomaly.anomalyId}`}
                                >
                                  <AlertTriangle size={11} aria-hidden="true" />
                                  <span>{t.severityLabels[anomaly.severity]}</span>
                                </span>
                                <code className="health-anomaly-code">{anomaly.code}</code>
                                <span className="health-anomaly-tag">
                                  {t.layerLabels[anomaly.sourceLayer]}
                                </span>
                                {anomaly.venue && (
                                  <span className="health-anomaly-tag">{anomaly.venue}</span>
                                )}
                                {anomaly.instrumentId && (
                                  <span className="health-anomaly-tag mono-small">
                                    {anomaly.instrumentId}
                                  </span>
                                )}
                                <span className="health-anomaly-occurrences mono-small">
                                  {t.occurrencesLabel(anomaly.occurrenceCount)}
                                </span>
                              </div>

                              <p className="health-anomaly-message health-wrap-text">
                                {localizeHealthAnomalyMessage(anomaly.code, anomaly.message, locale)}
                              </p>

                              <div className="health-anomaly-timestamps mono-small">
                                <span>
                                  {t.firstSeenLabel}: {formatHealthTimestamp(anomaly.firstSeenTs)}
                                </span>
                                <span>
                                  {t.lastSeenLabel}: {formatHealthTimestamp(anomaly.lastSeenTs)}
                                </span>
                                {anomaly.resolvedTs !== undefined && (
                                  <span>
                                    {t.resolvedAtLabel}: {formatHealthTimestamp(anomaly.resolvedTs)}
                                  </span>
                                )}
                                {anomaly.resolutionReason && (
                                  <span>
                                    {t.reasonLabel}:{" "}
                                    {localizeHealthResolutionReason(anomaly.resolutionReason, locale)}
                                  </span>
                                )}
                              </div>

                              {(anomaly.instrumentId ||
                                anomaly.category === "network" ||
                                anomaly.category === "rate_limit" ||
                                anomaly.category === "data_freshness" ||
                                anomaly.category === "data_integrity" ||
                                anomaly.category === "storage") && (
                                <div className="health-anomaly-actions">
                                  {anomaly.instrumentId && (
                                    <button
                                      type="button"
                                      className="btn-secondary btn-xs"
                                      data-testid={`anomaly-focus-${anomaly.anomalyId}`}
                                      onClick={() => onFocusInstrument(anomaly.instrumentId!)}
                                    >
                                      <Target size={11} aria-hidden="true" />
                                      <span>{t.focusInstrumentBtn}</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="btn-secondary btn-xs"
                                    data-testid={`anomaly-downloads-${anomaly.anomalyId}`}
                                    onClick={() => onOpenDownloads(targetInstrument)}
                                  >
                                    <Download size={11} aria-hidden="true" />
                                    <span>{t.openDownloadsBtn}</span>
                                  </button>
                                </div>
                              )}
                            </article>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
