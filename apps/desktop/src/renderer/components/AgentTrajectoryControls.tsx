import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Sparkles } from "lucide-react";
import {
  AGENT_TRAJECTORY_CHILD_GROUPS,
  AGENT_TRAJECTORY_PARENT_GROUP_ID,
  type AgentTrajectoryGroupId,
  type AgentTrajectoryPrefs,
  type AgentTrajectorySubLayers,
} from "../../chart/agent-trajectory.js";
import { getWorkbenchMessages, type WorkbenchLocale } from "../lib/i18n.js";

export interface AgentTrajectoryControlsProps {
  readonly locale: WorkbenchLocale;
  readonly prefs: AgentTrajectoryPrefs;
  readonly groupCounts: Readonly<Record<AgentTrajectoryGroupId, number>>;
  readonly visibleEventCount: number;
  readonly activeEventIndex: number;
  readonly onToggleMaster: () => void;
  readonly onToggleGroup: (groupId: AgentTrajectoryGroupId) => void;
  readonly onToggleSubLayer: (key: keyof AgentTrajectorySubLayers) => void;
  readonly onStep: (delta: -1 | 1) => void;
}

const SUB_LAYER_KEYS: readonly (keyof AgentTrajectorySubLayers)[] = [
  "ghostSetup",
  "runAlerts",
  "floatingInspector",
  "modeBands",
];

const GROUP_DOT_COLORS: Readonly<Record<AgentTrajectoryGroupId, string>> = {
  trade: "#10b981",
  gate: "#f59e0b",
  setup: "#a855f7",
  noise: "#64748b",
};

/**
 * Compact toolbar cluster housing the single `AI 轨迹` Split Button (left half:
 * persisted master toggle; right `▾`: mark group hierarchy & sub-layer popover)
 * plus `◀ / ▶` stepping over currently visible key events only.
 */
export function AgentTrajectoryControls({
  locale,
  prefs,
  groupCounts,
  visibleEventCount,
  activeEventIndex,
  onToggleMaster,
  onToggleGroup,
  onToggleSubLayer,
  onStep,
}: AgentTrajectoryControlsProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const msgs = getWorkbenchMessages(locale);
  const ui = msgs.trajectoryUi;
  const groupLabels = msgs.decisionTrace.markGroups;

  const visibleTotal = AGENT_TRAJECTORY_CHILD_GROUPS.reduce(
    (sum, g) => sum + (prefs.groups[g] ? groupCounts[g] : 0),
    0,
  );

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  const stepDisabled = !prefs.masterVisible || visibleEventCount === 0;
  const canStepPrev =
    !stepDisabled && (activeEventIndex < 0 || activeEventIndex > 0);
  const canStepNext =
    !stepDisabled &&
    (activeEventIndex < 0 || activeEventIndex < visibleEventCount - 1);

  return (
    <div
      ref={rootRef}
      className={`agent-trajectory-controls${prefs.masterVisible ? " is-on" : " is-off"}`}
      data-testid="agent-trajectory-controls"
      data-master-visible={prefs.masterVisible ? "true" : "false"}
    >
      <div
        className={`agent-traj-split-btn${prefs.masterVisible ? " is-active" : ""}`}
        role="group"
        aria-label={ui.splitLabel}
      >
        <button
          type="button"
          className="agent-traj-split-main"
          data-testid="agent-traj-master-toggle"
          aria-pressed={prefs.masterVisible}
          title={prefs.masterVisible ? ui.masterToggleOnTitle : ui.masterToggleOffTitle}
          onClick={onToggleMaster}
        >
          <span
            className={`agent-traj-dot${prefs.masterVisible ? " is-on" : ""}`}
            aria-hidden="true"
          />
          <Sparkles size={12} aria-hidden="true" />
          <span className="agent-traj-split-label">{ui.splitLabel}</span>
          {visibleTotal > 0 && (
            <span className="agent-traj-split-count" data-testid="agent-traj-visible-count">
              {visibleTotal}
            </span>
          )}
        </button>
        <button
          type="button"
          className="agent-traj-split-caret"
          data-testid="agent-traj-menu-toggle"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={ui.menuButtonAria}
          onClick={() => setMenuOpen((prev) => !prev)}
        >
          <ChevronDown size={12} aria-hidden="true" />
        </button>
      </div>

      <div className="agent-traj-stepper" role="group" aria-label={ui.splitLabel}>
        <button
          type="button"
          className="agent-traj-step-btn"
          data-testid="agent-traj-step-prev"
          disabled={!canStepPrev}
          aria-label={ui.prevKeyEvent}
          title={stepDisabled ? ui.noKeyEvents : ui.prevKeyEvent}
          onClick={() => onStep(-1)}
        >
          <ChevronLeft size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="agent-traj-step-btn"
          data-testid="agent-traj-step-next"
          disabled={!canStepNext}
          aria-label={ui.nextKeyEvent}
          title={stepDisabled ? ui.noKeyEvents : ui.nextKeyEvent}
          onClick={() => onStep(1)}
        >
          <ChevronRight size={13} aria-hidden="true" />
        </button>
      </div>

      {menuOpen && (
        <div
          className="agent-traj-popover"
          data-testid="agent-traj-menu-popover"
          role="menu"
          aria-label={ui.menuTitle}
        >
          <div className="agent-traj-popover-header">{ui.menuTitle}</div>

          <div className="agent-traj-popover-section">
            <div className="agent-traj-popover-section-title">
              {ui.groupsSectionTitle}
            </div>
            <label
              className="agent-traj-check-row is-parent"
              data-testid={`agent-traj-group-${AGENT_TRAJECTORY_PARENT_GROUP_ID}`}
            >
              <input
                type="checkbox"
                checked={prefs.masterVisible}
                onChange={onToggleMaster}
              />
              <span className="agent-traj-check-label">
                {groupLabels.agent_trajectory}
              </span>
              <span className="agent-traj-check-count">
                {AGENT_TRAJECTORY_CHILD_GROUPS.reduce((s, g) => s + groupCounts[g], 0)}
              </span>
            </label>
            <div className="agent-traj-child-groups">
              {AGENT_TRAJECTORY_CHILD_GROUPS.map((groupId) => {
                const checked = prefs.groups[groupId];
                return (
                  <label
                    key={groupId}
                    className={`agent-traj-check-row is-child${prefs.masterVisible ? "" : " is-dimmed"}`}
                    data-testid={`agent-traj-group-row-${groupId}`}
                  >
                    <input
                      type="checkbox"
                      data-testid={`agent-traj-group-checkbox-${groupId}`}
                      checked={checked}
                      onChange={() => onToggleGroup(groupId)}
                    />
                    <span
                      className="agent-traj-group-dot"
                      style={{ background: GROUP_DOT_COLORS[groupId] }}
                      aria-hidden="true"
                    />
                    <span className="agent-traj-check-label">
                      {groupLabels[groupId]}
                    </span>
                    <span className="agent-traj-check-count">
                      {groupCounts[groupId]}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="agent-traj-popover-section">
            <div className="agent-traj-popover-section-title">
              {ui.subLayersSectionTitle}
            </div>
            {SUB_LAYER_KEYS.map((key) => (
              <label
                key={key}
                className={`agent-traj-check-row${prefs.masterVisible ? "" : " is-dimmed"}`}
              >
                <input
                  type="checkbox"
                  data-testid={`agent-traj-sublayer-${key}`}
                  checked={prefs.subLayers[key]}
                  onChange={() => onToggleSubLayer(key)}
                />
                <span className="agent-traj-check-label">{ui.subLayers[key]}</span>
              </label>
            ))}
          </div>

          <div className="agent-traj-popover-note">{ui.independentNote}</div>
        </div>
      )}
    </div>
  );
}
