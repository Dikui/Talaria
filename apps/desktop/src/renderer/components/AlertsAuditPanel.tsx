import { useState, type FormEvent } from "react";
import { useWorkbench } from "../context/WorkbenchContext.js";

export interface AlertsAuditPanelProps {
  readonly section?: "all" | "alerts" | "triggers" | "audit";
}

export function AlertsAuditPanel({ section = "all" }: AlertsAuditPanelProps = {}) {
  const {
    messages: t,
    alerts,
    triggers,
    audits,
    inspectedSnapshot,
    createAlertRule,
    disableAlertRule,
    inspectSnapshot,
    clearInspectedSnapshot,
  } = useWorkbench();

  const [alertName, setAlertName] = useState("");
  const [alertKind, setAlertKind] = useState<
    "price_cross_above" | "price_cross_below" | "overlay_touch"
  >("price_cross_above");
  const [alertValue, setAlertValue] = useState("");
  const [alertError, setAlertError] = useState<string | null>(null);

  const activeAlerts = alerts.filter((a) => a.enabled);

  const handleCreateAlert = async (event: FormEvent) => {
    event.preventDefault();
    setAlertError(null);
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
  const showAudit = section === "all" || section === "audit";

  return (
    <div className="panel-body" data-testid="panel-alerts-audit">
      {showAlerts && (
      <section className="panel-section">
        {section === "all" && (
          <div className="section-header">
            <h3>{t.alertsTitle}</h3>
            <span className="muted-count">{t.activeAlertsCount(activeAlerts.length)}</span>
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
            onChange={(e) =>
              setAlertKind(
                e.target.value as "price_cross_above" | "price_cross_below" | "overlay_touch",
              )
            }
          >
            <option value="price_cross_above">{t.alertConditions.price_cross_above}</option>
            <option value="price_cross_below">{t.alertConditions.price_cross_below}</option>
            <option value="overlay_touch">{t.alertConditions.overlay_touch}</option>
          </select>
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
          <button type="submit" className="btn-primary btn-xs">
            {t.createAlertBtn}
          </button>
        </form>
        {alertError && <div className="form-error">{alertError}</div>}

        {activeAlerts.length === 0 ? (
          <div className="empty-state" data-testid="empty-alerts">
            {t.emptyAlerts}
          </div>
        ) : (
          <div className="card-stack">
            {activeAlerts.map((rule) => (
              <div className="item-card" key={rule.alertId}>
                <div className="item-row">
                  <div>
                    <div className="item-title wrap-anywhere">{rule.name}</div>
                    <div className="item-subtitle mono-small">
                      {rule.instrumentId} ({rule.timeframe}) · {t.alertConditions[rule.condition.kind]}
                      {"threshold" in rule.condition ? ` ${rule.condition.threshold}` : ""}
                      {"overlayId" in rule.condition ? ` ${rule.condition.overlayId}` : ""}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    onClick={() => void disableAlertRule(rule.alertId)}
                  >
                    {t.disableBtn}
                  </button>
                </div>
              </div>
            ))}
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
          <div className="empty-state">{t.emptyTriggers}</div>
        ) : (
          <div className="card-stack">
            {triggers.slice(0, 10).map((trig) => (
              <div className="item-card trigger-card" key={trig.triggerId}>
                <div className="item-row">
                  <span className="item-title wrap-anywhere">{trig.message}</span>
                  <span className="mono-small">@ {trig.triggerPrice}</span>
                </div>
                <div className="item-row">
                  <button
                    type="button"
                    className="snapshot-link-btn"
                    onClick={() => void inspectSnapshot(trig.snapshotId)}
                  >
                    {trig.snapshotId}
                  </button>
                  <span className="muted-count">
                    {new Date(trig.tsTriggered).toISOString().slice(11, 19)}Z
                  </span>
                </div>
              </div>
            ))}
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
