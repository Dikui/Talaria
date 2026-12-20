import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Crosshair } from "lucide-react";
import {
  TIMEFRAMES,
  type AnalysisConclusion,
  type BarRecord,
  type DecisionGateStage,
  type DecisionGateStatus,
  type DecisionOpsSummary,
  type SubAccountConfig,
  type SystemTradingMode,
  type Timeframe,
} from "@talaria/types";
import {
  normalizeSixGates,
  resolveConclusionTimestamp,
} from "../../chart/agent-trajectory.js";
import {
  COUNTERFACTUAL_HORIZONS_HOURS,
  STAGE_ORDER,
  TALARIA_DEFAULT_RISK_GUARDRAILS,
  computeDecisionGateFunnel,
  computeZeroLookaheadCounterfactual,
  detectRuleConfigConflicts,
  type CounterfactualHorizonResult,
} from "../../chart/audit-trajectory.js";
import { formatLocalTimestamp, timeframeToMs } from "../lib/format.js";
import type { WorkbenchLocale, WorkbenchMessages } from "../lib/i18n.js";
import { DecisionGateStrip } from "./DecisionGateStrip.js";

type PipelineViewMode = "single" | "funnel";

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

export interface AuditConclusionsTrajectoryViewProps {
  readonly allConclusions: readonly AnalysisConclusion[];
  readonly filteredConclusions: readonly AnalysisConclusion[];
  readonly selectedConclusionId: string | null;
  readonly focusedConclusionId: string | null;
  readonly onSelectConclusion: (conclusionId: string) => void;
  readonly blockedStageFilter: "ALL" | DecisionGateStage;
  readonly onBlockedStageFilterChange: (stage: "ALL" | DecisionGateStage) => void;
  readonly activeSubAccount: SubAccountConfig | null;
  readonly systemMode: SystemTradingMode;
  readonly locale: WorkbenchLocale;
  readonly messages: WorkbenchMessages;
  readonly bars: readonly BarRecord[];
  readonly activeTimeframe: Timeframe;
  readonly queryCounterfactualBars?: (input: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly cutoffTs?: number;
    readonly limitBars?: number;
  }) => Promise<readonly BarRecord[]>;
  readonly onJumpToTrade: (conclusion: AnalysisConclusion) => void;
  readonly onInspectSnapshot: (conclusion: AnalysisConclusion, snapshotId: string) => void;
}

function formatPct(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "");
}

function formatSignedPct(value: number): string {
  const fixed = value.toFixed(2);
  return value > 0 ? `+${fixed}%` : `${fixed}%`;
}

function formatPrice(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1000) return value.toFixed(1);
  if (Math.abs(value) >= 1) return value.toFixed(2);
  return value.toFixed(6);
}

function resolveStageRuleContract(
  stage: DecisionGateStage,
  subAccount: SubAccountConfig | null,
  systemMode: SystemTradingMode,
  t: WorkbenchMessages,
): string {
  const rc = t.benchmarkUi.audit.auditTrajectory.ruleContracts;
  const d = TALARIA_DEFAULT_RISK_GUARDRAILS;
  const modeLabel = t.decisionTrace.systemModes[systemMode];
  switch (stage) {
    case "TRIGGER":
      return rc.trigger;
    case "SYSTEM_HEALTH":
      return subAccount
        ? rc.systemHealth(
            modeLabel,
            subAccount.dailyLossLimitPct,
            subAccount.peakDrawdownHardPct,
          )
        : rc.systemHealthNoAccount(
            modeLabel,
            String(d.dailyLossLimitPct),
            String(d.peakDrawdownHardPct),
          );
    case "REGIME":
      return rc.regime(
        subAccount?.highVolPercentileThreshold ?? String(d.highVolPercentileThreshold),
        subAccount?.highVolRiskScale ?? String(d.highVolRiskScale),
      );
    case "STRUCTURE":
      return rc.structure(subAccount?.minNetRR ?? String(d.minNetRR));
    case "SIZING":
      return rc.sizing(
        subAccount?.maxCompositeLeverage ?? String(d.maxCompositeLeverage),
        subAccount?.defaultRUnitPct ?? String(d.defaultRUnitPct),
        subAccount?.maxSingleRPct ?? String(d.maxSingleRPct),
        subAccount?.liqSafetyBufferPct ?? String(d.liqSafetyBufferPct),
      );
    case "OUTPUT":
      return rc.output;
  }
}

function CounterfactualHorizonCard({
  result,
  messages,
}: {
  readonly result: CounterfactualHorizonResult;
  readonly messages: WorkbenchMessages;
}) {
  const at = messages.benchmarkUi.audit.auditTrajectory;
  const testIdBase = `audit-counterfactual-${result.horizonHours}h`;

  if (result.insufficientSample) {
    return (
      <div className="audit-cf-card is-insufficient" data-testid={testIdBase}>
        <div className="audit-cf-head">
          <span className="audit-cf-horizon">
            {at.counterfactualHorizonLabel(result.horizonHours)}
          </span>
          <span
            className="kind-badge audit-cf-insufficient-badge"
            data-testid={`${testIdBase}-insufficient`}
          >
            {at.counterfactualInsufficient}
          </span>
        </div>
        <p className="audit-cf-hint">{at.counterfactualInsufficientHint}</p>
      </div>
    );
  }

  const returnPct = result.returnPct ?? 0;
  const mfePct = result.maxFavorablePct ?? 0;
  const maePct = result.maxDrawdownPct ?? 0;
  const scaleMax = Math.max(0.5, mfePct, Math.abs(maePct));
  const mfeWidth = Math.min(100, (mfePct / scaleMax) * 100);
  const maeWidth = Math.min(100, (Math.abs(maePct) / scaleMax) * 100);

  return (
    <div className="audit-cf-card" data-testid={testIdBase}>
      <div className="audit-cf-head">
        <span className="audit-cf-horizon">
          {at.counterfactualHorizonLabel(result.horizonHours)}
        </span>
        <strong
          className={`mono-small ${returnPct > 0 ? "is-up" : returnPct < 0 ? "is-down" : ""}`}
          data-testid={`${testIdBase}-return`}
        >
          {formatSignedPct(returnPct)}
        </strong>
      </div>

      <div className="audit-cf-prices mono-small">
        <span>
          {at.counterfactualEntryLabel}: {formatPrice(result.entryPrice ?? NaN)}
        </span>
        <span>
          {at.counterfactualCloseLabel}: {formatPrice(result.exitPrice ?? NaN)}
        </span>
      </div>

      <div className="audit-cf-rulers">
        <div className="audit-cf-ruler-row">
          <span className="audit-cf-ruler-label">{at.counterfactualMfeLabel}</span>
          <div className="audit-cf-bar-track" aria-hidden="true">
            <div
              className="audit-cf-bar-fill is-mfe"
              style={{ width: `${mfeWidth}%` }}
            />
          </div>
          <span className="mono-small is-up" data-testid={`${testIdBase}-mfe`}>
            {formatSignedPct(mfePct)}
          </span>
        </div>
        <div className="audit-cf-ruler-row">
          <span className="audit-cf-ruler-label">{at.counterfactualMaeLabel}</span>
          <div className="audit-cf-bar-track" aria-hidden="true">
            <div
              className="audit-cf-bar-fill is-mae"
              style={{ width: `${maeWidth}%` }}
            />
          </div>
          <span className="mono-small is-down" data-testid={`${testIdBase}-mae`}>
            {formatSignedPct(maePct)}
          </span>
        </div>
      </div>

      <div className="audit-cf-meta mono-small">
        {at.counterfactualBarsLabel(result.barCount)}
      </div>
    </div>
  );
}

/**
 * Dual-mode Audit trajectory matrix, 6-gate pipeline (`single` vs `funnel`),
 * Sub-Account rule conflict highlighter, zero-lookahead `+4h / +24h` rulers,
 * and 1-click jump back to Trade (`focusConclusionInTrade`).
 */
export function AuditConclusionsTrajectoryView({
  allConclusions,
  filteredConclusions,
  selectedConclusionId,
  focusedConclusionId,
  onSelectConclusion,
  blockedStageFilter,
  onBlockedStageFilterChange,
  activeSubAccount,
  systemMode,
  locale,
  messages: t,
  bars,
  activeTimeframe,
  queryCounterfactualBars,
  onJumpToTrade,
  onInspectSnapshot,
}: AuditConclusionsTrajectoryViewProps) {
  const au = t.benchmarkUi.audit;
  const at = au.auditTrajectory;
  const dt = t.decisionTrace;
  const ins = t.trajectoryUi.inspector;

  const [pipelineMode, setPipelineMode] = useState<PipelineViewMode>("single");
  const [fetchedBarsState, setFetchedBarsState] = useState<{
    readonly conclusionId: string;
    readonly bars: readonly BarRecord[];
    readonly timeframe: Timeframe;
    readonly loading: boolean;
  } | null>(null);

  const rowRefs = useRef<Map<string, HTMLTableRowElement>>(new Map());

  const selectedConclusion = useMemo(() => {
    if (selectedConclusionId) {
      const hit = filteredConclusions.find((c) => c.conclusionId === selectedConclusionId);
      if (hit) return hit;
    }
    return filteredConclusions[0] ?? null;
  }, [filteredConclusions, selectedConclusionId]);

  useEffect(() => {
    if (!focusedConclusionId) return;
    const row = rowRefs.current.get(focusedConclusionId);
    if (row && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [focusedConclusionId, filteredConclusions.length]);

  const funnel = useMemo(
    () => computeDecisionGateFunnel(allConclusions),
    [allConclusions],
  );

  const conflicts = useMemo(
    () => detectRuleConfigConflicts(activeSubAccount, allConclusions),
    [activeSubAccount, allConclusions],
  );

  const selectedAnchorTs = selectedConclusion
    ? resolveConclusionTimestamp(selectedConclusion)
    : null;
  const selectedInstrument = selectedConclusion?.instrumentIds[0] ?? null;
  const selectedQueryTimeframe = useMemo<Timeframe>(() => {
    const raw = selectedConclusion?.timeframes[0];
    if (raw && TIMEFRAMES.includes(raw) && timeframeToMs(raw) <= 4 * 3_600_000) {
      return raw;
    }
    return timeframeToMs(activeTimeframe) <= 4 * 3_600_000 ? activeTimeframe : "1h";
  }, [activeTimeframe, selectedConclusion]);

  useEffect(() => {
    if (
      !selectedConclusion ||
      !queryCounterfactualBars ||
      selectedAnchorTs === null ||
      !selectedInstrument
    ) {
      setFetchedBarsState(null);
      return;
    }
    let cancelled = false;
    const tfMs = timeframeToMs(selectedQueryTimeframe);
    const limitBars = Math.min(500, Math.ceil((28 * 3_600_000) / tfMs) + 4);
    const cutoffTs = selectedAnchorTs + 26 * 3_600_000 + tfMs;
    setFetchedBarsState({
      conclusionId: selectedConclusion.conclusionId,
      bars: [],
      timeframe: selectedQueryTimeframe,
      loading: true,
    });
    void queryCounterfactualBars({
      instrumentId: selectedInstrument,
      timeframe: selectedQueryTimeframe,
      cutoffTs,
      limitBars,
    })
      .then((result) => {
        if (cancelled) return;
        setFetchedBarsState({
          conclusionId: selectedConclusion.conclusionId,
          bars: result,
          timeframe: selectedQueryTimeframe,
          loading: false,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setFetchedBarsState({
          conclusionId: selectedConclusion.conclusionId,
          bars: [],
          timeframe: selectedQueryTimeframe,
          loading: false,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [
    queryCounterfactualBars,
    selectedAnchorTs,
    selectedConclusion,
    selectedInstrument,
    selectedQueryTimeframe,
  ]);

  const counterfactual = useMemo(() => {
    if (!selectedConclusion || selectedAnchorTs === null) return null;
    const direction: "long" | "short" =
      selectedConclusion.decisionTrace?.consideredSetup?.direction ??
      (selectedConclusion.verdict === "bearish" ? "short" : "long");

    if (!selectedInstrument) {
      return computeZeroLookaheadCounterfactual(
        selectedAnchorTs,
        [],
        timeframeToMs(selectedQueryTimeframe),
        direction,
      );
    }

    const fetched =
      fetchedBarsState && fetchedBarsState.conclusionId === selectedConclusion.conclusionId
        ? fetchedBarsState
        : null;

    let candidateBars: readonly BarRecord[];
    let barTf: Timeframe;
    if (fetched && !fetched.loading && fetched.bars.length > 0) {
      candidateBars = fetched.bars;
      barTf = fetched.bars[0]?.timeframe ?? fetched.timeframe;
    } else {
      const sameInstrumentBars = bars.filter((b) => b.instrumentId === selectedInstrument);
      const exactTfBars = sameInstrumentBars.filter((b) => b.timeframe === selectedQueryTimeframe);
      candidateBars = exactTfBars.length > 0 ? exactTfBars : sameInstrumentBars;
      barTf = candidateBars[0]?.timeframe ?? selectedQueryTimeframe;
    }

    return computeZeroLookaheadCounterfactual(
      selectedAnchorTs,
      candidateBars,
      timeframeToMs(barTf),
      direction,
    );
  }, [
    bars,
    fetchedBarsState,
    selectedAnchorTs,
    selectedConclusion,
    selectedInstrument,
    selectedQueryTimeframe,
  ]);

  const cfLoading =
    Boolean(queryCounterfactualBars) &&
    selectedConclusion !== null &&
    selectedInstrument !== null &&
    fetchedBarsState?.conclusionId === selectedConclusion.conclusionId &&
    fetchedBarsState.loading;

  const selectedOpsEntries = useMemo(() => {
    const ops = selectedConclusion?.decisionTrace?.opsSummary;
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
  }, [ins.boolNo, ins.boolYes, ins.opsLabels, selectedConclusion?.decisionTrace?.opsSummary]);

  const selectedGates = useMemo(
    () => (selectedConclusion ? normalizeSixGates(selectedConclusion) : []),
    [selectedConclusion],
  );

  const renderArtifactsSummary = (item: AnalysisConclusion): string => {
    const ops = item.decisionTrace?.opsSummary;
    const parts: string[] = [];
    const overlayDelta = (ops?.overlaysUpserted ?? 0) + (ops?.overlaysDeactivated ?? 0);
    const alertDelta = (ops?.alertsUpserted ?? 0) + (ops?.alertsControlled ?? 0);
    if (overlayDelta > 0) parts.push(at.artifactsOverlayCount(overlayDelta));
    if (alertDelta > 0) parts.push(at.artifactsAlertCount(alertDelta));
    if (item.decisionTrace?.consideredSetup) parts.push(at.artifactsGhostSetup);
    return parts.length > 0 ? parts.join(" · ") : at.artifactsNone;
  };

  return (
    <div className="audit-traj-root" data-testid="audit-trajectory-view">
      {/* Top 6-gate pipeline panel */}
      <div className="audit-pipeline-panel" data-testid="audit-pipeline-panel">
        <div className="audit-pipeline-header">
          <div className="audit-pipeline-title-group">
            <h4 className="audit-pipeline-title">{at.pipelineTitle}</h4>
            <span className="muted-count mono-small">
              {pipelineMode === "funnel"
                ? at.funnelSummary(funnel.tracedCount, funnel.untraceableCount, funnel.totalCount)
                : at.legendLabel}
            </span>
          </div>
          <div className="audit-segmented-toggle" role="tablist" aria-label={at.pipelineTitle}>
            <button
              type="button"
              role="tab"
              aria-selected={pipelineMode === "single"}
              data-testid="audit-pipeline-mode-single"
              className={pipelineMode === "single" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
              onClick={() => setPipelineMode("single")}
            >
              {at.pipelineModeSingle}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={pipelineMode === "funnel"}
              data-testid="audit-pipeline-mode-funnel"
              className={pipelineMode === "funnel" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
              onClick={() => setPipelineMode("funnel")}
            >
              {at.pipelineModeFunnel}
              {conflicts.length > 0 && (
                <span className="audit-conflict-count-dot" aria-label={at.conflictsTitle(conflicts.length)}>
                  {conflicts.length}
                </span>
              )}
            </button>
          </div>
        </div>

        {pipelineMode === "single" && (
          <div className="audit-pipeline-single" data-testid="audit-pipeline-single">
            {selectedConclusion ? (
              <>
                {selectedConclusion.decisionTrace ? (
                  <DecisionGateStrip
                    conclusion={selectedConclusion}
                    locale={locale}
                    testId="audit-single-gate-strip"
                  />
                ) : (
                  <div
                    className="agent-traj-legacy-notice"
                    data-testid="audit-single-legacy-notice"
                  >
                    {at.singleLegacyNotice}
                  </div>
                )}
                <div className="audit-single-stage-grid">
                  {selectedGates.map(({ stage, record }) => {
                    const status: DecisionGateStatus | "LEGACY" =
                      selectedConclusion.decisionTrace ? (record?.status ?? "SKIP") : "LEGACY";
                    const statusLabel =
                      status === "LEGACY" ? at.legacyGateBadge : dt.gateStatuses[status];
                    return (
                      <div
                        key={stage}
                        className={`audit-stage-card is-${status.toLowerCase()}`}
                        data-testid={`audit-single-stage-${stage}`}
                        data-gate-status={status}
                      >
                        <div className="audit-stage-card-head">
                          <span className="audit-stage-name">{dt.gateStages[stage]}</span>
                          <span className={`audit-stage-status is-${status.toLowerCase()}`}>
                            {statusLabel}
                          </span>
                        </div>
                        <p className="audit-stage-summary wrap-anywhere">
                          {record?.summary ??
                            (status === "LEGACY" ? at.legacyGateBadge : at.singleMissingStage)}
                        </p>
                        {record?.detail && (
                          <p className="audit-stage-detail wrap-anywhere">{record.detail}</p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            ) : (
              <div className="terminal-empty mono-small">{at.detailEmpty}</div>
            )}
          </div>
        )}

        {pipelineMode === "funnel" && (
          <div className="audit-pipeline-funnel" data-testid="audit-pipeline-funnel">
            {conflicts.length > 0 ? (
              <div className="audit-conflicts-banner" data-testid="audit-rule-conflicts" role="alert">
                <div className="audit-conflicts-head">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <strong>{at.conflictsTitle(conflicts.length)}</strong>
                </div>
                <ul className="audit-conflicts-list">
                  {conflicts.map((conflict) => {
                    const msgFn = at.conflictMessages[conflict.code];
                    const msgText =
                      conflict.code === "RECORDED_MIN_RR_MISMATCH"
                        ? at.conflictMessages.RECORDED_MIN_RR_MISMATCH(
                            conflict.actualValue,
                            conflict.expectedValue,
                            conflict.count ?? 0,
                          )
                        : (msgFn as (a: string, e: string) => string)(
                            conflict.actualValue,
                            conflict.expectedValue,
                          );
                    return (
                      <li
                        key={conflict.id}
                        className={`audit-conflict-item is-${conflict.severity}`}
                        data-testid={`audit-rule-conflict-${conflict.code}`}
                      >
                        <span className={`kind-badge is-${conflict.severity === "danger" ? "down" : "warn"}`}>
                          {conflict.severity === "danger"
                            ? at.conflictSeverityDanger
                            : at.conflictSeverityWarn}
                        </span>
                        <span className="kind-badge">{dt.gateStages[conflict.stage]}</span>
                        <span className="wrap-anywhere">{msgText}</span>
                        {conflict.count !== undefined && (
                          <span className="muted-count mono-small">
                            {at.conflictAffectedCount(conflict.count)}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : (
              <div
                className="audit-conflicts-aligned"
                data-testid="audit-rule-conflicts-none"
              >
                <CheckCircle2 size={14} aria-hidden="true" />
                <span>{at.conflictsAlignedNotice}</span>
              </div>
            )}

            {funnel.tracedCount === 0 && (
              <div className="agent-traj-legacy-notice" data-testid="audit-funnel-empty-notice">
                {at.funnelEmptyNotice}
              </div>
            )}

            <div className="audit-funnel-grid" data-testid="audit-funnel-grid">
              {funnel.stages.map((stat) => {
                const traced = funnel.tracedCount;
                const passPct = traced > 0 ? (stat.counts.PASS / traced) * 100 : 0;
                const warnPct = traced > 0 ? (stat.counts.WARN / traced) * 100 : 0;
                const blockPct = traced > 0 ? (stat.counts.BLOCK / traced) * 100 : 0;
                const skipPct = traced > 0 ? (stat.counts.SKIP / traced) * 100 : 0;
                const isFilteringThisStage = blockedStageFilter === stat.stage;

                return (
                  <div
                    key={stat.stage}
                    className={`audit-funnel-card${stat.counts.BLOCK > 0 ? " has-blocks" : ""}`}
                    data-testid={`audit-funnel-stage-${stat.stage}`}
                  >
                    <div className="audit-funnel-card-head">
                      <span className="audit-stage-name">{dt.gateStages[stat.stage]}</span>
                      <span className="mono-small audit-funnel-pass-rate">
                        {at.funnelStagePassLabel(formatPct(stat.stagePassRatePct))}
                      </span>
                    </div>

                    <p className="audit-funnel-contract wrap-anywhere">
                      {resolveStageRuleContract(stat.stage, activeSubAccount, systemMode, t)}
                    </p>

                    <div className="audit-funnel-survival">
                      <div className="audit-funnel-survival-track" aria-hidden="true">
                        <div
                          className="audit-funnel-survival-fill"
                          style={{ width: `${Math.min(100, stat.survivalRatePct)}%` }}
                        />
                      </div>
                      <span className="mono-small" data-testid={`audit-funnel-survival-${stat.stage}`}>
                        {at.funnelSurvivalLabel(
                          stat.survivalCount,
                          traced,
                          formatPct(stat.survivalRatePct),
                        )}
                      </span>
                    </div>

                    <div className="audit-funnel-stacked-bar" aria-hidden="true">
                      <span className="seg-pass" style={{ width: `${passPct}%` }} />
                      <span className="seg-warn" style={{ width: `${warnPct}%` }} />
                      <span className="seg-block" style={{ width: `${blockPct}%` }} />
                      <span className="seg-skip" style={{ width: `${skipPct}%` }} />
                    </div>

                    <div className="audit-funnel-counts mono-small">
                      <span className="audit-count-pass">
                        {dt.gateStatuses.PASS} {stat.counts.PASS}
                      </span>
                      <span className="audit-count-warn">
                        {dt.gateStatuses.WARN} {stat.counts.WARN}
                      </span>
                      <span className="audit-count-block">
                        {dt.gateStatuses.BLOCK} {stat.counts.BLOCK}
                      </span>
                      <span className="audit-count-skip">
                        {dt.gateStatuses.SKIP} {stat.counts.SKIP}
                      </span>
                    </div>

                    {(stat.counts.BLOCK > 0 || isFilteringThisStage) && (
                      <button
                        type="button"
                        className={isFilteringThisStage ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
                        data-testid={`audit-funnel-filter-block-${stat.stage}`}
                        onClick={() =>
                          onBlockedStageFilterChange(isFilteringThisStage ? "ALL" : stat.stage)
                        }
                      >
                        {isFilteringThisStage
                          ? at.funnelBlockedFilterActive
                          : at.funnelBlockedFilterBtn(stat.counts.BLOCK)}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Main split: 6-LED compact matrix + Selected detail card */}
      <div className="audit-traj-body">
        <div className="audit-matrix-card">
          <div className="audit-matrix-header">
            <h4>{at.matrixTitle}</h4>
            <span className="muted-count mono-small">{filteredConclusions.length}</span>
          </div>
          <div className="audit-matrix-scroll">
            <table className="terminal-table audit-matrix-table" data-testid="audit-trajectory-matrix">
              <thead>
                <tr>
                  <th className="col-time-market">{at.matrixCols.timeMarket}</th>
                  <th className="col-conclusion">{at.matrixCols.conclusion}</th>
                  <th className="col-gates">{at.matrixCols.gates}</th>
                  <th className="col-artifacts">{at.matrixCols.artifacts}</th>
                </tr>
              </thead>
              <tbody>
                {filteredConclusions.map((item) => {
                  const isSelected = selectedConclusion?.conclusionId === item.conclusionId;
                  const isFocused = focusedConclusionId === item.conclusionId;
                  const ts = resolveConclusionTimestamp(item);
                  const gates = normalizeSixGates(item);
                  const hasTrace = Boolean(item.decisionTrace);

                  return (
                    <tr
                      key={item.conclusionId}
                      ref={(node) => {
                        if (node) rowRefs.current.set(item.conclusionId, node);
                        else rowRefs.current.delete(item.conclusionId);
                      }}
                      className={`audit-matrix-row${isSelected ? " is-selected" : ""}${isFocused ? " is-focused" : ""}`}
                      data-testid={`audit-matrix-row-${item.conclusionId}`}
                      data-selected={isSelected ? "true" : "false"}
                      data-focused={isFocused ? "true" : "false"}
                      aria-selected={isSelected}
                      tabIndex={0}
                      onClick={() => onSelectConclusion(item.conclusionId)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectConclusion(item.conclusionId);
                        }
                      }}
                    >
                      <td className="col-time-market mono-small">
                        <div className="audit-matrix-ts">{formatLocalTimestamp(ts)}</div>
                        <div className="audit-matrix-market wrap-anywhere">
                          {item.instrumentIds.length > 0
                            ? item.instrumentIds.join(", ")
                            : au.marketWideAccount}
                          {item.timeframes.length > 0 ? ` (${item.timeframes.join(", ")})` : ""}
                        </div>
                      </td>

                      <td className="col-conclusion">
                        <div className="audit-matrix-title wrap-anywhere" title={item.title}>
                          {item.title}
                        </div>
                        <div className="audit-matrix-badges">
                          <span className={`source-badge source-${item.source.toLowerCase()}`}>
                            {t.outputSources[item.source]}
                          </span>
                          <span className="kind-badge">{au.conclusionVerdicts[item.verdict]}</span>
                          {item.decisionTrace && (
                            <span className="kind-badge audit-action-tag">
                              {dt.actionTags[item.decisionTrace.actionTag]}
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="col-gates">
                        <div
                          className="audit-led-strip"
                          data-testid={`audit-matrix-row-gates-${item.conclusionId}`}
                        >
                          {gates.map(({ stage, record }) => {
                            const stageLabel = dt.gateStages[stage];
                            const status = hasTrace ? (record?.status ?? "SKIP") : "LEGACY";
                            const tooltip =
                              status === "LEGACY"
                                ? at.legacyGateTooltip(stageLabel)
                                : `${stageLabel} · ${dt.gateStatuses[status]}${record ? `: ${record.summary}` : ""}`;
                            return (
                              <span
                                key={stage}
                                className={`audit-led-dot is-${status.toLowerCase()}`}
                                data-stage={stage}
                                data-status={status}
                                title={tooltip}
                                aria-label={tooltip}
                              />
                            );
                          })}
                          {!hasTrace && (
                            <span className="audit-legacy-chip">{at.legacyGateBadge}</span>
                          )}
                        </div>
                      </td>

                      <td className="col-artifacts mono-small">
                        <span className="wrap-anywhere">{renderArtifactsSummary(item)}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* Selected conclusion detail card */}
        <aside className="audit-detail-card" data-testid="audit-conclusion-detail">
          {selectedConclusion ? (
            <>
              <div className="audit-detail-top">
                <div className="badge-row">
                  <span className={`source-badge source-${selectedConclusion.source.toLowerCase()}`}>
                    {t.outputSources[selectedConclusion.source]}
                  </span>
                  <span className="kind-badge">
                    {au.conclusionScopeKinds[selectedConclusion.scopeKind]}
                  </span>
                  <span className="kind-badge">
                    {au.conclusionVerdicts[selectedConclusion.verdict]}
                  </span>
                  <span className="kind-badge">
                    {au.analysisModes[selectedConclusion.analysisMode]}
                  </span>
                  {selectedConclusion.decisionTrace && (
                    <span className="kind-badge audit-action-tag">
                      {dt.actionTags[selectedConclusion.decisionTrace.actionTag]}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  className="btn-primary btn-xs audit-jump-btn"
                  data-testid="conclusion-jump-to-trade"
                  onClick={() => onJumpToTrade(selectedConclusion)}
                >
                  <Crosshair size={12} aria-hidden="true" /> {at.jumpToTradeBtn}
                </button>
              </div>

              <div className="conclusion-meta-row mono-small">
                <span>
                  {formatLocalTimestamp(resolveConclusionTimestamp(selectedConclusion))}
                </span>
                <span>
                  {selectedConclusion.instrumentIds.length > 0
                    ? selectedConclusion.instrumentIds.join(", ")
                    : au.marketWideAccount}
                  {selectedConclusion.timeframes.length > 0
                    ? ` (${selectedConclusion.timeframes.join(", ")})`
                    : ""}
                </span>
                <span>
                  {t.localizeAuditPrincipal(selectedConclusion.principal)} ·{" "}
                  {selectedConclusion.actorId}
                  {selectedConclusion.reportedActor
                    ? ` (${selectedConclusion.reportedActor})`
                    : ""}
                  {selectedConclusion.model ? ` · ${selectedConclusion.model}` : ""}
                </span>
              </div>

              <h4 className="item-title wrap-anywhere">{selectedConclusion.title}</h4>
              <p className="draft-rationale wrap-anywhere">{selectedConclusion.summary}</p>

              {selectedConclusion.keyFindings.length > 0 && (
                <ul className="briefing-findings">
                  {selectedConclusion.keyFindings.map((finding, idx) => (
                    <li className="wrap-anywhere" key={`${selectedConclusion.conclusionId}-f-${idx}`}>
                      {finding}
                    </li>
                  ))}
                </ul>
              )}

              {selectedConclusion.rationale && (
                <p className="briefing-rationale wrap-anywhere">
                  <strong>{t.briefingRationaleLabel}:</strong> {selectedConclusion.rationale}
                </p>
              )}

              {selectedConclusion.decisionTrace?.consideredSetup && (
                <div
                  className="agent-traj-setup-card audit-detail-setup"
                  data-testid="audit-detail-considered-setup"
                >
                  <div className="agent-traj-setup-card-head">
                    <span className="audit-detail-subtitle">{at.consideredSetupTitle}</span>
                    <span
                      className={`agent-traj-dir-tag is-${selectedConclusion.decisionTrace.consideredSetup.direction}`}
                    >
                      {selectedConclusion.decisionTrace.consideredSetup.direction === "long"
                        ? t.trajectoryUi.ghostSetup.longLabel
                        : t.trajectoryUi.ghostSetup.shortLabel}
                    </span>
                  </div>
                  <div className="agent-traj-setup-prices mono-small">
                    <span>
                      {t.trajectoryUi.ghostSetup.entryLabel(
                        selectedConclusion.decisionTrace.consideredSetup.entryPrice,
                      )}
                    </span>
                    <span className="is-tp">
                      {t.trajectoryUi.ghostSetup.targetLabel(
                        selectedConclusion.decisionTrace.consideredSetup.targetPrice,
                      )}
                    </span>
                    <span className="is-sl">
                      {t.trajectoryUi.ghostSetup.stopLabel(
                        selectedConclusion.decisionTrace.consideredSetup.stopLossPrice,
                      )}
                    </span>
                    <span>
                      {t.trajectoryUi.ghostSetup.rrLabel(
                        selectedConclusion.decisionTrace.consideredSetup.rewardToRisk,
                        selectedConclusion.decisionTrace.consideredSetup.minRequiredRR,
                      )}
                    </span>
                  </div>
                  {selectedConclusion.decisionTrace.consideredSetup.rejectionReason && (
                    <p className="agent-traj-setup-reject wrap-anywhere">
                      {t.trajectoryUi.ghostSetup.rejectedPrefix}
                      {selectedConclusion.decisionTrace.consideredSetup.rejectionReason}
                    </p>
                  )}
                </div>
              )}

              {selectedOpsEntries.length > 0 && (
                <div className="audit-detail-ops" data-testid="audit-detail-ops">
                  <div className="audit-detail-subtitle">{at.opsSummaryTitle}</div>
                  <div className="audit-ops-chips">
                    {selectedOpsEntries.map((entry) => (
                      <span
                        key={entry.key}
                        className={`audit-ops-chip mono-small${entry.isAlert ? " is-alert" : ""}`}
                      >
                        <span className="audit-ops-chip-label">{entry.label}</span>
                        <strong>{entry.value}</strong>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div className="conclusion-links-row">
                {selectedConclusion.snapshotIds.map((snapId) => (
                  <button
                    key={`${selectedConclusion.conclusionId}-${snapId}`}
                    type="button"
                    className="snapshot-link-btn"
                    data-testid={`audit-detail-snapshot-${snapId}`}
                    onClick={() => onInspectSnapshot(selectedConclusion, snapId)}
                  >
                    {t.snapshotBtn(snapId)}
                  </button>
                ))}
                {selectedConclusion.wakeupId && (
                  <span className="kind-badge mono-small">
                    {au.linkPrefixWakeup}
                    {selectedConclusion.wakeupId}
                  </span>
                )}
                {selectedConclusion.briefingId && (
                  <span className="kind-badge mono-small">
                    {au.linkPrefixBriefing}
                    {selectedConclusion.briefingId}
                  </span>
                )}
                {selectedConclusion.draftId && (
                  <span className="kind-badge mono-small">
                    {au.linkPrefixDraft}
                    {selectedConclusion.draftId}
                  </span>
                )}
                {selectedConclusion.roundId && (
                  <span className="kind-badge mono-small">
                    {au.linkPrefixRound}
                    {selectedConclusion.roundId}
                  </span>
                )}
                {selectedConclusion.replaySessionId && (
                  <span className="kind-badge mono-small">
                    {au.linkPrefixReplay}
                    {selectedConclusion.replaySessionId}
                  </span>
                )}
              </div>

              {/* Zero-lookahead +4h / +24h counterfactual rulers */}
              <div className="audit-counterfactual-panel" data-testid="audit-counterfactual-panel">
                <div className="audit-cf-header-row">
                  <span className="audit-detail-subtitle">{at.counterfactualTitle}</span>
                  {counterfactual && (
                    <span className="kind-badge">
                      {counterfactual.direction === "short"
                        ? at.counterfactualDirectionShort
                        : at.counterfactualDirectionLong}
                    </span>
                  )}
                </div>
                <p className="audit-cf-note">{at.counterfactualNote}</p>
                {cfLoading ? (
                  <div className="terminal-empty mono-small">{at.counterfactualLoading}</div>
                ) : counterfactual ? (
                  <div className="audit-cf-grid">
                    {COUNTERFACTUAL_HORIZONS_HOURS.map((hours) => (
                      <CounterfactualHorizonCard
                        key={hours}
                        result={counterfactual.horizons[hours]}
                        messages={t}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            </>
          ) : (
            <div className="terminal-empty mono-small">{at.detailEmpty}</div>
          )}
        </aside>
      </div>
    </div>
  );
}
