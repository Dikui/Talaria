import { useMemo, useState } from "react";
import { ArrowUpRight, Camera, ShieldAlert, X } from "lucide-react";
import type { AnalysisConclusion, DecisionOpsSummary } from "@talaria/types";
import {
  classifyConclusionMarkGroup,
  isHardGateBlockedConclusion,
  resolveConclusionTimestamp,
  resolveHardGateBlockReason,
  type AgentTrajectoryGroupId,
  type FloatingInspectorDockSide,
} from "../../chart/agent-trajectory.js";
import type { SystemModeBandProjection } from "../../chart/system-mode-bands.js";
import { formatLocalTimestamp } from "../lib/format.js";
import { getWorkbenchMessages, type WorkbenchLocale } from "../lib/i18n.js";
import { DecisionGateStrip } from "./DecisionGateStrip.js";

export type TrajectoryInspectorTab = "judgment" | "ops" | "json";

export interface AgentTrajectoryInspectorProps {
  readonly conclusion: AnalysisConclusion;
  readonly locale: WorkbenchLocale;
  readonly dockSide: FloatingInspectorDockSide;
  readonly onClose: () => void;
  readonly onEnterSnapshotReplay: (conclusion: AnalysisConclusion) => void;
  readonly onOpenInAudit: (conclusionId: string) => void;
  readonly ghostSetupVisible?: boolean;
  readonly showModeBandOffset?: boolean;
}

const OPS_FIELDS: readonly (keyof DecisionOpsSummary)[] = [
  "readCalls",
  "snapshotFrozen",
  "overlaysUpserted",
  "overlaysDeactivated",
  "alertsUpserted",
  "alertsControlled",
  "previewSizingCalled",
  "ordersSubmitted",
  "toolErrors",
];

const GROUP_BADGE_COLORS: Readonly<Record<AgentTrajectoryGroupId, string>> = {
  trade: "#10b981",
  gate: "#f59e0b",
  setup: "#a855f7",
  noise: "#64748b",
};

/**
 * Auto-dodging floating inspector anchored top-left or top-right opposite the
 * selected conclusion's bar inside the chart viewport, with a safe top offset
 * clear of mode-band header pills.
 */
export function AgentTrajectoryInspector({
  conclusion,
  locale,
  dockSide,
  onClose,
  onEnterSnapshotReplay,
  onOpenInAudit,
  showModeBandOffset = true,
}: AgentTrajectoryInspectorProps) {
  const [activeTab, setActiveTab] = useState<TrajectoryInspectorTab>("judgment");
  const msgs = getWorkbenchMessages(locale);
  const dt = msgs.decisionTrace;
  const ui = msgs.trajectoryUi;
  const ins = ui.inspector;

  const group = classifyConclusionMarkGroup(conclusion);
  const trace = conclusion.decisionTrace;
  const hasSnapshot = conclusion.snapshotIds.length > 0;
  const setup = trace?.consideredSetup;
  const isGateBlocked = isHardGateBlockedConclusion(conclusion);
  const blockReason = resolveHardGateBlockReason(conclusion);
  const ts = resolveConclusionTimestamp(conclusion);

  const traceJson = useMemo(
    () => (trace ? JSON.stringify(trace, null, 2) : null),
    [trace],
  );

  const opsEntries = useMemo(() => {
    const ops = trace?.opsSummary;
    if (!ops) return [];
    return OPS_FIELDS.filter((key) => ops[key] !== undefined).map((key) => {
      const value = ops[key];
      return {
        key,
        label: ins.opsLabels[key],
        value:
          typeof value === "boolean"
            ? value
              ? ins.boolYes
              : ins.boolNo
            : String(value),
        isAlert: key === "toolErrors" && typeof value === "number" && value > 0,
      };
    });
  }, [ins.boolNo, ins.boolYes, ins.opsLabels, trace?.opsSummary]);

  const verdictLabel =
    msgs.benchmarkUi.audit.conclusionVerdicts[conclusion.verdict] ?? conclusion.verdict;
  const actionLabel = trace ? dt.actionTags[trace.actionTag] : null;
  const groupLabel = dt.markGroups[group];

  return (
    <aside
      className={`agent-traj-inspector is-dock-${dockSide}${showModeBandOffset ? " has-band-offset" : ""}`}
      data-testid="agent-traj-inspector"
      data-dock-side={dockSide}
      data-conclusion-id={conclusion.conclusionId}
      role="region"
      aria-label={conclusion.title}
    >
      <div className="agent-traj-inspector-header">
        <div className="agent-traj-inspector-badges">
          <span
            className="agent-traj-group-badge"
            style={{
              borderColor: GROUP_BADGE_COLORS[group],
              color: GROUP_BADGE_COLORS[group],
            }}
          >
            {groupLabel}
          </span>
          {actionLabel && (
            <span className="agent-traj-action-badge" data-testid="agent-traj-action-badge">
              {actionLabel}
            </span>
          )}
          <span className="agent-traj-verdict-badge">{verdictLabel}</span>
        </div>
        <button
          type="button"
          className="agent-traj-icon-close"
          data-testid="agent-traj-inspector-close"
          aria-label={ui.closeLabel}
          onClick={onClose}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>

      <div className="agent-traj-inspector-title-row">
        <h3 className="agent-traj-inspector-title" title={conclusion.title}>
          {conclusion.title}
        </h3>
        <span className="agent-traj-inspector-ts">{formatLocalTimestamp(ts)}</span>
      </div>

      <div
        className="agent-traj-inspector-tabs"
        role="tablist"
        aria-label={ui.menuTitle}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "judgment"}
          className={`agent-traj-tab${activeTab === "judgment" ? " is-active" : ""}`}
          data-testid="agent-traj-tab-judgment"
          onClick={() => setActiveTab("judgment")}
        >
          {ins.tabJudgment}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "ops"}
          className={`agent-traj-tab${activeTab === "ops" ? " is-active" : ""}`}
          data-testid="agent-traj-tab-ops"
          onClick={() => setActiveTab("ops")}
        >
          {ins.tabOps}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "json"}
          className={`agent-traj-tab${activeTab === "json" ? " is-active" : ""}`}
          data-testid="agent-traj-tab-json"
          onClick={() => setActiveTab("json")}
        >
          {ins.tabJson}
        </button>
      </div>

      <div className="agent-traj-inspector-body">
        {activeTab === "judgment" && (
          <div
            className="agent-traj-tab-panel"
            role="tabpanel"
            data-testid="agent-traj-panel-judgment"
          >
            {trace ? (
              <>
                <DecisionGateStrip conclusion={conclusion} locale={locale} compact />

                {setup && (
                  <div
                    className="agent-traj-setup-card"
                    data-testid="agent-traj-inspector-setup"
                  >
                    <div className="agent-traj-setup-card-head">
                      <span
                        className={`agent-traj-dir-tag is-${setup.direction}`}
                      >
                        {setup.direction === "long"
                          ? ui.ghostSetup.longLabel
                          : ui.ghostSetup.shortLabel}
                      </span>
                      <span className="agent-traj-setup-rr">
                        {ui.ghostSetup.rrLabel(setup.rewardToRisk, setup.minRequiredRR)}
                      </span>
                    </div>
                    <div className="agent-traj-setup-prices">
                      <span>{ui.ghostSetup.entryLabel(setup.entryPrice)}</span>
                      <span className="is-tp">{ui.ghostSetup.targetLabel(setup.targetPrice)}</span>
                      <span className="is-sl">{ui.ghostSetup.stopLabel(setup.stopLossPrice)}</span>
                    </div>
                    {setup.rejectionReason && (
                      <div className="agent-traj-setup-reject">
                        {ui.ghostSetup.rejectedPrefix}
                        {setup.rejectionReason}
                      </div>
                    )}
                  </div>
                )}

                {isGateBlocked && (
                  <div
                    className="agent-traj-block-card"
                    data-testid="agent-traj-inspector-gate-block"
                  >
                    <ShieldAlert size={13} aria-hidden="true" />
                    <span>{blockReason ?? ui.gateShield.fallbackReason}</span>
                  </div>
                )}
              </>
            ) : (
              <div
                className="agent-traj-legacy-notice"
                data-testid="agent-traj-legacy-notice"
              >
                {ins.legacyNotice}
              </div>
            )}

            <p className="agent-traj-summary">{conclusion.summary}</p>

            {conclusion.keyFindings.length > 0 && (
              <div className="agent-traj-findings">
                <div className="agent-traj-findings-label">{ins.keyFindingsLabel}</div>
                <ul>
                  {conclusion.keyFindings.map((finding, idx) => (
                    <li key={idx}>{finding}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {activeTab === "ops" && (
          <div
            className="agent-traj-tab-panel"
            role="tabpanel"
            data-testid="agent-traj-panel-ops"
          >
            {opsEntries.length > 0 ? (
              <div className="agent-traj-ops-grid">
                {opsEntries.map((entry) => (
                  <div
                    key={entry.key}
                    className={`agent-traj-ops-cell${entry.isAlert ? " is-alert" : ""}`}
                    data-testid={`agent-traj-op-${entry.key}`}
                  >
                    <span className="agent-traj-ops-label">{entry.label}</span>
                    <strong className="agent-traj-ops-value">{entry.value}</strong>
                  </div>
                ))}
              </div>
            ) : (
              <div className="agent-traj-legacy-notice">{ins.noOpsNotice}</div>
            )}
          </div>
        )}

        {activeTab === "json" && (
          <div
            className="agent-traj-tab-panel"
            role="tabpanel"
            data-testid="agent-traj-panel-json"
          >
            <div className="agent-traj-json-note">{ins.zeroCotNote}</div>
            {traceJson ? (
              <pre className="agent-traj-json-pre" data-testid="agent-traj-json-pre">
                {traceJson}
              </pre>
            ) : (
              <div className="agent-traj-legacy-notice">{ins.noJsonNotice}</div>
            )}
          </div>
        )}
      </div>

      <div className="agent-traj-inspector-actions">
        <button
          type="button"
          className="btn-primary btn-xs agent-traj-cta"
          data-testid="agent-traj-snapshot-replay-btn"
          disabled={!hasSnapshot}
          title={hasSnapshot ? conclusion.snapshotIds[0] : ins.snapshotReplayUnavailable}
          onClick={() => onEnterSnapshotReplay(conclusion)}
        >
          <Camera size={12} aria-hidden="true" />
          <span>{ins.snapshotReplayBtn}</span>
        </button>
        <button
          type="button"
          className="btn-secondary btn-xs agent-traj-cta"
          data-testid="agent-traj-open-audit-btn"
          onClick={() => onOpenInAudit(conclusion.conclusionId)}
        >
          <span>{ins.openInAuditBtn}</span>
          <ArrowUpRight size={12} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}

export interface AgentTrajectoryClusterPickerProps {
  readonly items: readonly AnalysisConclusion[];
  readonly locale: WorkbenchLocale;
  readonly onSelect: (conclusion: AnalysisConclusion) => void;
  readonly onClose: () => void;
}

/**
 * Popover listing every run contained in a clicked multi-mark Vela cluster so
 * the trader can jump straight into any run's floating inspector.
 */
export function AgentTrajectoryClusterPicker({
  items,
  locale,
  onSelect,
  onClose,
}: AgentTrajectoryClusterPickerProps) {
  const msgs = getWorkbenchMessages(locale);
  const dt = msgs.decisionTrace;
  const ui = msgs.trajectoryUi;

  return (
    <div
      className="agent-traj-cluster-picker"
      data-testid="agent-traj-cluster-picker"
      role="dialog"
      aria-label={ui.clusterPickerTitle(items.length)}
    >
      <div className="agent-traj-cluster-header">
        <span>{ui.clusterPickerTitle(items.length)}</span>
        <button
          type="button"
          className="agent-traj-icon-close"
          data-testid="agent-traj-cluster-close"
          aria-label={ui.closeLabel}
          onClick={onClose}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>
      <div className="agent-traj-cluster-list">
        {items.map((item) => {
          const group = classifyConclusionMarkGroup(item);
          const actionTag = item.decisionTrace?.actionTag;
          return (
            <button
              key={item.conclusionId}
              type="button"
              className="agent-traj-cluster-item"
              data-testid={`agent-traj-cluster-item-${item.conclusionId}`}
              onClick={() => onSelect(item)}
            >
              <span
                className="agent-traj-group-dot"
                style={{ background: GROUP_BADGE_COLORS[group] }}
                aria-hidden="true"
              />
              <span className="agent-traj-cluster-item-main">
                <span className="agent-traj-cluster-item-title">{item.title}</span>
                <span className="agent-traj-cluster-item-meta">
                  {dt.markGroups[group]}
                  {actionTag ? ` · ${dt.actionTags[actionTag]}` : ""} ·{" "}
                  {formatLocalTimestamp(resolveConclusionTimestamp(item))}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface AgentTrajectoryModeBandLabelsProps {
  readonly bands: readonly SystemModeBandProjection[];
  readonly locale: WorkbenchLocale;
}

/**
 * Compact top-edge header pills accompanying Vela `Background` bands for
 * non-`ACTIVE` `SystemTradingMode` windows (`LATCHED_STOP`, `ANALYSIS_ONLY`,
 * `REDUCING`).
 */
export function AgentTrajectoryModeBandLabels({
  bands,
  locale,
}: AgentTrajectoryModeBandLabelsProps) {
  if (bands.length === 0) return null;
  const ui = getWorkbenchMessages(locale).trajectoryUi.modeBand;

  return (
    <div
      className="agent-traj-mode-band-strip"
      data-testid="agent-traj-mode-band-strip"
      aria-live="polite"
    >
      {bands.slice(-4).map((band) => (
        <span
          key={band.id}
          className={`agent-traj-mode-pill is-${band.mode.toLowerCase()}`}
          data-testid={`agent-traj-mode-pill-${band.mode}`}
          style={{ borderColor: band.accentColor, color: band.accentColor }}
          title={`${band.label} · ${ui.reasonPrefix}${band.reason} · ${ui.actorPrefix}${band.actorId}`}
        >
          <span
            className="agent-traj-mode-pill-dot"
            style={{ background: band.accentColor }}
            aria-hidden="true"
          />
          <span>{band.label}</span>
        </span>
      ))}
    </div>
  );
}

export interface AgentTrajectoryOverlayBadgesProps {
  readonly conclusion: AnalysisConclusion;
  readonly locale: WorkbenchLocale;
  readonly showGhostSetup: boolean;
  readonly dockSide: FloatingInspectorDockSide;
}

/**
 * Semi-opaque surface-backed label pills for the active read-only dashed
 * `PositionTool` ghost setup box (so candles never obscure text), OR a compact
 * localized gate shield badge when a conclusion is hard-blocked without a
 * `consideredSetup`.
 */
export function AgentTrajectoryOverlayBadges({
  conclusion,
  locale,
  showGhostSetup,
  dockSide,
}: AgentTrajectoryOverlayBadgesProps) {
  const ui = getWorkbenchMessages(locale).trajectoryUi;
  const setup = showGhostSetup ? conclusion.decisionTrace?.consideredSetup : undefined;
  const isBlocked = !setup && isHardGateBlockedConclusion(conclusion);

  if (!setup && !isBlocked) return null;

  const oppositeSide: FloatingInspectorDockSide = dockSide === "left" ? "right" : "left";

  if (setup) {
    return (
      <div
        className={`agent-traj-ghost-pills is-side-${oppositeSide}`}
        data-testid="agent-traj-ghost-pills"
        data-direction={setup.direction}
        role="status"
      >
        <div className="agent-traj-ghost-pill-row">
          <span className={`agent-traj-ghost-pill is-dir-${setup.direction}`}>
            {setup.direction === "long"
              ? ui.ghostSetup.longLabel
              : ui.ghostSetup.shortLabel}
          </span>
          <span className="agent-traj-ghost-pill">
            {ui.ghostSetup.rrLabel(setup.rewardToRisk, setup.minRequiredRR)}
          </span>
          <span className="agent-traj-ghost-pill is-tp">
            {ui.ghostSetup.targetLabel(setup.targetPrice)}
          </span>
          <span className="agent-traj-ghost-pill is-sl">
            {ui.ghostSetup.stopLabel(setup.stopLossPrice)}
          </span>
        </div>
        <span className="agent-traj-ghost-readonly">{ui.ghostSetup.readonlyHint}</span>
      </div>
    );
  }

  return (
    <div
      className={`agent-traj-gate-shield is-side-${oppositeSide}`}
      data-testid="agent-traj-gate-shield"
      role="status"
    >
      <ShieldAlert size={13} aria-hidden="true" />
      <strong>{ui.gateShield.badgeLabel}</strong>
      <span className="agent-traj-gate-shield-reason">
        {resolveHardGateBlockReason(conclusion) ?? ui.gateShield.fallbackReason}
      </span>
    </div>
  );
}
