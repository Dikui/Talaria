import { useState } from "react";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import {
  SYSTEM_TRADING_MODES,
  assertDecimalStr,
  type PositionRound,
  type SystemTradingMode,
} from "@talaria/types";
import { classifyStopDragIntervention } from "../../chart/execution-chart-helpers.js";
import { useWorkbench } from "../context/WorkbenchContext.js";
import { formatLocalTimestamp } from "../lib/format.js";

export interface ExecutionAccountPanelProps {
  readonly compactHeader?: boolean;
}

type ExecutionPanelTab = "positions" | "ledger" | "journal";

function makeCommandId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  return `${prefix}-${rand}`;
}

export function ExecutionAccountPanel({
  compactHeader = false,
}: ExecutionAccountPanelProps = {}) {
  const {
    messages: t,
    systemMode,
    subAccounts = [],
    activeSubAccountId = "paper-default",
    setActiveSubAccountId,
    accountSummary = null,
    executionRounds = [],
    ledgerTransfers = [],
    tradeJournalEntries = [],
    tradeJournalSummary = null,
    setTradingMode,
    releaseLatchingStop,
    interveneExecution,
    reconcileExecutionVenue,
  } = useWorkbench();

  const ep = t.executionPanel;
  const [activeTab, setActiveTab] = useState<ExecutionPanelTab>("positions");
  const [reconciling, setReconciling] = useState(false);
  const [stopInputs, setStopInputs] = useState<Record<string, string>>({});
  const [pendingWiden, setPendingWiden] = useState<{
    readonly roundId: string;
    readonly newStopLossPrice: string;
  } | null>(null);
  const [interventionError, setInterventionError] = useState<string | null>(null);

  const ledgerSeq = accountSummary?.ledgerSeq ?? 0;

  const dispatchIntervention = async (
    round: PositionRound,
    kind:
      | "TIGHTEN_STOP"
      | "WIDEN_STOP"
      | "MOVE_TO_BREAKEVEN"
      | "REDUCE_RATIO"
      | "CLOSE_ALL"
      | "CANCEL_ENTRY",
    extra?: {
      readonly newStopLossPrice?: string;
      readonly reduceRatioPct?: string;
      readonly humanConfirmedRiskIncrease?: boolean;
    },
  ) => {
    if (!interveneExecution) return;
    setInterventionError(null);
    try {
      await interveneExecution({
        commandId: makeCommandId(`cmd-${kind.toLowerCase()}`),
        subAccountId: round.subAccountId,
        roundId: round.roundId,
        kind,
        basedOnLedgerSeq: Math.max(round.ledgerSeq, ledgerSeq),
        ...(extra?.newStopLossPrice
          ? { newStopLossPrice: assertDecimalStr(extra.newStopLossPrice.trim()) }
          : {}),
        ...(extra?.reduceRatioPct
          ? { reduceRatioPct: assertDecimalStr(extra.reduceRatioPct) }
          : {}),
        ...(extra?.humanConfirmedRiskIncrease ? { humanConfirmedRiskIncrease: true } : {}),
        actorId: "human-workbench",
        tsUtc: Date.now(),
      });
    } catch (error) {
      setInterventionError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleStopAdjust = async (round: PositionRound) => {
    const raw = (stopInputs[round.roundId] ?? "").trim();
    if (!raw) return;
    let stopDec;
    try {
      stopDec = assertDecimalStr(raw);
    } catch {
      setInterventionError(`Invalid stop price: ${raw}`);
      return;
    }
    const cls = classifyStopDragIntervention(round, stopDec);
    if (cls.kind === "NOOP") return;
    if (cls.requiresConfirm) {
      setPendingWiden({ roundId: round.roundId, newStopLossPrice: stopDec });
      return;
    }
    await dispatchIntervention(round, "TIGHTEN_STOP", { newStopLossPrice: stopDec });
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
    <div className="panel-body" data-testid="panel-execution">
      <section className="panel-section">
        <div className="section-header">
          {!compactHeader && <h3>{ep.panelTitle}</h3>}
          {compactHeader && <h3>{ep.panelTitle}</h3>}
          <span className="kind-badge" data-testid="execution-current-mode">
            {systemMode}
          </span>
        </div>

        <div className="badge-row" role="group" aria-label={ep.modeLabel}>
          {SYSTEM_TRADING_MODES.map((mode: SystemTradingMode) => (
            <button
              key={mode}
              type="button"
              data-testid={`execution-mode-btn-${mode}`}
              className={systemMode === mode ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
              disabled={!setTradingMode || (systemMode === "LATCHED_STOP" && mode !== "LATCHED_STOP")}
              onClick={() => void setTradingMode?.(mode, `Workbench mode -> ${mode}`)}
            >
              {mode}
            </button>
          ))}
          {systemMode === "LATCHED_STOP" && (
            <button
              type="button"
              data-testid="execution-release-stop-btn"
              className="btn-danger-outline btn-xs"
              onClick={() => void releaseLatchingStop()}
            >
              {ep.releaseStopBtn}
            </button>
          )}
        </div>

        <div className="item-row" style={{ marginTop: 8 }}>
          <label className="mono-small">
            {ep.subAccountLabel}:{" "}
            <select
              data-testid="execution-subaccount-select"
              value={activeSubAccountId}
              onChange={(e) => setActiveSubAccountId?.(e.target.value)}
            >
              {subAccounts.length === 0 ? (
                <option value={activeSubAccountId}>{activeSubAccountId}</option>
              ) : (
                subAccounts.map((sa) => (
                  <option key={sa.subAccountId} value={sa.subAccountId}>
                    {sa.displayName} ({sa.mode})
                  </option>
                ))
              )}
            </select>
          </label>
          <button
            type="button"
            className="btn-secondary btn-xs"
            data-testid="execution-reconcile-btn"
            disabled={!reconcileExecutionVenue || reconciling}
            onClick={() => void handleReconcile()}
          >
            {reconciling ? ep.reconcilingBtn : ep.reconcileBtn}
          </button>
        </div>

        {accountSummary && (
          <div
            className="item-card mono-small"
            data-testid="execution-account-summary"
            style={{
              marginTop: 8,
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: "4px 10px",
            }}
          >
            <div>
              {ep.equityLabel}: <strong>{accountSummary.equity}</strong> {accountSummary.config.quoteAsset}
            </div>
            <div>
              {ep.availableLabel}: <strong>{accountSummary.balances.ASSET_AVAILABLE ?? "0"}</strong>
            </div>
            <div>
              {ep.pendingReserveLabel}:{" "}
              <strong>{accountSummary.balances.ASSET_PENDING_RESERVE ?? "0"}</strong>
            </div>
            <div>
              {ep.lockedMarginLabel}:{" "}
              <strong>{accountSummary.balances.ASSET_MARGIN_LOCKED ?? "0"}</strong>
            </div>
            <div>
              {ep.compositeLeverageLabel}: <strong>{accountSummary.compositeLeverage}x</strong>
            </div>
            <div>
              {ep.lossStreakLabel}: <strong>{accountSummary.consecutiveLosses}</strong>
            </div>
          </div>
        )}
      </section>

      <div className="badge-row" style={{ marginBottom: 8 }}>
        {(["positions", "ledger", "journal"] as const).map((tabKey) => (
          <button
            key={tabKey}
            type="button"
            data-testid={`execution-tab-${tabKey}`}
            className={activeTab === tabKey ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
            onClick={() => setActiveTab(tabKey)}
          >
            {ep.tabs[tabKey]}
          </button>
        ))}
      </div>

      {interventionError && (
        <div className="empty-state empty-state-compact" role="alert">
          <span className="is-down">{interventionError}</span>
        </div>
      )}

      {activeTab === "positions" && (
        <section className="panel-section" data-testid="execution-rounds-section">
          <div className="section-header">
            <h3>{ep.activeRoundsTitle}</h3>
            <span className="muted-count">{executionRounds.length}</span>
          </div>

          {executionRounds.length === 0 ? (
            <div className="empty-state empty-state-compact" data-testid="execution-empty-rounds">
              <span>{ep.emptyRounds}</span>
            </div>
          ) : (
            <div className="card-stack">
              {executionRounds.map((round) => {
                const isClosed =
                  round.status === "CLOSED" ||
                  round.status === "CANCELLED" ||
                  round.status === "LIQUIDATED";
                const showWidenPrompt = pendingWiden?.roundId === round.roundId;
                return (
                  <article
                    key={round.roundId}
                    className="item-card"
                    data-testid={`execution-round-card-${round.roundId}`}
                  >
                    <div className="item-row">
                      <div className="badge-row">
                        <span className="kind-badge">{round.direction.toUpperCase()}</span>
                        <span className="kind-badge">{round.status}</span>
                        <span
                          className={`kind-badge ${round.complianceStatus === "COMPLIANT" ? "is-up" : "is-down"}`}
                        >
                          {round.complianceStatus}
                        </span>
                      </div>
                      <span className="mono-small">{round.instrumentId}</span>
                    </div>

                    <div className="mono-small" style={{ marginTop: 4 }}>
                      Qty: {round.currentQty} (peak {round.peakQty}) · Entry: {round.entryAvgPrice} ·
                      SL: {round.stopLossPrice} · {round.marginMode} {round.leverage}x
                    </div>
                    <div className="mono-small">
                      Realized: {round.realizedPnl} · Unrealized: {round.unrealizedPnl} · Fees:{" "}
                      {round.totalFees} · Funding: {round.netFunding}
                    </div>

                    {!isClosed && interveneExecution && (
                      <div style={{ marginTop: 6 }}>
                        <div className="item-row" style={{ gap: 4 }}>
                          <input
                            type="text"
                            data-testid={`execution-stop-input-${round.roundId}`}
                            placeholder={ep.newStopPlaceholder}
                            value={stopInputs[round.roundId] ?? ""}
                            onChange={(e) =>
                              setStopInputs((prev) => ({
                                ...prev,
                                [round.roundId]: e.target.value,
                              }))
                            }
                            style={{ width: 110 }}
                          />
                          <button
                            type="button"
                            className="btn-secondary btn-xs"
                            data-testid={`execution-stop-btn-${round.roundId}`}
                            onClick={() => void handleStopAdjust(round)}
                          >
                            {ep.tightenStopBtn}
                          </button>
                        </div>

                        {showWidenPrompt && pendingWiden && (
                          <div
                            className="item-card"
                            data-testid={`execution-widen-confirm-${round.roundId}`}
                            style={{ marginTop: 6 }}
                          >
                            <p className="mono-small is-down">{ep.widenConfirmPrompt}</p>
                            <div className="action-row">
                              <button
                                type="button"
                                className="btn-danger-outline btn-xs"
                                data-testid={`execution-widen-confirm-btn-${round.roundId}`}
                                onClick={() => {
                                  const target = pendingWiden.newStopLossPrice;
                                  setPendingWiden(null);
                                  void dispatchIntervention(round, "WIDEN_STOP", {
                                    newStopLossPrice: target,
                                    humanConfirmedRiskIncrease: true,
                                  });
                                }}
                              >
                                {ep.confirmWidenBtn}
                              </button>
                              <button
                                type="button"
                                className="btn-secondary btn-xs"
                                onClick={() => setPendingWiden(null)}
                              >
                                {ep.cancelWidenBtn}
                              </button>
                            </div>
                          </div>
                        )}

                        <div className="action-row" style={{ marginTop: 6, flexWrap: "wrap" }}>
                          <button
                            type="button"
                            className="btn-secondary btn-xs"
                            data-testid={`execution-MOVE_TO_BREAKEVEN-${round.roundId}`}
                            onClick={() => void dispatchIntervention(round, "MOVE_TO_BREAKEVEN")}
                          >
                            {ep.moveToBreakevenBtn}
                          </button>
                          <button
                            type="button"
                            className="btn-secondary btn-xs"
                            data-testid={`execution-REDUCE_RATIO-${round.roundId}`}
                            onClick={() =>
                              void dispatchIntervention(round, "REDUCE_RATIO", {
                                reduceRatioPct: "50",
                              })
                            }
                          >
                            {ep.reduceHalfBtn}
                          </button>
                          <button
                            type="button"
                            className="btn-danger-outline btn-xs"
                            data-testid={`execution-CLOSE_ALL-${round.roundId}`}
                            onClick={() => void dispatchIntervention(round, "CLOSE_ALL")}
                          >
                            {ep.closeAllBtn}
                          </button>
                          {round.status === "PENDING_ENTRY" && (
                            <button
                              type="button"
                              className="btn-danger-outline btn-xs"
                              data-testid={`execution-CANCEL_ENTRY-${round.roundId}`}
                              onClick={() => void dispatchIntervention(round, "CANCEL_ENTRY")}
                            >
                              {ep.cancelEntryBtn}
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {activeTab === "ledger" && (
        <section className="panel-section" data-testid="execution-ledger-list">
          <div className="section-header">
            <h3>{ep.ledgerTransfersTitle}</h3>
            <span className="muted-count">{ledgerTransfers.length}</span>
          </div>
          {ledgerTransfers.length === 0 ? (
            <div className="empty-state empty-state-compact">
              <span>{ep.emptyLedger}</span>
            </div>
          ) : (
            <div className="card-stack">
              {ledgerTransfers.map((tr) => (
                <article
                  key={tr.transferId}
                  className="item-card mono-small"
                  data-testid={`execution-ledger-transfer-${tr.transferId}`}
                >
                  <div className="item-row">
                    <strong>{tr.purpose}</strong>
                    <span className="kind-badge">{tr.status}</span>
                  </div>
                  <div>
                    #{tr.seq} · {tr.amount} {tr.asset} ({tr.entries.length} postings) ·{" "}
                    {formatLocalTimestamp(tr.createdTs)}
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      )}

      {activeTab === "journal" && (
        <section className="panel-section" data-testid="execution-journal-list">
          <div className="section-header">
            <h3>{ep.journalSummaryTitle}</h3>
          </div>
          {tradeJournalSummary && (
            <div
              className="item-card mono-small"
              data-testid="execution-journal-summary"
              style={{ marginBottom: 8 }}
            >
              <div className="item-row">
                <span>
                  <ShieldCheck size={12} aria-hidden="true" /> {ep.compliantLabel}:{" "}
                  <strong>{tradeJournalSummary.compliantTrades}</strong> / {tradeJournalSummary.totalTrades}
                </span>
                <span className="is-up">
                  {ep.compliantPnlLabel}: {tradeJournalSummary.compliantPnl} (
                  {tradeJournalSummary.compliantTotalR}R)
                </span>
              </div>
              <div className="item-row" style={{ marginTop: 4 }}>
                <span>
                  <ShieldAlert size={12} aria-hidden="true" /> {ep.violationLabel}:{" "}
                  <strong>{tradeJournalSummary.violationTrades}</strong>
                </span>
                <span className="is-down">
                  {ep.violationPnlLabel}: {tradeJournalSummary.violationPnl} · {ep.rLeakageLabel}:{" "}
                  {tradeJournalSummary.totalComplianceLeakageR}R
                </span>
              </div>
            </div>
          )}
          {tradeJournalEntries.length === 0 ? (
            <div className="empty-state empty-state-compact">
              <span>{ep.emptyJournal}</span>
            </div>
          ) : (
            <div className="card-stack">
              {tradeJournalEntries.map((entry) => (
                <article
                  key={entry.journalId}
                  className="item-card mono-small"
                  data-testid={`execution-journal-entry-${entry.journalId}`}
                >
                  <div className="item-row">
                    <strong>
                      {entry.instrumentId} ({entry.direction.toUpperCase()})
                    </strong>
                    <span
                      className={`kind-badge ${entry.complianceStatus === "COMPLIANT" ? "is-up" : "is-down"}`}
                    >
                      {entry.complianceStatus}
                    </span>
                  </div>
                  <div>
                    Planned: {entry.plannedR}R · Actual: {entry.actualR}R · Leakage:{" "}
                    {entry.complianceLeakageR}R · Net: {entry.realizedNetPnl}
                  </div>
                  {entry.interventionsSummary && <div>{entry.interventionsSummary}</div>}
                </article>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
