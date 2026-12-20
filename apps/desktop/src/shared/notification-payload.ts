import {
  DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
  resolveAlertSource,
  resolveAlertStatus,
  resolveWatchlistAlertSource,
  resolveWatchlistAlertStatus,
  type AnomalySeverity,
  type ChartOverlay,
  type CoreEvent,
  type DesktopNotificationConfig,
  type NotificationDomain,
} from "@talaria/types";
import type { DesktopLocale, DesktopNotificationTarget } from "./bridge.js";
import {
  localizeAlertTriggerMessage,
  localizeAnalysisMode,
  localizeAuditReason,
  localizeHealthAnomalyMessage,
  localizeOverlayKind,
  localizeSystemTradingMode,
  localizeWakeupMessage,
} from "./localize-runtime.js";

export const DEFAULT_ANOMALY_NOTIFICATION_COOLDOWN_MS = 300_000;
export const MAX_DESKTOP_SEEN_IDS = 2_000;
export const MAX_DESKTOP_TRACKED_ANOMALIES = 1_000;

export const DESKTOP_DOMAIN_SOUNDS: Readonly<Record<NotificationDomain, string>> = {
  trading_alerts: "Glass",
  ai_updates: "Pop",
  system_health: "Basso",
};

const ANOMALY_SEVERITY_RANK: Readonly<Record<AnomalySeverity, number>> = {
  info: 0,
  warn: 1,
  error: 2,
  critical: 3,
};

export interface AnomalyNotificationTrackState {
  readonly severity?: AnomalySeverity;
  readonly lastNotifiedTs?: number;
}

export interface NotificationDedupState {
  readonly triggerIds: Set<string>;
  readonly watchlistBatchIds: Set<string>;
  readonly overlayIds: Set<string>;
  readonly briefingIds: Set<string>;
  readonly alertIds: Set<string>;
  readonly watchlistAlertIds: Set<string>;
  readonly completedWakeupIds: Set<string>;
  readonly pluginReloadKeys: Set<string>;
  readonly anomalyStates: Map<string, AnomalyNotificationTrackState>;
}

export interface DesktopNotificationPayload {
  readonly domain: NotificationDomain;
  readonly title: string;
  readonly body: string;
  readonly silent: boolean;
  readonly sound?: string;
  readonly target: DesktopNotificationTarget;
}

export interface BuildDesktopNotificationOptions {
  readonly nowTs?: number;
  readonly anomalyCooldownMs?: number;
  readonly recordNotification?: boolean;
  readonly config?: DesktopNotificationConfig;
}

function addBoundedId(set: Set<string>, id: string, max = MAX_DESKTOP_SEEN_IDS): boolean {
  if (set.has(id)) {
    return false;
  }
  set.add(id);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  return true;
}

function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  max = MAX_DESKTOP_TRACKED_ANOMALIES,
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function createNotificationDedupState(): NotificationDedupState {
  return {
    triggerIds: new Set<string>(),
    watchlistBatchIds: new Set<string>(),
    overlayIds: new Set<string>(),
    briefingIds: new Set<string>(),
    alertIds: new Set<string>(),
    watchlistAlertIds: new Set<string>(),
    completedWakeupIds: new Set<string>(),
    pluginReloadKeys: new Set<string>(),
    anomalyStates: new Map<string, AnomalyNotificationTrackState>(),
  };
}

export function extractOverlayAnchorTs(overlay: ChartOverlay): number | undefined {
  const geo = overlay.geometry;
  switch (geo.kind) {
    case "key_level":
    case "zone":
    case "confluence_band":
      return geo.startTs;
    case "trendline":
      return geo.start.ts;
    case "channel":
      return geo.upperStart.ts;
    case "annotation":
      return geo.anchor.ts;
    case "drawing":
      return geo.anchors[0]?.ts;
  }
}

function finalizeDesktopNotificationPayload(
  domain: NotificationDomain,
  config: DesktopNotificationConfig,
  partial: Omit<DesktopNotificationPayload, "domain" | "silent" | "sound">,
): DesktopNotificationPayload | null {
  if (!config.enabled) {
    return null;
  }
  const mode = config.domains[domain];
  if (mode === "off") {
    return null;
  }
  const silent = mode === "silent";
  const sound = !silent && config.distinctSounds ? DESKTOP_DOMAIN_SOUNDS[domain] : undefined;
  return {
    domain,
    ...partial,
    silent,
    ...(sound !== undefined ? { sound } : {}),
  };
}

/**
 * Maps a live `CoreEvent` into a localized notification payload + navigation target
 * across the 3 domains (`trading_alerts`, `ai_updates`, `system_health`) according to `config`.
 */
export function buildDesktopNotificationPayload(
  event: CoreEvent,
  locale: DesktopLocale,
  dedup: NotificationDedupState,
  options: BuildDesktopNotificationOptions = {},
): DesktopNotificationPayload | null {
  const isZh = locale === "zh-CN";
  const config = options.config ?? DEFAULT_DESKTOP_NOTIFICATION_CONFIG;

  if (event.type === "alert.triggered") {
    const trig = event.trigger;
    if (!addBoundedId(dedup.triggerIds, trig.triggerId)) {
      return null;
    }
    const title = isZh
      ? `盘面预警触发 · ${trig.instrumentId}`
      : `Alert Triggered · ${trig.instrumentId}`;
    const body = `${localizeAlertTriggerMessage(trig.message, locale)} (${trig.timeframe} @ ${trig.triggerPrice})`;
    return finalizeDesktopNotificationPayload("trading_alerts", config, {
      title,
      body,
      target: {
        kind: "alert_triggered",
        instrumentId: trig.instrumentId,
        timeframe: trig.timeframe,
        panel: "triggers",
        eventId: trig.triggerId,
        snapshotId: trig.snapshotId,
        ts: trig.triggerBar?.tsEvent ?? trig.tsTriggered,
      },
    });
  }

  if (event.type === "watchlist_alert.triggered") {
    const batch = event.batch;
    if (!addBoundedId(dedup.watchlistBatchIds, batch.batchId)) {
      return null;
    }
    const primary = batch.hits[0]!;
    const isSingle = batch.hits.length === 1;
    const title = isSingle
      ? isZh
        ? `清单预警触发 · ${primary.instrumentId}`
        : `Watchlist Alert · ${primary.instrumentId}`
      : isZh
        ? `清单预警批量命中 · ${batch.hits.length} 个标的`
        : `Watchlist Alert Batch · ${batch.hits.length} symbols`;
    const suppressedSuffix =
      batch.suppressedCount > 0
        ? isZh
          ? `（已抑制 ${batch.suppressedCount} 次）`
          : ` (${batch.suppressedCount} suppressed)`
        : "";
    const body = isSingle
      ? `${batch.watchlistAlertName}: ${localizeAlertTriggerMessage(primary.message, locale)} (${batch.timeframe} @ ${primary.triggerPrice})${suppressedSuffix}`
      : (() => {
          const preview = batch.hits
            .slice(0, 5)
            .map((h) => h.instrumentId)
            .join(", ");
          const overflow =
            batch.hits.length > 5
              ? isZh
                ? ` 等 ${batch.hits.length} 个标的`
                : ` +${batch.hits.length - 5} more`
              : "";
          return isZh
            ? `${batch.watchlistAlertName}：命中 ${preview}${overflow}${suppressedSuffix}`
            : `${batch.watchlistAlertName}: ${preview}${overflow}${suppressedSuffix}`;
        })();
    return finalizeDesktopNotificationPayload("trading_alerts", config, {
      title,
      body,
      target: {
        kind: "alert_triggered",
        instrumentId: primary.instrumentId,
        timeframe: batch.timeframe,
        panel: "triggers",
        eventId: batch.batchId,
        snapshotId: primary.snapshotId,
        ts: primary.triggerBar?.tsEvent ?? primary.tsTriggered,
      },
    });
  }

  if (event.type === "overlay.updated") {
    const ov = event.overlay;
    const isNew = addBoundedId(dedup.overlayIds, ov.overlayId);
    if (
      !isNew ||
      ov.source !== "AI" ||
      !ov.active ||
      ov.createdTs !== ov.updatedTs
    ) {
      return null;
    }
    const title = isZh
      ? `AI 新增图表标记 · ${ov.instrumentId}`
      : `New AI Overlay · ${ov.instrumentId}`;
    const scopeLabel = ov.timeframe ?? (isZh ? "全周期" : "All TF");
    const body = `${ov.title} (${scopeLabel} · ${localizeOverlayKind(ov.kind, locale)})`;
    const anchorTs = extractOverlayAnchorTs(ov);
    return finalizeDesktopNotificationPayload("ai_updates", config, {
      title,
      body,
      target: {
        kind: "ai_overlay_created",
        instrumentId: ov.instrumentId,
        ...(ov.timeframe !== undefined ? { timeframe: ov.timeframe } : {}),
        panel: "overlays",
        eventId: ov.overlayId,
        ...(ov.snapshotId !== undefined ? { snapshotId: ov.snapshotId } : {}),
        ...(anchorTs !== undefined ? { ts: anchorTs } : {}),
      },
    });
  }

  if (event.type === "briefing.updated") {
    const brief = event.briefing;
    const isNew = addBoundedId(dedup.briefingIds, brief.briefingId);
    if (
      !isNew ||
      brief.source !== "AI" ||
      !brief.active ||
      brief.createdTs !== brief.updatedTs
    ) {
      return null;
    }
    const title = isZh
      ? `AI 新增市场简报 · ${brief.instrumentId}`
      : `New AI Briefing · ${brief.instrumentId}`;
    const summarySnippet = brief.summary.trim().slice(0, 120);
    const body = summarySnippet ? `${brief.title} — ${summarySnippet}` : brief.title;
    return finalizeDesktopNotificationPayload("ai_updates", config, {
      title,
      body,
      target: {
        kind: "ai_briefing_created",
        instrumentId: brief.instrumentId,
        ...(brief.timeframe !== undefined ? { timeframe: brief.timeframe } : {}),
        panel: "briefings",
        eventId: brief.briefingId,
        snapshotId: brief.snapshotId,
        ts: brief.createdTs,
      },
    });
  }

  if (event.type === "alert.updated") {
    const rule = event.alert;
    const isNew = addBoundedId(dedup.alertIds, rule.alertId);
    if (
      !isNew ||
      resolveAlertSource(rule) !== "AI" ||
      resolveAlertStatus(rule) !== "active" ||
      rule.createdTs !== rule.updatedTs
    ) {
      return null;
    }
    const title = isZh
      ? `AI 新增盘面预警 · ${rule.instrumentId}`
      : `New AI Alert · ${rule.instrumentId}`;
    const body = `${rule.name} (${rule.timeframe})`;
    return finalizeDesktopNotificationPayload("ai_updates", config, {
      title,
      body,
      target: {
        kind: "ai_alert_created",
        instrumentId: rule.instrumentId,
        timeframe: rule.timeframe,
        panel: "alerts",
        eventId: rule.alertId,
        ...(rule.snapshotId !== undefined ? { snapshotId: rule.snapshotId } : {}),
        ts: rule.createdTs,
      },
    });
  }

  if (event.type === "watchlist_alert.updated") {
    const rule = event.watchlistAlert;
    const isNew = addBoundedId(dedup.watchlistAlertIds, rule.watchlistAlertId);
    if (
      !isNew ||
      resolveWatchlistAlertSource(rule) !== "AI" ||
      resolveWatchlistAlertStatus(rule) !== "active" ||
      rule.createdTs !== rule.updatedTs
    ) {
      return null;
    }
    const targetLabel =
      rule.target.kind === "dynamic_candidate_pool"
        ? isZh
          ? "动态候选池"
          : "Dynamic Candidate Pool"
        : isZh
          ? `观察清单 ${rule.target.watchlistId}`
          : `Watchlist ${rule.target.watchlistId}`;
    const title = isZh
      ? `AI 新增清单预警 · ${targetLabel}`
      : `New AI Watchlist Alert · ${targetLabel}`;
    const body = `${rule.name} (${rule.timeframe})`;
    return finalizeDesktopNotificationPayload("ai_updates", config, {
      title,
      body,
      target: {
        kind: "ai_alert_created",
        instrumentId: "",
        timeframe: rule.timeframe,
        panel: "alerts",
        eventId: rule.watchlistAlertId,
        ...(rule.snapshotId !== undefined ? { snapshotId: rule.snapshotId } : {}),
        ts: rule.createdTs,
      },
    });
  }

  if (event.type === "wakeup.updated") {
    const wakeup = event.wakeup;
    if (wakeup.status !== "COMPLETED") {
      return null;
    }
    if (!addBoundedId(dedup.completedWakeupIds, wakeup.wakeupId)) {
      return null;
    }
    const title = isZh
      ? `AI 协同已完成 · ${wakeup.instrumentId}`
      : `AI Collaboration Completed · ${wakeup.instrumentId}`;
    const rawSummaryText = wakeup.resultSummary?.trim() || wakeup.note?.trim();
    const summaryText = rawSummaryText
      ? localizeWakeupMessage(rawSummaryText, locale)
      : undefined;
    const body = summaryText
      ? `${summaryText.slice(0, 120)} (${wakeup.timeframe})`
      : `${wakeup.timeframe} (${localizeAnalysisMode(wakeup.analysisMode, locale)})`;
    return finalizeDesktopNotificationPayload("ai_updates", config, {
      title,
      body,
      target: {
        kind: "ai_wakeup_completed",
        instrumentId: wakeup.instrumentId,
        timeframe: wakeup.timeframe,
        panel: "briefings",
        eventId: wakeup.wakeupId,
        snapshotId: wakeup.snapshotId,
        ts: wakeup.completedTs ?? wakeup.updatedTs,
      },
    });
  }

  if (event.type === "plugin.reloaded") {
    if (event.origin !== "AI" || !event.savedPluginId) {
      return null;
    }
    const reloadKey = `${event.savedPluginId}:${event.tsUtc}`;
    if (!addBoundedId(dedup.pluginReloadKeys, reloadKey)) {
      return null;
    }
    const label = event.savedPluginDisplayName ?? event.savedPluginId;
    const title = isZh ? `AI 插件已热加载 · ${label}` : `AI Plugin Saved · ${label}`;
    const body = isZh
      ? `外部 AI 保存并热加载了插件 ${label} (${event.savedPluginId})`
      : `External AI saved and hot-reloaded plugin ${label} (${event.savedPluginId})`;
    return finalizeDesktopNotificationPayload("ai_updates", config, {
      title,
      body,
      target: {
        kind: "ai_plugin_saved",
        instrumentId: "",
        panel: "overlays",
        eventId: event.savedPluginId,
        ts: event.tsUtc,
      },
    });
  }

  if (event.type === "system.anomaly") {
    const { action, anomaly } = event;
    const prev = dedup.anomalyStates.get(anomaly.fingerprint);

    if (action === "resolved" || anomaly.status === "resolved") {
      setBoundedMapEntry(dedup.anomalyStates, anomaly.fingerprint, {
        ...(prev?.lastNotifiedTs !== undefined ? { lastNotifiedTs: prev.lastNotifiedTs } : {}),
      });
      return null;
    }

    const meetsMinSeverity =
      ANOMALY_SEVERITY_RANK[anomaly.severity] >=
      ANOMALY_SEVERITY_RANK[config.minHealthSeverity];
    const domainActive = config.enabled && config.domains.system_health !== "off";
    const isOpened = action === "opened";
    const isEscalated =
      action === "updated" &&
      prev?.severity !== undefined &&
      ANOMALY_SEVERITY_RANK[anomaly.severity] > ANOMALY_SEVERITY_RANK[prev.severity];

    const nowTs = options.nowTs ?? event.tsUtc;
    const cooldownMs = Math.max(
      0,
      options.anomalyCooldownMs ?? DEFAULT_ANOMALY_NOTIFICATION_COOLDOWN_MS,
    );
    const inCooldown =
      prev?.lastNotifiedTs !== undefined && nowTs - prev.lastNotifiedTs < cooldownMs;

    if (
      !domainActive ||
      !meetsMinSeverity ||
      (!isOpened && !isEscalated) ||
      (!isEscalated && inCooldown)
    ) {
      setBoundedMapEntry(dedup.anomalyStates, anomaly.fingerprint, {
        severity: anomaly.severity,
        ...(prev?.lastNotifiedTs !== undefined ? { lastNotifiedTs: prev.lastNotifiedTs } : {}),
      });
      return null;
    }

    const recordNotification = options.recordNotification ?? true;
    setBoundedMapEntry(dedup.anomalyStates, anomaly.fingerprint, {
      severity: anomaly.severity,
      ...(recordNotification
        ? { lastNotifiedTs: nowTs }
        : prev?.lastNotifiedTs !== undefined
          ? { lastNotifiedTs: prev.lastNotifiedTs }
          : {}),
    });

    const scopeLabel = anomaly.instrumentId ?? anomaly.venue ?? anomaly.code;
    const severityText = isZh
      ? anomaly.severity === "critical"
        ? "严重"
        : anomaly.severity === "error"
          ? "错误"
          : "警告"
      : anomaly.severity.toUpperCase();
    const title = isZh
      ? `系统异常 (${severityText}) · ${scopeLabel}`
      : `System Anomaly (${severityText}) · ${scopeLabel}`;
    const body = `[${anomaly.code}] ${localizeHealthAnomalyMessage(anomaly.code, anomaly.message, locale)}`;
    return finalizeDesktopNotificationPayload("system_health", config, {
      title,
      body,
      target: {
        kind: "system_anomaly",
        instrumentId: anomaly.instrumentId ?? "",
        panel: "system_health",
        eventId: anomaly.anomalyId,
        ts: anomaly.lastSeenTs,
      },
    });
  }

  if (event.type === "system.mode_changed") {
    let severity: AnomalySeverity | null = null;
    if (event.nextMode === "LATCHED_STOP") {
      severity = "critical";
    } else if (event.previousMode === "LATCHED_STOP") {
      severity = "warn";
    }
    if (!severity) {
      return null;
    }
    if (
      ANOMALY_SEVERITY_RANK[severity] <
      ANOMALY_SEVERITY_RANK[config.minHealthSeverity]
    ) {
      return null;
    }
    const prevLabel = localizeSystemTradingMode(event.previousMode, locale);
    const nextLabel = localizeSystemTradingMode(event.nextMode, locale);
    const isLatched = event.nextMode === "LATCHED_STOP";
    const title = isZh
      ? isLatched
        ? "单向停机已触发"
        : `系统模式已恢复 · ${nextLabel}`
      : isLatched
        ? "Latching Stop Triggered"
        : `System Mode Restored · ${nextLabel}`;
    const reasonText = localizeAuditReason(event.reason, locale);
    const body = isZh
      ? `${prevLabel} → ${nextLabel}：${reasonText}`
      : `${prevLabel} -> ${nextLabel}: ${reasonText}`;
    return finalizeDesktopNotificationPayload("system_health", config, {
      title,
      body,
      target: {
        kind: "system_mode_changed",
        instrumentId: "",
        panel: "system_health",
        eventId: `mode-${event.nextMode}-${event.tsUtc}`,
        ts: event.tsUtc,
      },
    });
  }

  return null;
}
