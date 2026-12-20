import type { AnalysisConclusion, DecisionGateStatus } from "@talaria/types";
import { normalizeSixGates } from "../../chart/agent-trajectory.js";
import { getWorkbenchMessages, type WorkbenchLocale } from "../lib/i18n.js";

export interface DecisionGateStripProps {
  readonly conclusion: AnalysisConclusion;
  readonly locale: WorkbenchLocale;
  readonly compact?: boolean;
  readonly testId?: string;
}

const STATUS_SYMBOL: Readonly<Record<DecisionGateStatus, string>> = {
  PASS: "✓",
  WARN: "!",
  BLOCK: "×",
  SKIP: "–",
};

/**
 * Reusable 6-gate pipeline pill strip (`TRIGGER`, `SYSTEM_HEALTH`, `REGIME`,
 * `STRUCTURE`, `SIZING`, `OUTPUT`) shared by the Trade floating inspector and
 * the Audit conclusions workspace.
 */
export function DecisionGateStrip({
  conclusion,
  locale,
  compact = false,
  testId = "decision-gate-strip",
}: DecisionGateStripProps) {
  const dt = getWorkbenchMessages(locale).decisionTrace;
  const gates = normalizeSixGates(conclusion);

  return (
    <div
      className={`decision-gate-strip${compact ? " is-compact" : ""}`}
      data-testid={testId}
      role="list"
    >
      {gates.map(({ stage, record }) => {
        const stageLabel = dt.gateStages[stage];
        const status = record?.status ?? "SKIP";
        const statusLabel = dt.gateStatuses[status];
        const title = record
          ? `${stageLabel} · ${statusLabel}: ${record.summary}${record.detail ? ` — ${record.detail}` : ""}`
          : `${stageLabel} · ${statusLabel}`;

        return (
          <div
            key={stage}
            className={`decision-gate-pill is-${status.toLowerCase()}${record ? "" : " is-missing"}`}
            data-testid={`decision-gate-pill-${stage}`}
            data-gate-status={status}
            role="listitem"
            title={title}
          >
            <span className="decision-gate-pill-icon" aria-hidden="true">
              {STATUS_SYMBOL[status]}
            </span>
            <span className="decision-gate-pill-stage">{stageLabel}</span>
            {!compact && (
              <span className="decision-gate-pill-status">{statusLabel}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}
