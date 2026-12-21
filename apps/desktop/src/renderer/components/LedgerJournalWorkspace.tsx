import { useEffect, useMemo, useState } from "react";
import { Crosshair, Download, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import {
  ANALYSIS_CONCLUSION_VERDICTS,
  type AnalysisConclusion,
  type AnalysisConclusionExportFormat,
  type AnalysisConclusionListFilter,
  type AnalysisConclusionVerdict,
  type AnalysisMode,
  type AuditDecision,
  type AuditPrincipal,
  type DecisionGateStage,
  type LedgerTransferStatus,
  type OutputSource,
} from "@talaria/types";
import { STAGE_ORDER, matchesBlockedGateFilter } from "../../chart/audit-trajectory.js";
import { useWorkbench } from "../context/WorkbenchContext.js";
import { triggerBrowserDownload } from "../lib/download.js";
import {
  formatJournalLeakage,
  formatJournalR,
  formatLocalTimestamp,
  formatReadableDecimal,
  formatSignedReadableDecimal,
} from "../lib/format.js";
import {
  localizeAuditAction,
  localizeAuditReason,
  localizeInterventionSummary,
  localizeLedgerAccountCode,
  localizeLedgerPurpose,
  localizeReconciliationDiscrepancyMessage,
  type WorkbenchMessages,
} from "../lib/i18n.js";
import { AuditConclusionsTrajectoryView } from "./AuditConclusionsTrajectoryView.js";

type AuditSubTab = "journal" | "ledger" | "security" | "conclusions";
type JournalComplianceFilter = "all" | "violation" | "compliant";
type LedgerStatusFilter = "ALL" | LedgerTransferStatus;
type SecurityDecisionFilter = "DENY" | "ALL" | AuditDecision;
type SecurityPrincipalFilter = "ALL" | AuditPrincipal;
type ConclusionSourceFilter = "ALL" | OutputSource;
type ConclusionVerdictFilter = "ALL" | AnalysisConclusionVerdict;
type ConclusionModeFilter = "ALL" | AnalysisMode;
type ConclusionBlockedStageFilter = "ALL" | DecisionGateStage;
type ConclusionsViewMode = "trajectory" | "cards";

function formatConclusionsFallbackExport(
  items: readonly AnalysisConclusion[],
  format: AnalysisConclusionExportFormat,
  t: WorkbenchMessages,
): { readonly filename: string; readonly mimeType: string; readonly content: string } {
  const dateSlug = new Date().toISOString().slice(0, 10);
  if (format === "json") {
    return {
      filename: `talaria-conclusions-${dateSlug}.json`,
      mimeType: "application/json; charset=utf-8",
      content: JSON.stringify({ count: items.length, items }, null, 2),
    };
  }
  const au = t.benchmarkUi.audit;
  const lines: string[] = [au.exportMdTitle(dateSlug), ""];
  for (const item of items) {
    lines.push(`## ${item.title}`);
    lines.push(
      `- ${au.exportMdIdLabel}: \`${item.conclusionId}\` | ${t.outputSources[item.source]} | ${au.conclusionScopeKinds[item.scopeKind]} | ${au.conclusionVerdicts[item.verdict]} | ${au.analysisModes[item.analysisMode]}`,
    );
    lines.push(
      `- ${au.exportMdMarketsLabel}: ${item.instrumentIds.join(", ") || au.marketWideAccount}`,
    );
    lines.push("");
    lines.push(item.summary);
    if (item.rationale) {
      lines.push("");
      lines.push(`${t.briefingRationaleLabel}: ${item.rationale}`);
    }
    lines.push("");
  }
  return {
    filename: `talaria-conclusions-${dateSlug}.md`,
    mimeType: "text/markdown; charset=utf-8",
    content: lines.join("\n"),
  };
}

function areAmountsZeroSum(amounts: readonly string[]): boolean {
  let maxScale = 0;
  const parsed: Array<{
    readonly negative: boolean;
    readonly intPart: string;
    readonly fracPart: string;
  }> = [];
  for (const raw of amounts) {
    const trimmed = raw.trim();
    const negative = trimmed.startsWith("-");
    const unsigned = negative || trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
    const [intPart = "0", fracPart = ""] = unsigned.split(".");
    if (!/^\d+$/.test(intPart) || (fracPart !== "" && !/^\d+$/.test(fracPart))) {
      return false;
    }
    maxScale = Math.max(maxScale, fracPart.length);
    parsed.push({ negative, intPart, fracPart });
  }
  let sum = 0n;
  for (const item of parsed) {
    const padded = item.intPart + item.fracPart.padEnd(maxScale, "0");
    const val = BigInt(padded);
    sum += item.negative ? -val : val;
  }
  return sum === 0n;
}

/**
 * Full-width Two-Phase Double-Entry Ledger, Trade Journal Compliance Attribution,
 * Gateway Security Audit, and Venue Reconciliation workspace split cleanly into
 * three focused sub-tabs.
 */
export function LedgerJournalWorkspace() {
  const {
    messages: t,
    locale,
    timeframe,
    bars = [],
    systemMode = "ACTIVE",
    subAccounts = [],
    activeSubAccountId = "paper-default",
    accountSummary = null,
    ledgerTransfers = [],
    tradeJournalEntries = [],
    tradeJournalSummary = null,
    reconciliationReports = [],
    audits = [],
    conclusions = [],
    conclusionsTotalCount,
    conclusionsNextCursor = null,
    conclusionsLoading = false,
    focusedConclusionId = null,
    refreshConclusions,
    loadMoreConclusions,
    exportConclusions,
    queryCounterfactualBars,
    focusConclusionInTrade,
    inspectSnapshot,
    setActiveWorkspaceMode,
    reconcileExecutionVenue,
  } = useWorkbench();

  const ep = t.executionPanel;
  const bu = t.benchmarkUi;
  const au = bu.audit;
  const at = au.auditTrajectory;

  const [activeTab, setActiveTab] = useState<AuditSubTab>(() =>
    focusedConclusionId ? "conclusions" : "journal",
  );
  const [conclusionsView, setConclusionsView] = useState<ConclusionsViewMode>("trajectory");
  const [selectedConclusionId, setSelectedConclusionId] = useState<string | null>(
    focusedConclusionId,
  );
  const [journalFilter, setJournalFilter] = useState<JournalComplianceFilter>("all");
  const [ledgerStatusFilter, setLedgerStatusFilter] = useState<LedgerStatusFilter>("ALL");
  const [decisionFilter, setDecisionFilter] = useState<SecurityDecisionFilter>("DENY");
  const [principalFilter, setPrincipalFilter] = useState<SecurityPrincipalFilter>("ALL");
  const [conclusionSourceFilter, setConclusionSourceFilter] =
    useState<ConclusionSourceFilter>("ALL");
  const [conclusionVerdictFilter, setConclusionVerdictFilter] =
    useState<ConclusionVerdictFilter>("ALL");
  const [conclusionModeFilter, setConclusionModeFilter] =
    useState<ConclusionModeFilter>("ALL");
  const [conclusionBlockedStageFilter, setConclusionBlockedStageFilter] =
    useState<ConclusionBlockedStageFilter>("ALL");
  const [conclusionSearch, setConclusionSearch] = useState<string>("");
  const [reconciling, setReconciling] = useState(false);

  useEffect(() => {
    if (!focusedConclusionId) return;
    setActiveTab("conclusions");
    setSelectedConclusionId(focusedConclusionId);
  }, [focusedConclusionId]);

  const activeSubAccount = useMemo(
    () => subAccounts.find((s) => s.subAccountId === activeSubAccountId) ?? subAccounts[0] ?? null,
    [activeSubAccountId, subAccounts],
  );

  const conservationSummary = useMemo(() => {
    let unbalancedCount = 0;
    const balancedById = new Map<string, boolean>();
    for (const tr of ledgerTransfers) {
      const ok = areAmountsZeroSum(tr.entries.map((e) => e.amount));
      balancedById.set(tr.transferId, ok);
      if (!ok) {
        unbalancedCount += 1;
      }
    }
    return { total: ledgerTransfers.length, unbalancedCount, balancedById };
  }, [ledgerTransfers]);

  const deniedAudits = useMemo(
    () => audits.filter((a) => a.decision === "DENY"),
    [audits],
  );

  const filteredJournal = useMemo(() => {
    if (journalFilter === "compliant") {
      return tradeJournalEntries.filter((e) => e.complianceStatus === "COMPLIANT");
    }
    if (journalFilter === "violation") {
      return tradeJournalEntries.filter((e) => e.complianceStatus !== "COMPLIANT");
    }
    return tradeJournalEntries;
  }, [journalFilter, tradeJournalEntries]);

  const filteredTransfers = useMemo(() => {
    if (ledgerStatusFilter === "ALL") return ledgerTransfers;
    return ledgerTransfers.filter((tr) => tr.status === ledgerStatusFilter);
  }, [ledgerStatusFilter, ledgerTransfers]);

  // Filter BEFORE slicing so routine ALLOW records never hide DENY security blocks
  const filteredAudits = useMemo(() => {
    return audits
      .filter((a) => {
        if (decisionFilter !== "ALL" && a.decision !== decisionFilter) return false;
        if (principalFilter !== "ALL" && a.principal !== principalFilter) return false;
        return true;
      })
      .slice(0, 50);
  }, [audits, decisionFilter, principalFilter]);

  const latestReconcile = reconciliationReports[0] ?? null;

  const activeConclusionsFilter = useMemo<AnalysisConclusionListFilter>(
    () => ({
      ...(conclusionSourceFilter !== "ALL" ? { source: conclusionSourceFilter } : {}),
      ...(conclusionVerdictFilter !== "ALL" ? { verdict: conclusionVerdictFilter } : {}),
      ...(conclusionModeFilter !== "ALL" ? { analysisMode: conclusionModeFilter } : {}),
      ...(conclusionSearch.trim() ? { search: conclusionSearch.trim() } : {}),
    }),
    [conclusionModeFilter, conclusionSearch, conclusionSourceFilter, conclusionVerdictFilter],
  );

  const filteredConclusions = useMemo(() => {
    const q = conclusionSearch.trim().toLowerCase();
    return conclusions.filter((item) => {
      if (conclusionSourceFilter !== "ALL" && item.source !== conclusionSourceFilter) {
        return false;
      }
      if (conclusionVerdictFilter !== "ALL" && item.verdict !== conclusionVerdictFilter) {
        return false;
      }
      if (conclusionModeFilter !== "ALL" && item.analysisMode !== conclusionModeFilter) {
        return false;
      }
      if (!matchesBlockedGateFilter(item, conclusionBlockedStageFilter)) {
        return false;
      }
      if (q) {
        const hay = [
          item.title,
          item.summary,
          item.rationale ?? "",
          item.instrumentIds.join(" "),
          item.actorId,
          item.reportedActor ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    conclusionBlockedStageFilter,
    conclusionModeFilter,
    conclusionSearch,
    conclusionSourceFilter,
    conclusionVerdictFilter,
    conclusions,
  ]);

  const handleApplyConclusionsFilter = (next: {
    source?: ConclusionSourceFilter;
    verdict?: ConclusionVerdictFilter;
    mode?: ConclusionModeFilter;
    search?: string;
  }) => {
    const nextSource = next.source ?? conclusionSourceFilter;
    const nextVerdict = next.verdict ?? conclusionVerdictFilter;
    const nextMode = next.mode ?? conclusionModeFilter;
    const nextSearch = next.search ?? conclusionSearch;
    if (next.source !== undefined) setConclusionSourceFilter(nextSource);
    if (next.verdict !== undefined) setConclusionVerdictFilter(nextVerdict);
    if (next.mode !== undefined) setConclusionModeFilter(nextMode);
    if (next.search !== undefined) setConclusionSearch(nextSearch);
    if (refreshConclusions) {
      void refreshConclusions({
        ...(nextSource !== "ALL" ? { source: nextSource } : {}),
        ...(nextVerdict !== "ALL" ? { verdict: nextVerdict } : {}),
        ...(nextMode !== "ALL" ? { analysisMode: nextMode } : {}),
        ...(nextSearch.trim() ? { search: nextSearch.trim() } : {}),
      });
    }
  };

  const handleExportConclusions = async (format: AnalysisConclusionExportFormat) => {
    if (exportConclusions) {
      const result = await exportConclusions(activeConclusionsFilter, format);
      if (result) {
        triggerBrowserDownload(result.filename, result.content, result.mimeType);
        return;
      }
    }
    const fallback = formatConclusionsFallbackExport(filteredConclusions, format, t);
    triggerBrowserDownload(fallback.filename, fallback.content, fallback.mimeType);
  };

  const handleJumpToTrade = (conclusion: AnalysisConclusion) => {
    if (focusConclusionInTrade) {
      void focusConclusionInTrade(conclusion);
      return;
    }
    setActiveWorkspaceMode?.("trade");
    const snapId = conclusion.snapshotIds[0];
    if (snapId) {
      void inspectSnapshot(snapId, {
        triggerTs: conclusion.cutoffTs ?? conclusion.createdTs,
        triggerLabel: conclusion.title,
      });
    }
  };

  const handleInspectConclusionSnapshot = (conclusion: AnalysisConclusion, snapId: string) => {
    setActiveWorkspaceMode?.("trade");
    void inspectSnapshot(snapId, { triggerLabel: conclusion.title });
  };

  const handleReconcile = async () => {
    if (!reconcileExecutionVenue || reconciling) return;
    setReconciling(true);
    try {
      await reconcileExecutionVenue(activeSubAccountId);
    } finally {
      setReconciling(false);
    }
  };

  return (
    <section className="ledger-audit-workspace" data-testid="workspace-ledger-audit">
      <div className="audit-summary-strip" data-testid="audit-summary-strip">
        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{bu.audit.zeroSumBadge}</span>
          <strong
            className={`mono-small ${conservationSummary.unbalancedCount === 0 ? "is-up" : "is-down"}`}
            data-testid="audit-zerosum-status"
          >
            <ShieldCheck size={13} aria-hidden="true" />{" "}
            {au.zeroSumSummary(conservationSummary.unbalancedCount, conservationSummary.total)}
          </strong>
        </div>

        <div className="lab-kpi-card">
          <span className="lab-kpi-label">
            {ep.equityLabel} / {ep.compliantPnlLabel}
          </span>
          <strong className="mono-small is-up">
            {accountSummary ? formatReadableDecimal(accountSummary.equity, 2) : "—"} ·{" "}
            {tradeJournalSummary
              ? `${formatSignedReadableDecimal(tradeJournalSummary.compliantPnl, 2)} (${formatReadableDecimal(tradeJournalSummary.compliantTotalR, 2)}R)`
              : "0 (0R)"}
          </strong>
        </div>

        <div className="lab-kpi-card">
          <span className="lab-kpi-label">
            {ep.violationPnlLabel} / {ep.rLeakageLabel}
          </span>
          <strong className="mono-small is-down">
            {tradeJournalSummary
              ? `${formatSignedReadableDecimal(tradeJournalSummary.violationPnl, 2)} · ${formatJournalLeakage(tradeJournalSummary, ep.pendingViolations)}`
              : "0 · 0R"}
          </strong>
        </div>

        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{bu.audit.blockedAttemptsLabel}</span>
          <div className="audit-kpi-action-row">
            <strong className={`mono-small ${deniedAudits.length > 0 ? "is-down" : ""}`}>
              {deniedAudits.length} / {audits.length}
              {latestReconcile
                ? ` · ${au.reconcileStatuses[latestReconcile.status] ?? latestReconcile.status}`
                : ""}
            </strong>
            {reconcileExecutionVenue && (
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="audit-reconcile-btn"
                disabled={reconciling}
                onClick={() => void handleReconcile()}
              >
                {reconciling ? ep.reconcilingBtn : bu.audit.triggerReconcileBtn}
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="audit-subtab-bar" role="tablist" data-testid="audit-subtab-bar">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "journal"}
          data-testid="audit-subtab-journal"
          className={`audit-subtab-btn ${activeTab === "journal" ? "is-active" : ""}`}
          onClick={() => setActiveTab("journal")}
        >
          <span>{bu.audit.journalTab}</span>
          <span className="audit-tab-badge">{tradeJournalEntries.length}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "ledger"}
          data-testid="audit-subtab-ledger"
          className={`audit-subtab-btn ${activeTab === "ledger" ? "is-active" : ""}`}
          onClick={() => setActiveTab("ledger")}
        >
          <span>{bu.audit.ledgerTab}</span>
          <span className="audit-tab-badge">
            {ledgerTransfers.length} ·{" "}
            <span className={conservationSummary.unbalancedCount === 0 ? "is-up" : "is-down"}>
              Σ=0
            </span>
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "security"}
          data-testid="audit-subtab-security"
          className={`audit-subtab-btn ${activeTab === "security" ? "is-active" : ""}`}
          onClick={() => setActiveTab("security")}
        >
          <span>{bu.audit.securityTab}</span>
          <span className={`audit-tab-badge ${deniedAudits.length > 0 ? "is-down" : ""}`}>
            {au.denyTabBadge(deniedAudits.length)}
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "conclusions"}
          data-testid="audit-subtab-conclusions"
          className={`audit-subtab-btn ${activeTab === "conclusions" ? "is-active" : ""}`}
          onClick={() => setActiveTab("conclusions")}
        >
          <span>{bu.audit.conclusionsTab}</span>
          <span className="audit-tab-badge" data-testid="conclusions-tab-count">
            {conclusionsTotalCount ?? conclusions.length}
          </span>
        </button>
      </div>

      {activeTab === "journal" && (
        <div className="item-card audit-section-card" data-testid="audit-journal-section">
          <div className="section-header">
            <h3>{bu.audit.journalSectionTitle}</h3>
            <div className="audit-filter-row">
              <div className="badge-row">
                <button
                  type="button"
                  data-testid="journal-filter-all"
                  className={journalFilter === "all" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
                  onClick={() => setJournalFilter("all")}
                >
                  {bu.audit.filterAll} ({tradeJournalEntries.length})
                </button>
                <button
                  type="button"
                  data-testid="journal-filter-violation"
                  className={journalFilter === "violation" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
                  onClick={() => setJournalFilter("violation")}
                >
                  {bu.audit.filterViolation}
                </button>
                <button
                  type="button"
                  data-testid="journal-filter-compliant"
                  className={journalFilter === "compliant" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
                  onClick={() => setJournalFilter("compliant")}
                >
                  {bu.audit.filterCompliant}
                </button>
              </div>
              {tradeJournalSummary && (
                <span className="muted-count mono-small">
                  {ep.compliantLabel} {tradeJournalSummary.compliantTrades} /{" "}
                  {tradeJournalSummary.totalTrades} · {ep.violationLabel}{" "}
                  {tradeJournalSummary.violationTrades}
                </span>
              )}
            </div>
          </div>
          {filteredJournal.length === 0 ? (
            <div className="terminal-empty mono-small">{ep.emptyJournal}</div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table className="terminal-table mono-small" data-testid="audit-journal-table">
                <thead>
                  <tr>
                    <th>{au.journalCols.instrumentSide}</th>
                    <th>{au.journalCols.source}</th>
                    <th>{au.journalCols.compliance}</th>
                    <th>{au.journalCols.plannedR}</th>
                    <th>{au.journalCols.actualR}</th>
                    <th>{au.journalCols.rLeakage}</th>
                    <th>{au.journalCols.realizedNet}</th>
                    <th>{au.journalCols.interventions}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredJournal.map((entry) => (
                    <tr key={entry.journalId} data-testid={`audit-journal-row-${entry.journalId}`}>
                      <td>
                        <strong>{entry.instrumentId}</strong> ({au.directions[entry.direction]})
                      </td>
                      <td>
                        <span className="kind-badge">{t.outputSources[entry.source]}</span>
                      </td>
                      <td>
                        <span
                          className={`kind-badge ${entry.complianceStatus === "COMPLIANT" ? "is-up" : "is-down"}`}
                        >
                          {au.complianceStatuses[entry.complianceStatus]}
                        </span>
                      </td>
                      <td>{formatJournalR(entry.plannedR)}</td>
                      <td>{formatReadableDecimal(entry.actualR, 2)}R</td>
                      <td className={entry.complianceLeakageR !== null && Number(entry.complianceLeakageR) < 0 ? "is-down" : ""}>
                        {formatJournalR(entry.complianceLeakageR, ep.pendingEvaluation)}
                      </td>
                      <td className={Number(entry.realizedNetPnl) >= 0 ? "is-up" : "is-down"}>
                        {formatSignedReadableDecimal(entry.realizedNetPnl, 2)}
                      </td>
                      <td>
                        {entry.interventionsSummary
                          ? localizeInterventionSummary(entry.interventionsSummary, locale)
                          : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeTab === "ledger" && (
        <div className="item-card audit-section-card" data-testid="audit-ledger-section">
          <div className="section-header">
            <h3>{bu.audit.ledgerSectionTitle}</h3>
            <div className="audit-filter-row">
              <div className="badge-row">
                {(["ALL", "posted", "pending", "void", "expired"] as const).map((statusKey) => (
                  <button
                    key={statusKey}
                    type="button"
                    data-testid={`ledger-filter-${statusKey.toLowerCase()}`}
                    className={
                      ledgerStatusFilter === statusKey ? "btn-primary btn-xs" : "btn-secondary btn-xs"
                    }
                    onClick={() => setLedgerStatusFilter(statusKey)}
                  >
                    {statusKey === "ALL" ? bu.audit.filterAll : au.ledgerStatuses[statusKey]}
                  </button>
                ))}
              </div>
              <span className="muted-count">{filteredTransfers.length}</span>
            </div>
          </div>
          {filteredTransfers.length === 0 ? (
            <div className="terminal-empty mono-small">{ep.emptyLedger}</div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table className="terminal-table mono-small" data-testid="audit-ledger-table">
                <thead>
                  <tr>
                    <th>{au.ledgerCols.seq}</th>
                    <th>{au.ledgerCols.purpose}</th>
                    <th>{au.ledgerCols.status}</th>
                    <th>{au.ledgerCols.amount}</th>
                    <th>{au.ledgerCols.postings}</th>
                    <th>{au.ledgerCols.check}</th>
                    <th>{au.ledgerCols.timestamp}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTransfers.map((tr) => {
                    const balanced = conservationSummary.balancedById.get(tr.transferId) ?? true;
                    return (
                      <tr key={tr.transferId} data-testid={`audit-ledger-row-${tr.transferId}`}>
                        <td>#{tr.seq}</td>
                        <td>
                          <strong>{localizeLedgerPurpose(t, tr.purpose)}</strong>
                        </td>
                        <td>
                          <span className="kind-badge is-up">{au.ledgerStatuses[tr.status]}</span>
                        </td>
                        <td title={`${tr.amount} ${tr.asset}`}>
                          {formatReadableDecimal(tr.amount, 2)} {tr.asset}
                        </td>
                        <td>
                          {tr.entries.length === 0
                            ? "—"
                            : tr.entries
                                .map(
                                  (e) =>
                                    `${localizeLedgerAccountCode(t, e.accountCode)}: ${formatSignedReadableDecimal(e.amount, 2)}`,
                                )
                                .join(" | ")}
                        </td>
                        <td>
                          <span className={`kind-badge ${balanced ? "is-up" : "is-down"}`}>
                            {balanced ? "Σ=0 ✓" : au.unbalancedErrBadge}
                          </span>
                        </td>
                        <td>{formatLocalTimestamp(tr.createdTs)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeTab === "security" && (
        <div className="audit-security-stack" data-testid="audit-security-stack">
          <div className="item-card audit-section-card" data-testid="audit-gateway-section">
            <div className="section-header">
              <h3>{bu.audit.auditSectionTitle}</h3>
              <div className="audit-filter-row">
                <div className="badge-row">
                  <button
                    type="button"
                    data-testid="audit-filter-deny"
                    className={decisionFilter === "DENY" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
                    onClick={() => setDecisionFilter("DENY")}
                  >
                    {bu.audit.filterDenyOnly} ({deniedAudits.length})
                  </button>
                  <button
                    type="button"
                    data-testid="audit-filter-all"
                    className={decisionFilter === "ALL" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
                    onClick={() => setDecisionFilter("ALL")}
                  >
                    {bu.audit.filterAll} ({audits.length})
                  </button>
                  <button
                    type="button"
                    data-testid="audit-filter-allow"
                    className={decisionFilter === "ALLOW" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
                    onClick={() => setDecisionFilter("ALLOW")}
                  >
                    {bu.audit.filterAllowOnly}
                  </button>
                </div>
                <select
                  className="compact-input audit-principal-select"
                  data-testid="audit-principal-select"
                  value={principalFilter}
                  onChange={(e) => setPrincipalFilter(e.target.value as SecurityPrincipalFilter)}
                >
                  <option value="ALL">{bu.audit.principalAll}</option>
                  <option value="EXTERNAL_AGENT">{t.localizeAuditPrincipal("EXTERNAL_AGENT")}</option>
                  <option value="HUMAN">{t.localizeAuditPrincipal("HUMAN")}</option>
                  <option value="RESEARCH_SCRIPT">{t.localizeAuditPrincipal("RESEARCH_SCRIPT")}</option>
                  <option value="ANONYMOUS">{t.localizeAuditPrincipal("ANONYMOUS")}</option>
                </select>
              </div>
            </div>

            {filteredAudits.length === 0 ? (
              <div className="terminal-empty mono-small">
                {decisionFilter === "DENY" && audits.length > 0 ? (
                  <span className="audit-empty-deny-row">
                    {bu.audit.emptyDenyHint}{" "}
                    <button
                      type="button"
                      className="btn-secondary btn-xs"
                      data-testid="audit-show-all-btn"
                      onClick={() => setDecisionFilter("ALL")}
                    >
                      {bu.audit.showAllAuditsBtn}
                    </button>
                  </span>
                ) : (
                  bu.audit.emptyAudit
                )}
              </div>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table className="terminal-table mono-small" data-testid="audit-security-table">
                  <thead>
                    <tr>
                      <th>{au.securityCols.timestamp}</th>
                      <th>{au.securityCols.principal}</th>
                      <th>{au.securityCols.action}</th>
                      <th>{au.securityCols.decision}</th>
                      <th>{au.securityCols.reason}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredAudits.map((a) => (
                      <tr key={a.requestId} data-testid={`audit-security-row-${a.requestId}`}>
                        <td>{formatLocalTimestamp(a.tsUtc)}</td>
                        <td>{t.localizeAuditPrincipal(a.principal)}</td>
                        <td title={a.action}>{localizeAuditAction(a.action, locale)}</td>
                        <td>
                          <span
                            className={`kind-badge ${a.decision === "ALLOW" ? "is-up" : "is-down"}`}
                          >
                            {a.decision === "DENY" && <ShieldAlert size={11} aria-hidden="true" />}{" "}
                            {t.auditDecisions[a.decision]}
                          </span>
                        </td>
                        <td>{localizeAuditReason(a.reason, locale)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="item-card audit-section-card" data-testid="audit-reconcile-section">
            <div className="section-header">
              <h3>{bu.audit.reconcileSectionTitle}</h3>
              <span className="muted-count">{reconciliationReports.length}</span>
            </div>
            {reconciliationReports.length === 0 ? (
              <div className="terminal-empty mono-small">{bu.audit.emptyReconcile}</div>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table className="terminal-table mono-small" data-testid="audit-reconcile-reports">
                  <thead>
                    <tr>
                      <th>{au.reconcileCols.timestamp}</th>
                      <th>{au.reconcileCols.subAccount}</th>
                      <th>{au.reconcileCols.venueTrigger}</th>
                      <th>{au.reconcileCols.status}</th>
                      <th>{au.reconcileCols.modeRec}</th>
                      <th>{au.reconcileCols.discrepancies}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reconciliationReports.map((rep) => (
                      <tr key={rep.reportId} data-testid={`audit-reconcile-row-${rep.reportId}`}>
                        <td>{formatLocalTimestamp(rep.checkedTs)}</td>
                        <td>{rep.subAccountId}</td>
                        <td>
                          {rep.venue} ({au.reconcileTriggers[rep.trigger]})
                        </td>
                        <td>
                          <span
                            className={`kind-badge ${rep.status === "MATCHED" || rep.status === "REPAIRED" ? "is-up" : "is-down"}`}
                          >
                            {au.reconcileStatuses[rep.status]}
                          </span>
                        </td>
                        <td>{t.decisionTrace.systemModes[rep.recommendedMode]}</td>
                        <td>
                          {rep.discrepancies.length === 0
                            ? au.zeroDiscrepancies
                            : rep.discrepancies
                                .map(
                                  (d) =>
                                    `[${au.discrepancyKinds[d.kind]}] ${localizeReconciliationDiscrepancyMessage(d, locale)}`,
                                )
                                .join(" · ")}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {activeTab === "conclusions" && (
        <div className="item-card audit-section-card" data-testid="audit-conclusions-section">
          <div className="section-header">
            <div>
              <h3>{bu.audit.conclusionsSectionTitle}</h3>
              <span className="muted-count">
                {bu.audit.conclusionsCountLabel(
                  filteredConclusions.length,
                  conclusionsTotalCount ?? conclusions.length,
                )}
              </span>
            </div>
            <div className="audit-filter-row">
              <div className="audit-segmented-toggle" role="group" aria-label={bu.audit.conclusionsTab}>
                <button
                  type="button"
                  data-testid="conclusions-view-trajectory"
                  aria-pressed={conclusionsView === "trajectory"}
                  className={
                    conclusionsView === "trajectory" ? "btn-primary btn-xs" : "btn-secondary btn-xs"
                  }
                  onClick={() => setConclusionsView("trajectory")}
                >
                  {at.viewTrajectoryBtn}
                </button>
                <button
                  type="button"
                  data-testid="conclusions-view-cards"
                  aria-pressed={conclusionsView === "cards"}
                  className={
                    conclusionsView === "cards" ? "btn-primary btn-xs" : "btn-secondary btn-xs"
                  }
                  onClick={() => setConclusionsView("cards")}
                >
                  {at.viewCardsBtn}
                </button>
              </div>
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="conclusions-refresh-btn"
                disabled={conclusionsLoading}
                onClick={() => void refreshConclusions?.(activeConclusionsFilter)}
              >
                <RefreshCw size={12} aria-hidden="true" />{" "}
                {conclusionsLoading ? bu.audit.conclusionsLoading : bu.audit.conclusionsRefreshBtn}
              </button>
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="conclusions-export-md"
                onClick={() => void handleExportConclusions("markdown")}
              >
                <Download size={12} aria-hidden="true" /> {bu.audit.conclusionsExportMdBtn}
              </button>
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="conclusions-export-json"
                onClick={() => void handleExportConclusions("json")}
              >
                <Download size={12} aria-hidden="true" /> {bu.audit.conclusionsExportJsonBtn}
              </button>
            </div>
          </div>

          <div className="conclusions-toolbar">
            <div className="badge-row">
              {(["ALL", "AI", "HUMAN", "SCRIPT"] as const).map((src) => (
                <button
                  key={src}
                  type="button"
                  data-testid={`conclusions-filter-source-${src}`}
                  className={
                    conclusionSourceFilter === src ? "btn-primary btn-xs" : "btn-secondary btn-xs"
                  }
                  onClick={() => handleApplyConclusionsFilter({ source: src })}
                >
                  {src === "ALL" ? bu.audit.filterAll : t.outputSources[src]}
                </button>
              ))}
            </div>
            <select
              className="compact-input audit-principal-select"
              data-testid="conclusions-filter-verdict"
              value={conclusionVerdictFilter}
              onChange={(e) =>
                handleApplyConclusionsFilter({
                  verdict: e.target.value as ConclusionVerdictFilter,
                })
              }
            >
              <option value="ALL">{bu.audit.conclusionsVerdictAll}</option>
              {ANALYSIS_CONCLUSION_VERDICTS.map((v) => (
                <option key={v} value={v}>
                  {au.conclusionVerdicts[v]}
                </option>
              ))}
            </select>
            <select
              className="compact-input audit-principal-select"
              data-testid="conclusions-filter-mode"
              value={conclusionModeFilter}
              onChange={(e) =>
                handleApplyConclusionsFilter({
                  mode: e.target.value as ConclusionModeFilter,
                })
              }
            >
              <option value="ALL">{bu.audit.conclusionsModeAll}</option>
              <option value="LIVE">{au.analysisModes.LIVE}</option>
              <option value="BACKTEST">{au.analysisModes.BACKTEST}</option>
            </select>
            <select
              className="compact-input audit-principal-select"
              data-testid="conclusions-filter-blocked-stage"
              aria-label={at.blockedStagePrefix}
              value={conclusionBlockedStageFilter}
              onChange={(e) =>
                setConclusionBlockedStageFilter(e.target.value as ConclusionBlockedStageFilter)
              }
            >
              <option value="ALL">{at.blockedStageAll}</option>
              {STAGE_ORDER.map((stage) => (
                <option key={stage} value={stage}>
                  {at.blockedStagePrefix}
                  {t.decisionTrace.gateStages[stage]}
                </option>
              ))}
            </select>
            <input
              type="search"
              className="compact-input conclusions-search-input"
              data-testid="conclusions-search-input"
              placeholder={bu.audit.conclusionsSearchPlaceholder}
              value={conclusionSearch}
              onChange={(e) => handleApplyConclusionsFilter({ search: e.target.value })}
            />
          </div>

          {filteredConclusions.length === 0 ? (
            <div className="terminal-empty mono-small" data-testid="conclusions-empty">
              {bu.audit.emptyConclusions}
            </div>
          ) : conclusionsView === "trajectory" ? (
            <AuditConclusionsTrajectoryView
              allConclusions={conclusions}
              filteredConclusions={filteredConclusions}
              selectedConclusionId={selectedConclusionId}
              focusedConclusionId={focusedConclusionId}
              onSelectConclusion={setSelectedConclusionId}
              blockedStageFilter={conclusionBlockedStageFilter}
              onBlockedStageFilterChange={setConclusionBlockedStageFilter}
              activeSubAccount={activeSubAccount}
              systemMode={systemMode}
              locale={locale}
              messages={t}
              bars={bars}
              activeTimeframe={timeframe}
              queryCounterfactualBars={queryCounterfactualBars}
              onJumpToTrade={handleJumpToTrade}
              onInspectSnapshot={handleInspectConclusionSnapshot}
            />
          ) : (
            <div className="conclusions-list" data-testid="conclusions-list">
              {filteredConclusions.map((item) => (
                <article
                  key={item.conclusionId}
                  className={`item-card conclusion-card${focusedConclusionId === item.conclusionId ? " is-focused" : ""}`}
                  data-testid={`conclusion-card-${item.conclusionId}`}
                >
                  <div className="item-row">
                    <div className="badge-row">
                      <span className={`source-badge source-${item.source.toLowerCase()}`}>
                        {t.outputSources[item.source]}
                      </span>
                      <span className="kind-badge">{au.conclusionScopeKinds[item.scopeKind]}</span>
                      <span className="kind-badge">{au.conclusionVerdicts[item.verdict]}</span>
                      <span className="kind-badge">{au.analysisModes[item.analysisMode]}</span>
                    </div>
                    <span className="mono-small">{formatLocalTimestamp(item.createdTs)}</span>
                  </div>

                  <div className="conclusion-meta-row mono-small">
                    <span>
                      {item.instrumentIds.length > 0
                        ? item.instrumentIds.join(", ")
                        : au.marketWideAccount}
                      {item.timeframes.length > 0 ? ` (${item.timeframes.join(", ")})` : ""}
                    </span>
                    <span>
                      {t.localizeAuditPrincipal(item.principal)} · {item.actorId}
                      {item.reportedActor ? ` (${item.reportedActor})` : ""}
                      {item.model ? ` · ${item.model}` : ""}
                      {item.mcpSessionId ? ` · mcp:${item.mcpSessionId.slice(0, 8)}` : ""}
                    </span>
                  </div>

                  <h4 className="item-title wrap-anywhere">{item.title}</h4>
                  <p className="draft-rationale wrap-anywhere">{item.summary}</p>

                  {item.keyFindings.length > 0 && (
                    <ul className="briefing-findings">
                      {item.keyFindings.map((finding, idx) => (
                        <li className="wrap-anywhere" key={`${item.conclusionId}-f-${idx}`}>
                          {finding}
                        </li>
                      ))}
                    </ul>
                  )}

                  {item.rationale && (
                    <p className="briefing-rationale wrap-anywhere">
                      <strong>{t.briefingRationaleLabel}:</strong> {item.rationale}
                    </p>
                  )}

                  <div className="conclusion-links-row">
                    <button
                      type="button"
                      className="btn-secondary btn-xs audit-jump-btn"
                      data-testid={`conclusion-card-jump-${item.conclusionId}`}
                      onClick={() => handleJumpToTrade(item)}
                    >
                      <Crosshair size={11} aria-hidden="true" /> {at.jumpToTradeBtn}
                    </button>
                    {item.snapshotIds.map((snapId) => (
                      <button
                        key={`${item.conclusionId}-${snapId}`}
                        type="button"
                        className="snapshot-link-btn"
                        data-testid={`conclusion-snapshot-${snapId}`}
                        onClick={() => handleInspectConclusionSnapshot(item, snapId)}
                      >
                        {t.snapshotBtn(snapId)}
                      </button>
                    ))}
                    {item.wakeupId && (
                      <span className="kind-badge mono-small">
                        {au.linkPrefixWakeup}
                        {item.wakeupId}
                      </span>
                    )}
                    {item.briefingId && (
                      <span className="kind-badge mono-small">
                        {au.linkPrefixBriefing}
                        {item.briefingId}
                      </span>
                    )}
                    {item.draftId && (
                      <span className="kind-badge mono-small">
                        {au.linkPrefixDraft}
                        {item.draftId}
                      </span>
                    )}
                    {item.roundId && (
                      <span className="kind-badge mono-small">
                        {au.linkPrefixRound}
                        {item.roundId}
                      </span>
                    )}
                    {item.replaySessionId && (
                      <span className="kind-badge mono-small">
                        {au.linkPrefixReplay}
                        {item.replaySessionId}
                      </span>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}

          {conclusionsNextCursor !== null && loadMoreConclusions && (
            <div className="conclusions-footer">
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="conclusions-load-more"
                disabled={conclusionsLoading}
                onClick={() => void loadMoreConclusions()}
              >
                {conclusionsLoading
                  ? bu.audit.conclusionsLoading
                  : bu.audit.conclusionsLoadMoreBtn}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
