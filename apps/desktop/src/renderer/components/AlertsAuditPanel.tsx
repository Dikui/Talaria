import { useMemo, useState, type FormEvent } from "react";
import {
  OUTPUT_SOURCES,
  resolveAlertSource,
  resolveAlertStatus,
  type AlertConditionKind,
  type AlertRule,
  type AlertTriggerEvent,
  type OutputSource,
  type PluginSignalDirection,
  type SnapshotReason,
} from "@talaria/types";
import { useWorkbench } from "../context/WorkbenchContext.js";
import type { PluginDescriptor } from "../lib/gateway-client.js";
import { localizePluginDisplayName, type WorkbenchMessages } from "../lib/i18n.js";

export interface AlertsAuditPanelProps {
  readonly section?: "all" | "alerts" | "triggers" | "snapshots" | "audit";
}

function formatSignalLabel(
  signalName: string,
  plugin: PluginDescriptor | undefined,
  t: WorkbenchMessages,
): string {
  if (signalName === "*") {
    return t.alertSignalAllOption;
  }
  const spec = plugin?.manifest.signalsSchema?.[signalName];
  if (!spec) {
    return signalName;
  }
  return `${spec.label} (${signalName} · ${t.signalDirections[spec.direction]})`;
}

function formatTriggerSignalSummary(
  trig: AlertTriggerEvent,
  plugin: PluginDescriptor | undefined,
  alerts: readonly AlertRule[],
  t: WorkbenchMessages,
): string | null {
  const emittedMatch = trig.message.match(
    /^Plugin\s+\S+\s+emitted\s+([A-Za-z0-9_.-]+)(?:\s+\((bullish|bearish|neutral)\))?/,
  );
  if (emittedMatch) {
    const signalName = emittedMatch[1]!;
    const direction = emittedMatch[2] as PluginSignalDirection | undefined;
    if (plugin?.manifest.signalsSchema?.[signalName]) {
      return formatSignalLabel(signalName, plugin, t);
    }
    return direction
      ? `${signalName} (${t.signalDirections[direction]})`
      : signalName;
  }

  const matchedRule = alerts.find((a) => a.alertId === trig.alertId);
  if (matchedRule && matchedRule.condition.kind === "plugin_signal") {
    return formatSignalLabel(matchedRule.condition.signalName, plugin, t);
  }
  return null;
}

export function AlertsAuditPanel({ section = "all" }: AlertsAuditPanelProps = {}) {
  const {
    locale,
    messages: t,
    plugins,
    alerts,
    triggers,
    snapshots = [],
    freezingSnapshot = false,
    focusedReplay = null,
    bars,
    audits,
    inspectedSnapshot,
    createAlertRule,
    pauseAlertRule,
    resumeAlertRule,
    disableAlertRule,
    freezeCurrentSnapshot,
    inspectSnapshot,
    clearInspectedSnapshot,
  } = useWorkbench();

  const [alertName, setAlertName] = useState("");
  const [alertKind, setAlertKind] = useState<AlertConditionKind>("price_cross_above");
  const [alertValue, setAlertValue] = useState("");
  const [selectedPluginId, setSelectedPluginId] = useState("");
  const [selectedSignalName, setSelectedSignalName] = useState("*");
  const [alertError, setAlertError] = useState<string | null>(null);
  const [alertSourceFilter, setAlertSourceFilter] = useState<"ALL" | OutputSource>("ALL");
  const [reasonFilter, setReasonFilter] = useState<"ALL" | SnapshotReason>("ALL");

  const nonDeactivatedAlerts = useMemo(
    () => alerts.filter((a) => resolveAlertStatus(a) !== "deactivated"),
    [alerts],
  );
  const activeAlertsCount = useMemo(
    () => nonDeactivatedAlerts.filter((a) => resolveAlertStatus(a) === "active").length,
    [nonDeactivatedAlerts],
  );
  const visibleAlerts = useMemo(
    () =>
      alertSourceFilter === "ALL"
        ? nonDeactivatedAlerts
        : nonDeactivatedAlerts.filter((a) => resolveAlertSource(a) === alertSourceFilter),
    [nonDeactivatedAlerts, alertSourceFilter],
  );

  const pluginById = useMemo(() => {
    const map = new Map<string, PluginDescriptor>();
    for (const plugin of plugins) {
      map.set(plugin.manifest.id, plugin);
    }
    return map;
  }, [plugins]);

  const signalPlugins = useMemo(
    () =>
      plugins.filter(
        (plugin) =>
          plugin.manifest.signalsSchema !== undefined &&
          Object.keys(plugin.manifest.signalsSchema).length > 0,
      ),
    [plugins],
  );

  const selectedSignalPlugin =
    signalPlugins.find((p) => p.manifest.id === selectedPluginId) ?? signalPlugins[0] ?? null;
  const effectivePluginId = selectedSignalPlugin?.manifest.id ?? "";
  const signalSchemaEntries = useMemo(
    () => Object.entries(selectedSignalPlugin?.manifest.signalsSchema ?? {}),
    [selectedSignalPlugin],
  );
  const effectiveSignalName =
    selectedSignalName === "*" ||
    signalSchemaEntries.some(([name]) => name === selectedSignalName)
      ? selectedSignalName
      : "*";
  const isSelectedPluginDisabled = selectedSignalPlugin?.config?.enabled === false;

  const handleCreateAlert = async (event: FormEvent) => {
    event.preventDefault();
    setAlertError(null);
    if (alertKind === "plugin_signal") {
      if (!alertName.trim() || !effectivePluginId || !effectiveSignalName) {
        setAlertError(t.alertSignalRequiredError);
        return;
      }
      try {
        await createAlertRule({
          name: alertName.trim(),
          kind: "plugin_signal",
          pluginId: effectivePluginId,
          signalName: effectiveSignalName,
        });
        setAlertName("");
      } catch (error) {
        setAlertError(error instanceof Error ? error.message : String(error));
      }
      return;
    }

    if (!alertName.trim() || !alertValue.trim()) {
      setAlertError(t.alertRequiredError);
      return;
    }
    try {
      await createAlertRule({
        name: alertName.trim(),
        kind: alertKind,
        value: alertValue.trim(),
      });
      setAlertName("");
      setAlertValue("");
    } catch (error) {
      setAlertError(error instanceof Error ? error.message : String(error));
    }
  };

  const showAlerts = section === "all" || section === "alerts";
  const showTriggers = section === "all" || section === "triggers";
  const showSnapshots = section === "all" || section === "snapshots";
  const showAudit = section === "all" || section === "audit";

  const filteredSnapshots = useMemo(
    () =>
      reasonFilter === "ALL"
        ? snapshots
        : snapshots.filter((snap) => snap.reason === reasonFilter),
    [snapshots, reasonFilter],
  );

  return (
    <div className="panel-body" data-testid="panel-alerts-audit">
      {showAlerts && (
      <section className="panel-section">
        {section === "all" && (
          <div className="section-header">
            <h3>{t.alertsTitle}</h3>
            <span className="muted-count">{t.activeAlertsCount(activeAlertsCount)}</span>
          </div>
        )}

        <form className="inline-form" onSubmit={(e) => void handleCreateAlert(e)}>
          <input
            type="text"
            className="compact-input"
            placeholder={t.alertNamePlaceholder}
            aria-label={t.alertNameAria}
            value={alertName}
            onChange={(e) => setAlertName(e.target.value)}
          />
          <select
            className="compact-input"
            aria-label={t.alertKindAria}
            value={alertKind}
            onChange={(e) => setAlertKind(e.target.value as AlertConditionKind)}
          >
            <option value="price_cross_above">{t.alertConditions.price_cross_above}</option>
            <option value="price_cross_below">{t.alertConditions.price_cross_below}</option>
            <option value="overlay_touch">{t.alertConditions.overlay_touch}</option>
            <option value="plugin_signal">{t.alertConditions.plugin_signal}</option>
          </select>

          {alertKind === "plugin_signal" ? (
            signalPlugins.length > 0 && (
              <>
                <select
                  className="compact-input alert-select-plugin"
                  data-testid="alert-plugin-select"
                  aria-label={t.alertPluginAria}
                  value={effectivePluginId}
                  onChange={(e) => {
                    setSelectedPluginId(e.target.value);
                    setSelectedSignalName("*");
                  }}
                >
                  {signalPlugins.map((plugin) => {
                    const id = plugin.manifest.id;
                    const displayName = localizePluginDisplayName(
                      locale,
                      id,
                      plugin.manifest.displayName,
                    );
                    const disabledSuffix =
                      plugin.config?.enabled === false
                        ? ` (${t.alertPluginDisabledShort})`
                        : "";
                    return (
                      <option key={id} value={id}>
                        {`${displayName}${disabledSuffix}`}
                      </option>
                    );
                  })}
                </select>
                <select
                  className="compact-input alert-select-signal"
                  data-testid="alert-signal-select"
                  aria-label={t.alertSignalAria}
                  value={effectiveSignalName}
                  onChange={(e) => setSelectedSignalName(e.target.value)}
                >
                  <option value="*">{t.alertSignalAllOption}</option>
                  {signalSchemaEntries.map(([signalName]) => (
                    <option key={signalName} value={signalName}>
                      {formatSignalLabel(signalName, selectedSignalPlugin ?? undefined, t)}
                    </option>
                  ))}
                </select>
              </>
            )
          ) : (
            <input
              type="text"
              className="compact-input price-input"
              placeholder={
                alertKind === "overlay_touch"
                  ? t.alertTargetOverlayPlaceholder
                  : t.alertTargetPricePlaceholder
              }
              aria-label={t.alertTargetAria}
              value={alertValue}
              onChange={(e) => setAlertValue(e.target.value)}
            />
          )}

          <button
            type="submit"
            className="btn-primary btn-xs"
            disabled={alertKind === "plugin_signal" && signalPlugins.length === 0}
          >
            {t.createAlertBtn}
          </button>
        </form>

        {alertKind === "plugin_signal" && signalPlugins.length === 0 && (
          <div className="empty-state alert-empty-signal-plugins" data-testid="empty-signal-plugins">
            {t.emptySignalPlugins}
          </div>
        )}

        {alertKind === "plugin_signal" && isSelectedPluginDisabled && (
          <div
            className="alert-warning-banner"
            role="status"
            data-testid="alert-form-disabled-plugin-warning"
          >
            {t.alertPluginDisabledWarning}
          </div>
        )}

        {alertError && <div className="form-error">{alertError}</div>}

        <div className="source-filter-row alert-source-filter-row" data-testid="alert-source-filters">
          <button
            type="button"
            className={`filter-chip${alertSourceFilter === "ALL" ? " is-active" : ""}`}
            data-testid="alert-source-filter-ALL"
            aria-pressed={alertSourceFilter === "ALL"}
            onClick={() => setAlertSourceFilter("ALL")}
          >
            {t.alertSourceFilterAll}
          </button>
          {OUTPUT_SOURCES.map((source) => {
            const active = alertSourceFilter === source;
            const count = nonDeactivatedAlerts.filter(
              (a) => resolveAlertSource(a) === source,
            ).length;
            return (
              <button
                key={source}
                type="button"
                className={`source-filter-chip source-chip-${source.toLowerCase()}${active ? " is-active" : ""}`}
                data-testid={`alert-source-filter-${source}`}
                aria-pressed={active}
                onClick={() => setAlertSourceFilter(active ? "ALL" : source)}
              >
                <span className={`source-dot source-dot-${source.toLowerCase()}`} aria-hidden="true" />
                <span>{t.outputSources[source]}</span>
                <span className="source-chip-count">{count}</span>
              </button>
            );
          })}
        </div>

        {visibleAlerts.length === 0 ? (
          <div className="empty-state" data-testid="empty-alerts">
            {t.emptyAlerts}
          </div>
        ) : (
          <div className="card-stack">
            {visibleAlerts.map((rule) => {
              const source = resolveAlertSource(rule);
              const status = resolveAlertStatus(rule);
              const pluginRuleCondition =
                rule.condition.kind === "plugin_signal" ? rule.condition : null;
              const referencedPlugin = pluginRuleCondition
                ? pluginById.get(pluginRuleCondition.pluginId)
                : undefined;
              const isReferencedPluginDisabled = referencedPlugin?.config?.enabled === false;
              const localizedPluginName = pluginRuleCondition
                ? localizePluginDisplayName(
                    locale,
                    pluginRuleCondition.pluginId,
                    referencedPlugin?.manifest.displayName ?? pluginRuleCondition.pluginId,
                  )
                : null;
              const localizedSignalLabel = pluginRuleCondition
                ? formatSignalLabel(pluginRuleCondition.signalName, referencedPlugin, t)
                : null;

              return (
                <div
                  className={`item-card alert-card${status === "paused" ? " is-paused" : ""}`}
                  key={rule.alertId}
                  data-testid={`alert-card-${rule.alertId}`}
                >
                  <div className="alert-card-row">
                    <div className="alert-rule-main">
                      <div className="badge-row">
                        <span
                          className={`source-badge source-${source.toLowerCase()}`}
                          data-testid={`alert-source-badge-${rule.alertId}`}
                        >
                          {t.outputSources[source]}
                        </span>
                        <span
                          className={`alert-status-badge status-${status}`}
                          data-testid={`alert-status-badge-${rule.alertId}`}
                        >
                          {t.alertStatuses[status]}
                        </span>
                        {isReferencedPluginDisabled && (
                          <span
                            className="alert-disabled-badge"
                            data-testid={`alert-plugin-disabled-${rule.alertId}`}
                          >
                            {t.alertPluginDisabledBadge}
                          </span>
                        )}
                      </div>
                      <div
                        className="item-title wrap-anywhere"
                        data-testid={`alert-name-${rule.alertId}`}
                      >
                        {rule.name}
                      </div>
                      <div className="item-subtitle mono-small wrap-anywhere">
                        {rule.instrumentId} ({rule.timeframe}) · {t.alertConditions[rule.condition.kind]}
                        {"threshold" in rule.condition ? ` ${rule.condition.threshold}` : ""}
                        {"overlayId" in rule.condition ? ` ${rule.condition.overlayId}` : ""}
                        {pluginRuleCondition
                          ? ` · ${localizedPluginName} (${pluginRuleCondition.pluginId}) · ${localizedSignalLabel}`
                          : ""}
                      </div>
                      {(rule.snapshotId || rule.actorId || rule.traceRef) && (
                        <div className="badge-row alert-attribution-row">
                          {rule.snapshotId && (
                            <button
                              type="button"
                              className="snapshot-link-btn"
                              data-testid={`alert-snapshot-${rule.alertId}`}
                              onClick={() =>
                                void inspectSnapshot(rule.snapshotId!, {
                                  triggerLabel: rule.name,
                                })
                              }
                            >
                              {t.snapshotBtn(rule.snapshotId)}
                            </button>
                          )}
                          {rule.actorId && (
                            <span className="mono-small wrap-anywhere">@{rule.actorId}</span>
                          )}
                          {rule.traceRef && (
                            <span className="mono-small wrap-anywhere">#{rule.traceRef}</span>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="alert-rule-actions">
                      {source === "HUMAN" ? (
                        <>
                          {status === "active" && pauseAlertRule && (
                            <button
                              type="button"
                              className="btn-secondary btn-xs"
                              data-testid={`pause-alert-${rule.alertId}`}
                              onClick={() => void pauseAlertRule(rule.alertId)}
                            >
                              {t.pauseBtn}
                            </button>
                          )}
                          {status === "paused" && resumeAlertRule && (
                            <button
                              type="button"
                              className="btn-primary btn-xs"
                              data-testid={`resume-alert-${rule.alertId}`}
                              onClick={() => void resumeAlertRule(rule.alertId)}
                            >
                              {t.resumeBtn}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn-secondary btn-xs"
                            data-testid={`disable-alert-${rule.alertId}`}
                            onClick={() => void disableAlertRule(rule.alertId)}
                          >
                            {t.disableBtn}
                          </button>
                        </>
                      ) : (
                        <span
                          className="kind-badge alert-source-scope-hint"
                          data-testid={`alert-scope-hint-${rule.alertId}`}
                        >
                          {t.alertSourceScopeHint(t.outputSources[source])}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
      )}

      {showTriggers && (
      <section className="panel-section">
        {section === "all" && (
          <div className="section-header">
            <h3>{t.triggersTitle}</h3>
            <span className="muted-count">{triggers.length}</span>
          </div>
        )}

        {triggers.length === 0 ? (
          <div className="empty-state" data-testid="empty-triggers">
            {t.emptyTriggers}
          </div>
        ) : (
          <div className="card-stack">
            {triggers.slice(0, 10).map((trig) => {
              const triggerPlugin = trig.pluginId ? pluginById.get(trig.pluginId) : undefined;
              const triggerPluginLabel = trig.pluginId
                ? localizePluginDisplayName(
                    locale,
                    trig.pluginId,
                    triggerPlugin?.manifest.displayName ?? trig.pluginId,
                  )
                : null;
              const signalSummary = trig.pluginId
                ? formatTriggerSignalSummary(trig, triggerPlugin, alerts, t)
                : null;

              return (
                <div
                  className="item-card trigger-card"
                  key={trig.triggerId}
                  data-testid={`trigger-card-${trig.triggerId}`}
                >
                  <div className="item-row">
                    <span className="item-title wrap-anywhere">{trig.message}</span>
                    <span className="mono-small trigger-price-label">@ {trig.triggerPrice}</span>
                  </div>
                  {trig.pluginId && (
                    <div
                      className="badge-row"
                      data-testid={`trigger-plugin-meta-${trig.triggerId}`}
                    >
                      <span className="source-badge source-script" title={trig.pluginId}>
                        {triggerPluginLabel}
                      </span>
                      {signalSummary && (
                        <span className="kind-badge wrap-anywhere">{signalSummary}</span>
                      )}
                    </div>
                  )}
                  <div className="item-row">
                    <button
                      type="button"
                      className="snapshot-link-btn"
                      onClick={() =>
                        void inspectSnapshot(trig.snapshotId, {
                          triggerTs: trig.triggerBar?.tsEvent ?? trig.tsTriggered,
                          triggerPrice: trig.triggerPrice,
                          triggerLabel: trig.message,
                        })
                      }
                    >
                      {trig.snapshotId}
                    </button>
                    <span className="muted-count">
                      {new Date(trig.tsTriggered).toISOString().slice(11, 19)}Z
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {inspectedSnapshot && (
          <div className="snapshot-drawer" data-testid="snapshot-inspector">
            <div className="item-row">
              <strong>{t.snapshotInspectorTitle(inspectedSnapshot.snapshotId)}</strong>
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={clearInspectedSnapshot}
              >
                {t.closeBtn}
              </button>
            </div>
            <div className="snapshot-details mono-small">
              <div>
                {inspectedSnapshot.instrumentId} ({inspectedSnapshot.timeframe}) ·{" "}
                {t.localizeSnapshotReason(inspectedSnapshot.reason)}
              </div>
              <div>
                {t.snapshotStats(
                  inspectedSnapshot.barCount,
                  inspectedSnapshot.derivativeCount,
                  new Date(inspectedSnapshot.cutoffTs).toISOString(),
                )}
              </div>
              <div className="wrap-anywhere">SHA-256: {inspectedSnapshot.sha256}</div>
            </div>
          </div>
        )}
      </section>
      )}

      {showSnapshots && (
      <section className="panel-section" data-testid="snapshots-section">
        {section === "all" && (
          <div className="section-header">
            <h3>{t.snapshotsTitle}</h3>
            <span className="muted-count">{t.snapshotsCount(filteredSnapshots.length)}</span>
          </div>
        )}

        <div className="snapshots-toolbar">
          <select
            className="compact-input"
            data-testid="snapshot-reason-filter"
            aria-label={t.snapshotReasonFilterAria}
            value={reasonFilter}
            onChange={(e) => setReasonFilter(e.target.value as "ALL" | SnapshotReason)}
          >
            <option value="ALL">{t.snapshotReasonFilterAll}</option>
            <option value="MANUAL_VIEW">{t.localizeSnapshotReason("MANUAL_VIEW")}</option>
            <option value="ALERT_TRIGGER">{t.localizeSnapshotReason("ALERT_TRIGGER")}</option>
            <option value="AGENT_PROPOSAL">{t.localizeSnapshotReason("AGENT_PROPOSAL")}</option>
            <option value="RESEARCH_AUDIT">{t.localizeSnapshotReason("RESEARCH_AUDIT")}</option>
          </select>
          {freezeCurrentSnapshot && (
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="panel-freeze-snapshot-btn"
              disabled={Boolean(focusedReplay) || freezingSnapshot || bars.length === 0}
              onClick={() => void freezeCurrentSnapshot()}
            >
              {freezingSnapshot ? t.freezingSnapshotBtn : t.snapshotFreezeCurrentBtn}
            </button>
          )}
        </div>

        {filteredSnapshots.length === 0 ? (
          <div className="empty-state" data-testid="empty-snapshots">
            {t.emptySnapshots}
          </div>
        ) : (
          <div className="card-stack">
            {filteredSnapshots.slice(0, 20).map((snap) => {
              const liqCount = snap.liquidationCount ?? 0;
              const obCount = snap.orderBookSummaryCount ?? 0;
              return (
                <div
                  className="item-card trigger-card"
                  key={snap.snapshotId}
                  data-testid={`snapshot-card-${snap.snapshotId}`}
                >
                  <div className="item-row">
                    <button
                      type="button"
                      className="snapshot-link-btn"
                      data-testid={`snapshot-replay-trigger-${snap.snapshotId}`}
                      onClick={() =>
                        void inspectSnapshot(snap.snapshotId, {
                          triggerTs: snap.cutoffTs,
                          triggerLabel: t.localizeSnapshotReason(snap.reason),
                        })
                      }
                    >
                      {snap.snapshotId}
                    </button>
                    <span className="kind-badge">{t.localizeSnapshotReason(snap.reason)}</span>
                  </div>
                  <div className="item-row mono-small">
                    <span>
                      {snap.instrumentId} · {snap.timeframe}
                    </span>
                    <span className="muted-count">
                      {new Date(snap.createdTs).toISOString().slice(0, 19).replace("T", " ")}Z
                    </span>
                  </div>
                  <div className="snapshot-details mono-small">
                    <span>
                      {t.snapshotStats(
                        snap.barCount,
                        snap.derivativeCount,
                        new Date(snap.cutoffTs).toISOString(),
                      )}
                    </span>
                    {(liqCount > 0 || obCount > 0) && (
                      <span> · {t.snapshotMicroStats(liqCount, obCount)}</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {section === "snapshots" && inspectedSnapshot && (
          <div className="snapshot-drawer" data-testid="snapshot-inspector">
            <div className="item-row">
              <strong>{t.snapshotInspectorTitle(inspectedSnapshot.snapshotId)}</strong>
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={clearInspectedSnapshot}
              >
                {t.closeBtn}
              </button>
            </div>
            <div className="snapshot-details mono-small">
              <div>
                {inspectedSnapshot.instrumentId} ({inspectedSnapshot.timeframe}) ·{" "}
                {t.localizeSnapshotReason(inspectedSnapshot.reason)}
              </div>
              <div>
                {t.snapshotStats(
                  inspectedSnapshot.barCount,
                  inspectedSnapshot.derivativeCount,
                  new Date(inspectedSnapshot.cutoffTs).toISOString(),
                )}
              </div>
              <div className="wrap-anywhere">SHA-256: {inspectedSnapshot.sha256}</div>
            </div>
          </div>
        )}
      </section>
      )}

      {showAudit && (
      <section className="panel-section">
        {section === "all" && (
          <div className="section-header">
            <h3>{t.auditTitle}</h3>
            <span className="muted-count">{t.recentAuditsCount(audits.length)}</span>
          </div>
        )}
        {audits.length === 0 ? (
          <div className="empty-state">{t.emptyAudits}</div>
        ) : (
          <div className="audit-list">
            {audits.slice(0, 12).map((rec) => (
              <div className="audit-row" key={rec.requestId}>
                <span className={`audit-decision decision-${rec.decision.toLowerCase()}`}>
                  {t.auditDecisions[rec.decision]}
                </span>
                <span className="mono-small">{t.localizeAuditPrincipal(rec.principal)}</span>
                <span className="mono-small">{rec.action}</span>
                <span className="audit-reason wrap-anywhere">{rec.reason}</span>
              </div>
            ))}
          </div>
        )}
      </section>
      )}
    </div>
  );
}
