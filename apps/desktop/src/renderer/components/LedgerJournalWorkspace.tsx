import { useMemo, useState } from "react";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import type { AuditDecision, LedgerTransferStatus, Principal } from "@talaria/types";
import { useWorkbench } from "../context/WorkbenchContext.js";
import {
  formatLocalTimestamp,
  formatReadableDecimal,
  formatSignedReadableDecimal,
} from "../lib/format.js";

type AuditSubTab = "journal" | "ledger" | "security";
type JournalComplianceFilter = "all" | "violation" | "compliant";
type LedgerStatusFilter = "ALL" | LedgerTransferStatus;
type SecurityDecisionFilter = "DENY" | "ALL" | AuditDecision;
type SecurityPrincipalFilter = "ALL" | Principal;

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
    activeSubAccountId = "paper-default",
    accountSummary = null,
    ledgerTransfers = [],
    tradeJournalEntries = [],
    tradeJournalSummary = null,
    reconciliationReports = [],
    audits = [],
    reconcileExecutionVenue,
  } = useWorkbench();

  const ep = t.executionPanel;
  const bu = t.benchmarkUi;

  const [activeTab, setActiveTab] = useState<AuditSubTab>("journal");
  const [journalFilter, setJournalFilter] = useState<JournalComplianceFilter>("all");
  const [ledgerStatusFilter, setLedgerStatusFilter] = useState<LedgerStatusFilter>("ALL");
  const [decisionFilter, setDecisionFilter] = useState<SecurityDecisionFilter>("DENY");
  const [principalFilter, setPrincipalFilter] = useState<SecurityPrincipalFilter>("ALL");
  const [reconciling, setReconciling] = useState(false);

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
            {conservationSummary.unbalancedCount === 0
              ? "0 unbalanced"
              : `${conservationSummary.unbalancedCount} unbalanced`}{" "}
            ({conservationSummary.total} txns)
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
              ? `${formatSignedReadableDecimal(tradeJournalSummary.violationPnl, 2)} · ${formatReadableDecimal(tradeJournalSummary.totalComplianceLeakageR, 2)}R`
              : "0 · 0R"}
          </strong>
        </div>

        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{bu.audit.blockedAttemptsLabel}</span>
          <div className="audit-kpi-action-row">
            <strong className={`mono-small ${deniedAudits.length > 0 ? "is-down" : ""}`}>
              {deniedAudits.length} / {audits.length}
              {latestReconcile ? ` · ${latestReconcile.status}` : ""}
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
            DENY {deniedAudits.length}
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
                    <th>Instrument / Side</th>
                    <th>Source</th>
                    <th>Compliance</th>
                    <th>Planned R</th>
                    <th>Actual R</th>
                    <th>R Leakage</th>
                    <th>Realized Net</th>
                    <th>Interventions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredJournal.map((entry) => (
                    <tr key={entry.journalId} data-testid={`audit-journal-row-${entry.journalId}`}>
                      <td>
                        <strong>{entry.instrumentId}</strong> ({entry.direction.toUpperCase()})
                      </td>
                      <td>
                        <span className="kind-badge">{entry.source}</span>
                      </td>
                      <td>
                        <span
                          className={`kind-badge ${entry.complianceStatus === "COMPLIANT" ? "is-up" : "is-down"}`}
                        >
                          {entry.complianceStatus}
                        </span>
                      </td>
                      <td>{formatReadableDecimal(entry.plannedR, 2)}R</td>
                      <td>{formatReadableDecimal(entry.actualR, 2)}R</td>
                      <td className={Number(entry.complianceLeakageR) < 0 ? "is-down" : ""}>
                        {formatReadableDecimal(entry.complianceLeakageR, 2)}R
                      </td>
                      <td className={Number(entry.realizedNetPnl) >= 0 ? "is-up" : "is-down"}>
                        {formatSignedReadableDecimal(entry.realizedNetPnl, 2)}
                      </td>
                      <td>{entry.interventionsSummary || "—"}</td>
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
                    {statusKey === "ALL" ? bu.audit.filterAll : statusKey.toUpperCase()}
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
                    <th>Seq</th>
                    <th>Purpose</th>
                    <th>Status</th>
                    <th>Amount</th>
                    <th>Double-Entry Account Postings (Sum = 0)</th>
                    <th>Check</th>
                    <th>Timestamp</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTransfers.map((tr) => {
                    const balanced = conservationSummary.balancedById.get(tr.transferId) ?? true;
                    return (
                      <tr key={tr.transferId} data-testid={`audit-ledger-row-${tr.transferId}`}>
                        <td>#{tr.seq}</td>
                        <td>
                          <strong>{tr.purpose}</strong>
                        </td>
                        <td>
                          <span className="kind-badge is-up">{tr.status}</span>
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
                                    `${e.accountCode}: ${formatSignedReadableDecimal(e.amount, 2)}`,
                                )
                                .join(" | ")}
                        </td>
                        <td>
                          <span className={`kind-badge ${balanced ? "is-up" : "is-down"}`}>
                            {balanced ? "Σ=0 ✓" : "ERR"}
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
                  <option value="EXTERNAL_AGENT">EXTERNAL_AGENT</option>
                  <option value="HUMAN">HUMAN</option>
                  <option value="RESEARCH_SCRIPT">RESEARCH_SCRIPT</option>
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
                      <th>Timestamp</th>
                      <th>Principal</th>
                      <th>Action</th>
                      <th>Decision</th>
                      <th>Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredAudits.map((a) => (
                      <tr key={a.requestId} data-testid={`audit-security-row-${a.requestId}`}>
                        <td>{formatLocalTimestamp(a.tsUtc)}</td>
                        <td>{a.principal}</td>
                        <td>{a.action}</td>
                        <td>
                          <span
                            className={`kind-badge ${a.decision === "ALLOW" ? "is-up" : "is-down"}`}
                          >
                            {a.decision === "DENY" && <ShieldAlert size={11} aria-hidden="true" />}{" "}
                            {a.decision}
                          </span>
                        </td>
                        <td>{a.reason}</td>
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
                      <th>Timestamp</th>
                      <th>SubAccount</th>
                      <th>Venue / Trigger</th>
                      <th>Status</th>
                      <th>Mode Rec</th>
                      <th>Discrepancies</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reconciliationReports.map((rep) => (
                      <tr key={rep.reportId} data-testid={`audit-reconcile-row-${rep.reportId}`}>
                        <td>{formatLocalTimestamp(rep.checkedTs)}</td>
                        <td>{rep.subAccountId}</td>
                        <td>
                          {rep.venue} ({rep.trigger})
                        </td>
                        <td>
                          <span
                            className={`kind-badge ${rep.status === "MATCHED" || rep.status === "REPAIRED" ? "is-up" : "is-down"}`}
                          >
                            {rep.status}
                          </span>
                        </td>
                        <td>{rep.recommendedMode}</td>
                        <td>
                          {rep.discrepancies.length === 0
                            ? "0 discrepancies"
                            : rep.discrepancies
                                .map((d) => `[${d.kind}] ${d.message}`)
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
    </section>
  );
}
