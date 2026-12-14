import { useMemo, useState } from "react";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { useWorkbench } from "../context/WorkbenchContext.js";
import {
  formatLocalTimestamp,
  formatReadableDecimal,
  formatSignedReadableDecimal,
} from "../lib/format.js";

function areAmountsZeroSum(amounts: readonly string[]): boolean {
  let maxScale = 0;
  const parsed: Array<{ readonly negative: boolean; readonly intPart: string; readonly fracPart: string }> = [];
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
 * Gateway Security Audit, and Venue Reconciliation workspace.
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
  const [reconciling, setReconciling] = useState(false);

  const conservationSummary = useMemo(() => {
    let unbalancedCount = 0;
    for (const tr of ledgerTransfers) {
      if (!areAmountsZeroSum(tr.entries.map((e) => e.amount))) {
        unbalancedCount += 1;
      }
    }
    return { total: ledgerTransfers.length, unbalancedCount };
  }, [ledgerTransfers]);

  const deniedAudits = useMemo(
    () => audits.filter((a) => a.decision === "DENY"),
    [audits],
  );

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
            {conservationSummary.unbalancedCount === 0 ? "0 unbalanced" : `${conservationSummary.unbalancedCount} unbalanced`} (
            {conservationSummary.total} txns)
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

      <div className="item-card audit-section-card" data-testid="audit-journal-section">
        <div className="section-header">
          <h3>{bu.audit.journalSectionTitle}</h3>
          {tradeJournalSummary && (
            <span className="muted-count mono-small">
              {ep.compliantLabel} {tradeJournalSummary.compliantTrades} /{" "}
              {tradeJournalSummary.totalTrades} · {ep.violationLabel}{" "}
              {tradeJournalSummary.violationTrades}
            </span>
          )}
        </div>
        {tradeJournalEntries.length === 0 ? (
          <div className="terminal-empty mono-small">{ep.emptyJournal}</div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="terminal-table mono-small" data-testid="audit-journal-table">
              <thead>
                <tr>
                  <th>Instrument / Side</th>
                  <th>Compliance</th>
                  <th>Planned R</th>
                  <th>Actual R</th>
                  <th>R Leakage</th>
                  <th>Realized Net</th>
                  <th>Interventions</th>
                </tr>
              </thead>
              <tbody>
                {tradeJournalEntries.map((entry) => (
                  <tr key={entry.journalId} data-testid={`audit-journal-row-${entry.journalId}`}>
                    <td>
                      <strong>{entry.instrumentId}</strong> ({entry.direction.toUpperCase()})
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

      <div className="item-card audit-section-card" data-testid="audit-ledger-section">
        <div className="section-header">
          <h3>{bu.audit.ledgerSectionTitle}</h3>
          <span className="muted-count">{ledgerTransfers.length}</span>
        </div>
        {ledgerTransfers.length === 0 ? (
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
                  <th>Timestamp</th>
                </tr>
              </thead>
              <tbody>
                {ledgerTransfers.map((tr) => (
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
                    <td>{formatLocalTimestamp(tr.createdTs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="item-card audit-section-card" data-testid="audit-gateway-section">
        <div className="section-header">
          <h3>{bu.audit.auditSectionTitle}</h3>
          <span className="muted-count">
            {audits.length} audits · {reconciliationReports.length} reconcile
          </span>
        </div>
        {audits.length === 0 && reconciliationReports.length === 0 ? (
          <div className="terminal-empty mono-small">{bu.audit.emptyAudit}</div>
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
                {audits.slice(0, 12).map((a) => (
                  <tr key={a.requestId}>
                    <td>{formatLocalTimestamp(a.tsUtc)}</td>
                    <td>{a.principal}</td>
                    <td>{a.action}</td>
                    <td>
                      <span className={`kind-badge ${a.decision === "ALLOW" ? "is-up" : "is-down"}`}>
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
    </section>
  );
}
