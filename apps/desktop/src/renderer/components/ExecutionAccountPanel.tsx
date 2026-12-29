import { useEffect, useRef, useState } from "react";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import {
  SYSTEM_TRADING_MODES,
  assertDecimalStr,
  resolveSubAccountAutonomyMode,
  type PositionRound,
  type SizingDecision,
  type SystemTradingMode,
  type TradeDirection,
} from "@talaria/types";
import { classifyStopDragIntervention } from "../../chart/execution-chart-helpers.js";
import { useWorkbench } from "../context/WorkbenchContext.js";
import {
  formatDisplayPrice,
  formatJournalLeakage,
  formatJournalR,
  formatLocalTimestamp,
  formatReadableDecimal,
  formatSignedReadableDecimal,
} from "../lib/format.js";
import {
  formatSubAccountOptionLabel,
  localizeInterventionSummary,
  localizeLedgerPurpose,
} from "../lib/i18n.js";

export interface ExecutionAccountPanelProps {
  readonly compactHeader?: boolean;
}

type ExecutionPanelTab = "positions" | "ledger" | "journal" | "ticket";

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
    locale,
    messages: t,
    instrumentId = "BINANCE:BTC-USDT-PERP",
    bars = [],
    systemMode,
    focusedReplay = null,
    inBarReplay = false,
    activeBacktestReplay = null,
    isAnyReplayActive: ctxAnyReplayActive,
    subAccounts = [],
    activeSubAccountId = "paper-default",
    setActiveSubAccountId,
    accountSummary = null,
    executionRounds = [],
    ledgerTransfers = [],
    tradeJournalEntries = [],
    tradeJournalSummary = null,
    setTradingMode,
    upsertSubAccount,
    releaseLatchingStop,
    requestUnlockConfirm,
    interveneExecution,
    reconcileExecutionVenue,
    previewPositionSizing,
    submitTradePlanDraft,
  } = useWorkbench();

  const isAnyReplayActive =
    ctxAnyReplayActive ??
    (Boolean(focusedReplay) || Boolean(inBarReplay) || Boolean(activeBacktestReplay));

  const ep = t.executionPanel;
  const bu = t.benchmarkUi;
  const [activeTab, setActiveTab] = useState<ExecutionPanelTab>("positions");
  const [reconciling, setReconciling] = useState(false);
  const [togglingAutonomy, setTogglingAutonomy] = useState(false);
  const [stopInputs, setStopInputs] = useState<Record<string, string>>({});
  const [pendingWiden, setPendingWiden] = useState<{
    readonly roundId: string;
    readonly newStopLossPrice: string;
  } | null>(null);
  const [interventionError, setInterventionError] = useState<string | null>(null);
  const [modeError, setModeError] = useState<string | null>(null);
  const [confirmingUnlock, setConfirmingUnlock] = useState(false);
  const [unlockBusy, setUnlockBusy] = useState(false);

  useEffect(() => {
    if (systemMode !== "LATCHED_STOP") {
      setConfirmingUnlock(false);
    }
  }, [systemMode]);

  const defaultClose = bars.length > 0 ? bars[bars.length - 1]!.close : "50000";
  const [ticketDir, setTicketDir] = useState<TradeDirection>("long");
  const [ticketEntry, setTicketEntry] = useState<string>(() => defaultClose);
  const [ticketSl, setTicketSl] = useState<string>(() =>
    String(Math.round(Number(defaultClose) * 0.985 * 10) / 10),
  );
  const [ticketTp, setTicketTp] = useState<string>(() =>
    String(Math.round(Number(defaultClose) * 1.03 * 10) / 10),
  );
  const [ticketRUnit, setTicketRUnit] = useState<string>("1");
  const [ticketLeverage, setTicketLeverage] = useState<string>("10");
  const [ticketSizing, setTicketSizing] = useState<SizingDecision | null>(null);
  const [ticketBusy, setTicketBusy] = useState(false);
  const [ticketStatus, setTicketStatus] = useState<string | null>(null);

  const activeSubAccountIdRef = useRef(activeSubAccountId);
  activeSubAccountIdRef.current = activeSubAccountId;
  const prevSubAccountIdRef = useRef(activeSubAccountId);
  useEffect(() => {
    if (prevSubAccountIdRef.current !== activeSubAccountId) {
      prevSubAccountIdRef.current = activeSubAccountId;
      setPendingWiden(null);
      setStopInputs({});
      setTicketSizing(null);
      setTicketStatus(null);
      setInterventionError(null);
    }
  }, [activeSubAccountId]);

  const scopedExecutionRounds = executionRounds.filter((r) => r.subAccountId === activeSubAccountId);
  const scopedSummary =
    accountSummary?.config.subAccountId === activeSubAccountId ? accountSummary : null;
  const scopedLedgerTransfers = ledgerTransfers.filter(
    (tr) => tr.subAccountId === activeSubAccountId,
  );
  const scopedTradeJournalEntries = tradeJournalEntries.filter(
    (entry) => entry.subAccountId === activeSubAccountId,
  );
  const scopedTradeJournalSummary =
    tradeJournalSummary?.subAccountId === activeSubAccountId ? tradeJournalSummary : null;

  const ledgerSeq = scopedSummary?.ledgerSeq ?? 0;
  const selectedSubAccount =
    subAccounts.find((sa) => sa.subAccountId === activeSubAccountId) ??
    scopedSummary?.config ??
    null;
  const autonomyMode = selectedSubAccount
    ? resolveSubAccountAutonomyMode(selectedSubAccount)
    : "DRAFT_ONLY";
  const isPaperSubAccount = selectedSubAccount?.mode === "paper";

  const handleToggleAutonomy = async () => {
    if (
      isAnyReplayActive ||
      !upsertSubAccount ||
      !selectedSubAccount ||
      selectedSubAccount.mode !== "paper" ||
      togglingAutonomy
    ) {
      return;
    }
    setTogglingAutonomy(true);
    setInterventionError(null);
    try {
      const nextAutonomy = autonomyMode === "PAPER_AUTONOMOUS" ? "DRAFT_ONLY" : "PAPER_AUTONOMOUS";
      await upsertSubAccount({
        ...selectedSubAccount,
        agentAutonomyMode: nextAutonomy,
        updatedTs: Date.now(),
      });
    } catch (error) {
      setInterventionError(error instanceof Error ? error.message : String(error));
    } finally {
      setTogglingAutonomy(false);
    }
  };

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
    if (!interveneExecution || isAnyReplayActive) return;
    if (round.subAccountId !== activeSubAccountId) return;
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
    if (isAnyReplayActive) return;
    const raw = (stopInputs[round.roundId] ?? "").trim();
    if (!raw) return;
    let stopDec;
    try {
      stopDec = assertDecimalStr(raw);
    } catch {
      setInterventionError(t.invalidStopPriceError(raw));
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

  const handlePreviewTicket = async () => {
    if (!previewPositionSizing || ticketBusy) return;
    const targetSub = activeSubAccountId;
    setTicketBusy(true);
    setTicketStatus(null);
    setInterventionError(null);
    try {
      const decision = await previewPositionSizing({
        subAccountId: targetSub,
        instrumentId,
        direction: ticketDir,
        entryPrice: assertDecimalStr(ticketEntry.trim() || defaultClose),
        stopLossPrice: assertDecimalStr(ticketSl.trim()),
        ...(ticketTp.trim() ? { takeProfitPrice: assertDecimalStr(ticketTp.trim()) } : {}),
        sizingMode: "r_unit",
        rUnitPct: assertDecimalStr(ticketRUnit.trim() || "1"),
        leverage: Math.max(1, Number.parseInt(ticketLeverage, 10) || 10),
        marginMode: scopedSummary?.config.marginMode ?? selectedSubAccount?.marginMode ?? "isolated",
      });
      if (activeSubAccountIdRef.current !== targetSub) return;
      setTicketSizing(decision);
    } catch (error) {
      if (activeSubAccountIdRef.current !== targetSub) return;
      setInterventionError(error instanceof Error ? error.message : String(error));
    } finally {
      setTicketBusy(false);
    }
  };

  const handleCreateTicketDraft = async () => {
    if (!submitTradePlanDraft || ticketBusy || isAnyReplayActive) return;
    const targetSub = activeSubAccountId;
    setTicketBusy(true);
    setTicketStatus(null);
    setInterventionError(null);
    try {
      const entryDec = assertDecimalStr(ticketEntry.trim() || defaultClose);
      const slDec = assertDecimalStr(ticketSl.trim());
      const tpDec = ticketTp.trim() ? assertDecimalStr(ticketTp.trim()) : undefined;
      await submitTradePlanDraft({
        instrumentId,
        title: t.executionRoundUi.ticketDraftTitle(
          t.tradeDirections[ticketDir],
          instrumentId,
          ticketRUnit,
        ),
        rationale: t.executionRoundUi.ticketDraftRationale,
        payload: {
          subAccountId: targetSub,
          instrumentId,
          direction: ticketDir,
          entryType: "MARKET",
          entryPrice: entryDec,
          stopLossPrice: slDec,
          ...(tpDec ? { takeProfitTargets: [{ price: tpDec, ratioPct: assertDecimalStr("100") }] } : {}),
          sizingMode: "r_unit",
          rUnitPct: assertDecimalStr(ticketRUnit.trim() || "1"),
          leverage: Math.max(1, Number.parseInt(ticketLeverage, 10) || 10),
          marginMode: scopedSummary?.config.marginMode ?? selectedSubAccount?.marginMode ?? "isolated",
          validUntilTs: Date.now() + 30 * 60_000,
        },
      });
      if (activeSubAccountIdRef.current !== targetSub) return;
      setTicketStatus(bu.ticket.draftCreatedMsg);
    } catch (error) {
      if (activeSubAccountIdRef.current !== targetSub) return;
      setInterventionError(error instanceof Error ? error.message : String(error));
    } finally {
      setTicketBusy(false);
    }
  };

  const handleSelectMode = async (mode: SystemTradingMode) => {
    if (!setTradingMode || isAnyReplayActive) return;
    setModeError(null);
    const res = await setTradingMode(mode, `Workbench mode -> ${mode}`);
    if (res && !res.ok) {
      setModeError(res.error);
    }
  };

  const handleConfirmInlineUnlock = async () => {
    if (unlockBusy) return;
    setUnlockBusy(true);
    setModeError(null);
    try {
      const res = await releaseLatchingStop();
      if (res && !res.ok) {
        setModeError(res.error);
        return;
      }
      setConfirmingUnlock(false);
    } finally {
      setUnlockBusy(false);
    }
  };

  return (
    <div className="panel-body" data-testid="panel-execution">
      <section className="panel-section">
        <div className="section-header">
          {!compactHeader && <h3>{ep.panelTitle}</h3>}
          {compactHeader && <h3>{ep.panelTitle}</h3>}
          <span className="kind-badge" data-testid="execution-current-mode">
            {t.systemMode[systemMode]}
          </span>
        </div>

        <div className="badge-row" role="group" aria-label={ep.modeLabel}>
          {SYSTEM_TRADING_MODES.map((mode: SystemTradingMode) => (
            <button
              key={mode}
              type="button"
              data-testid={`execution-mode-btn-${mode}`}
              className={systemMode === mode ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
              disabled={isAnyReplayActive || !setTradingMode || (systemMode === "LATCHED_STOP" && mode !== "LATCHED_STOP")}
              onClick={() => void handleSelectMode(mode)}
            >
              {t.systemMode[mode]}
            </button>
          ))}
          {systemMode === "LATCHED_STOP" && (
            <button
              type="button"
              data-testid="execution-release-stop-btn"
              className="btn-danger-outline btn-xs"
              onClick={() => {
                setModeError(null);
                if (requestUnlockConfirm) {
                  requestUnlockConfirm();
                } else {
                  setConfirmingUnlock(true);
                }
              }}
            >
              {ep.releaseStopBtn}
            </button>
          )}
        </div>

        {confirmingUnlock && systemMode === "LATCHED_STOP" && (
          <div
            className="storage-confirm-bar"
            role="alertdialog"
            data-testid="execution-unlock-confirm"
            style={{ marginTop: 8 }}
          >
            <span className="storage-confirm-text">{t.unlockConfirmBody}</span>
            <div className="storage-confirm-actions">
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="execution-unlock-cancel-btn"
                disabled={unlockBusy}
                onClick={() => setConfirmingUnlock(false)}
              >
                {t.cancelBtn}
              </button>
              <button
                type="button"
                className="btn-danger btn-xs"
                data-testid="execution-unlock-confirm-btn"
                disabled={unlockBusy}
                onClick={() => void handleConfirmInlineUnlock()}
              >
                {unlockBusy ? t.unlockConfirmPendingBtn : t.unlockConfirmBtn}
              </button>
            </div>
          </div>
        )}

        {modeError && (
          <p className="mono-small is-down" role="alert" data-testid="execution-mode-error" style={{ marginTop: 6 }}>
            {modeError}
          </p>
        )}

        <div className="item-row" style={{ marginTop: 8 }}>
          <label className="mono-small">
            {ep.subAccountLabel}:{" "}
            <select
              className="compact-input"
              data-testid="execution-subaccount-select"
              value={activeSubAccountId}
              onChange={(e) => setActiveSubAccountId?.(e.target.value)}
            >
              {subAccounts.length === 0 ? (
                <option value={activeSubAccountId}>{activeSubAccountId}</option>
              ) : (
                subAccounts.map((sa) => (
                  <option key={sa.subAccountId} value={sa.subAccountId}>
                    {formatSubAccountOptionLabel(sa, locale)}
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

        {selectedSubAccount && (
          <div className="item-row" style={{ marginTop: 6 }}>
            <span className="mono-small">
              {ep.autonomyLabel}:{" "}
              <span
                className={
                  isPaperSubAccount && autonomyMode === "PAPER_AUTONOMOUS"
                    ? "kind-badge is-up"
                    : "kind-badge"
                }
                data-testid="execution-autonomy-badge"
              >
                {isPaperSubAccount
                  ? autonomyMode === "PAPER_AUTONOMOUS"
                    ? ep.autonomyEnabled
                    : ep.autonomyDraftOnly
                  : ep.autonomyLiveLocked}
              </span>
            </span>
            {isPaperSubAccount && upsertSubAccount && (
              <button
                type="button"
                className={
                  autonomyMode === "PAPER_AUTONOMOUS" ? "btn-secondary btn-xs" : "btn-primary btn-xs"
                }
                data-testid="execution-autonomy-toggle-btn"
                disabled={togglingAutonomy || isAnyReplayActive}
                onClick={() => void handleToggleAutonomy()}
              >
                {autonomyMode === "PAPER_AUTONOMOUS"
                  ? ep.autonomyDisableBtn
                  : ep.autonomyEnableBtn}
              </button>
            )}
          </div>
        )}

        {scopedSummary && (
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
            <div title={scopedSummary.equity}>
              {ep.equityLabel}:{" "}
              <strong>{formatReadableDecimal(scopedSummary.equity, 2)}</strong>{" "}
              {scopedSummary.config.quoteAsset}
            </div>
            <div title={scopedSummary.balances.ASSET_AVAILABLE ?? "0"}>
              {ep.availableLabel}:{" "}
              <strong>
                {formatReadableDecimal(scopedSummary.balances.ASSET_AVAILABLE ?? "0", 2)}
              </strong>
            </div>
            <div title={scopedSummary.balances.ASSET_PENDING_RESERVE ?? "0"}>
              {ep.pendingReserveLabel}:{" "}
              <strong>
                {formatReadableDecimal(scopedSummary.balances.ASSET_PENDING_RESERVE ?? "0", 2)}
              </strong>
            </div>
            <div title={scopedSummary.balances.ASSET_MARGIN_LOCKED ?? "0"}>
              {ep.lockedMarginLabel}:{" "}
              <strong>
                {formatReadableDecimal(scopedSummary.balances.ASSET_MARGIN_LOCKED ?? "0", 2)}
              </strong>
            </div>
            <div title={`${scopedSummary.compositeLeverage}x`}>
              {ep.compositeLeverageLabel}:{" "}
              <strong>{formatReadableDecimal(scopedSummary.compositeLeverage, 2)}x</strong>
            </div>
            <div>
              {ep.lossStreakLabel}: <strong>{scopedSummary.consecutiveLosses}</strong>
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
        <button
          type="button"
          data-testid="execution-tab-ticket"
          className={activeTab === "ticket" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
          onClick={() => setActiveTab("ticket")}
        >
          {bu.ticket.tabLabel}
        </button>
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
            <span className="muted-count">{scopedExecutionRounds.length}</span>
          </div>

          {scopedExecutionRounds.length === 0 ? (
            <div className="empty-state empty-state-compact" data-testid="execution-empty-rounds">
              <span>{ep.emptyRounds}</span>
            </div>
          ) : (
            <div className="card-stack">
              {scopedExecutionRounds.map((round) => {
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
                        <span className="kind-badge">{t.tradeDirections[round.direction]}</span>
                        <span className="kind-badge">
                          {t.positionRoundStatuses[round.status] ?? round.status}
                        </span>
                        <span
                          className={`kind-badge ${round.complianceStatus === "COMPLIANT" ? "is-up" : "is-down"}`}
                        >
                          {bu.audit.complianceStatuses[round.complianceStatus] ??
                            round.complianceStatus}
                        </span>
                      </div>
                      <span className="mono-small">{round.instrumentId}</span>
                    </div>

                    <div className="mono-small" style={{ marginTop: 4 }}>
                      {t.executionRoundUi.qtyLabel}: {formatReadableDecimal(round.currentQty, 4)} (
                      {t.executionRoundUi.peakLabel} {formatReadableDecimal(round.peakQty, 4)}) ·{" "}
                      {t.executionRoundUi.entryLabel}: {formatDisplayPrice(round.entryAvgPrice)} ·{" "}
                      {t.executionRoundUi.slLabel}: {formatDisplayPrice(round.stopLossPrice)} ·{" "}
                      {t.marginModes[round.marginMode] ?? round.marginMode} {round.leverage}x
                    </div>
                    <div
                      className="mono-small"
                      title={`${t.executionRoundUi.realizedLabel}=${round.realizedPnl} ${t.executionRoundUi.unrealizedLabel}=${round.unrealizedPnl} ${t.executionRoundUi.feesLabel}=${round.totalFees} ${t.executionRoundUi.fundingLabel}=${round.netFunding}`}
                    >
                      {t.executionRoundUi.realizedLabel}:{" "}
                      {formatSignedReadableDecimal(round.realizedPnl, 2)} ·{" "}
                      {t.executionRoundUi.unrealizedLabel}:{" "}
                      {formatSignedReadableDecimal(round.unrealizedPnl, 2)} ·{" "}
                      {t.executionRoundUi.feesLabel}: {formatReadableDecimal(round.totalFees, 2)} ·{" "}
                      {t.executionRoundUi.fundingLabel}:{" "}
                      {formatSignedReadableDecimal(round.netFunding, 2)}
                    </div>

                    {!isClosed && interveneExecution && (
                      <div style={{ marginTop: 6 }}>
                        <div className="item-row" style={{ gap: 4 }}>
                          <input
                            type="text"
                            className="compact-input"
                            data-testid={`execution-stop-input-${round.roundId}`}
                            placeholder={ep.newStopPlaceholder}
                            disabled={isAnyReplayActive}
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
                            disabled={isAnyReplayActive}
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
                                disabled={isAnyReplayActive}
                                onClick={() => {
                                  if (isAnyReplayActive) return;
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
                            disabled={isAnyReplayActive}
                            onClick={() => void dispatchIntervention(round, "MOVE_TO_BREAKEVEN")}
                          >
                            {ep.moveToBreakevenBtn}
                          </button>
                          <button
                            type="button"
                            className="btn-secondary btn-xs"
                            data-testid={`execution-REDUCE_RATIO-${round.roundId}`}
                            disabled={isAnyReplayActive}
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
                            disabled={isAnyReplayActive}
                            onClick={() => void dispatchIntervention(round, "CLOSE_ALL")}
                          >
                            {ep.closeAllBtn}
                          </button>
                          {round.status === "PENDING_ENTRY" && (
                            <button
                              type="button"
                              className="btn-danger-outline btn-xs"
                              data-testid={`execution-CANCEL_ENTRY-${round.roundId}`}
                              disabled={isAnyReplayActive}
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
            <span className="muted-count">{scopedLedgerTransfers.length}</span>
          </div>
          {scopedLedgerTransfers.length === 0 ? (
            <div className="empty-state empty-state-compact">
              <span>{ep.emptyLedger}</span>
            </div>
          ) : (
            <div className="card-stack">
              {scopedLedgerTransfers.map((tr) => (
                <article
                  key={tr.transferId}
                  className="item-card mono-small"
                  data-testid={`execution-ledger-transfer-${tr.transferId}`}
                >
                  <div className="item-row">
                    <strong>{localizeLedgerPurpose(t, tr.purpose)}</strong>
                    <span className="kind-badge">
                      {bu.audit.ledgerStatuses[tr.status] ?? tr.status}
                    </span>
                  </div>
                  <div title={`${tr.amount} ${tr.asset}`}>
                    #{tr.seq} · {formatReadableDecimal(tr.amount, 2)} {tr.asset} (
                    {t.executionRoundUi.postingsCount(tr.entries.length)}) ·{" "}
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
          {scopedTradeJournalSummary && (
            <div
              className="item-card mono-small"
              data-testid="execution-journal-summary"
              style={{ marginBottom: 8 }}
            >
              <div className="item-row">
                <span>
                  <ShieldCheck size={12} aria-hidden="true" /> {ep.compliantLabel}:{" "}
                  <strong>{scopedTradeJournalSummary.compliantTrades}</strong> / {scopedTradeJournalSummary.totalTrades}
                </span>
                <span
                  className="is-up"
                  title={`${scopedTradeJournalSummary.compliantPnl} (${scopedTradeJournalSummary.compliantTotalR}R)`}
                >
                  {ep.compliantPnlLabel}: {formatReadableDecimal(scopedTradeJournalSummary.compliantPnl, 2)} (
                  {formatReadableDecimal(scopedTradeJournalSummary.compliantTotalR, 2)}R)
                </span>
              </div>
              <div className="item-row" style={{ marginTop: 4 }}>
                <span>
                  <ShieldAlert size={12} aria-hidden="true" /> {ep.violationLabel}:{" "}
                  <strong>{scopedTradeJournalSummary.violationTrades}</strong>
                </span>
                <span
                  className="is-down"
                  title={`${scopedTradeJournalSummary.violationPnl} / ${formatJournalLeakage(scopedTradeJournalSummary, ep.pendingViolations, true)}`}
                >
                  {ep.violationPnlLabel}: {formatReadableDecimal(scopedTradeJournalSummary.violationPnl, 2)} ·{" "}
                  {ep.rLeakageLabel}:{" "}
                  {formatJournalLeakage(scopedTradeJournalSummary, ep.pendingViolations)}
                </span>
              </div>
            </div>
          )}
          {scopedTradeJournalEntries.length === 0 ? (
            <div className="empty-state empty-state-compact">
              <span>{ep.emptyJournal}</span>
            </div>
          ) : (
            <div className="card-stack">
              {scopedTradeJournalEntries.map((entry) => (
                <article
                  key={entry.journalId}
                  className="item-card mono-small"
                  data-testid={`execution-journal-entry-${entry.journalId}`}
                >
                  <div className="item-row">
                    <strong>
                      {entry.instrumentId} ({t.tradeDirections[entry.direction]})
                    </strong>
                    <span
                      className={`kind-badge ${entry.complianceStatus === "COMPLIANT" ? "is-up" : "is-down"}`}
                    >
                      {bu.audit.complianceStatuses[entry.complianceStatus] ??
                        entry.complianceStatus}
                    </span>
                  </div>
                  <div
                    title={`${t.executionRoundUi.plannedLabel} ${formatJournalR(entry.plannedR, "—", true)} / ${t.executionRoundUi.actualLabel} ${entry.actualR}R / ${t.executionRoundUi.leakageLabel} ${formatJournalR(entry.complianceLeakageR, ep.pendingEvaluation, true)} / ${t.executionRoundUi.netLabel} ${entry.realizedNetPnl}`}
                  >
                    {t.executionRoundUi.plannedLabel}: {formatJournalR(entry.plannedR)} ·{" "}
                    {t.executionRoundUi.actualLabel}: {formatReadableDecimal(entry.actualR, 2)}R ·{" "}
                    {t.executionRoundUi.leakageLabel}:{" "}
                    {formatJournalR(entry.complianceLeakageR, ep.pendingEvaluation)} ·{" "}
                    {t.executionRoundUi.netLabel}:{" "}
                    {formatSignedReadableDecimal(entry.realizedNetPnl, 2)}
                  </div>
                  {entry.interventionsSummary && (
                    <div>{localizeInterventionSummary(entry.interventionsSummary, locale)}</div>
                  )}
                </article>
              ))}
            </div>
          )}
        </section>
      )}

      {activeTab === "ticket" && (
        <section className="panel-section" data-testid="execution-sizing-ticket">
          <div className="section-header">
            <h3>{bu.ticket.title}</h3>
            <span className="muted-count">{instrumentId}</span>
          </div>
          <div className="badge-row" style={{ marginBottom: 6 }}>
            {(["long", "short"] as const).map((dir) => (
              <button
                key={dir}
                type="button"
                className={ticketDir === dir ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
                data-testid={`execution-ticket-dir-${dir}`}
                onClick={() => setTicketDir(dir)}
              >
                {t.tradeDirections[dir]}
              </button>
            ))}
          </div>
          <div className="research-grid-2">
            <label className="research-sub-field">
              <span>{bu.ticket.entryLabel}</span>
              <input
                type="text"
                className="compact-input"
                data-testid="execution-ticket-entry"
                value={ticketEntry}
                onChange={(e) => setTicketEntry(e.target.value)}
              />
            </label>
            <label className="research-sub-field">
              <span>{bu.ticket.stopLossLabel}</span>
              <input
                type="text"
                className="compact-input"
                data-testid="execution-ticket-sl"
                value={ticketSl}
                onChange={(e) => setTicketSl(e.target.value)}
              />
            </label>
            <label className="research-sub-field">
              <span>{bu.ticket.takeProfitLabel}</span>
              <input
                type="text"
                className="compact-input"
                data-testid="execution-ticket-tp"
                value={ticketTp}
                onChange={(e) => setTicketTp(e.target.value)}
              />
            </label>
            <label className="research-sub-field">
              <span>{bu.ticket.riskPctLabel}</span>
              <input
                type="text"
                className="compact-input"
                data-testid="execution-ticket-runit"
                value={ticketRUnit}
                onChange={(e) => setTicketRUnit(e.target.value)}
              />
            </label>
            <label className="research-sub-field">
              <span>{bu.ticket.leverageLabel}</span>
              <input
                type="text"
                className="compact-input"
                data-testid="execution-ticket-leverage"
                value={ticketLeverage}
                onChange={(e) => setTicketLeverage(e.target.value)}
              />
            </label>
          </div>
          <div className="action-row" style={{ marginTop: 8 }}>
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="execution-ticket-preview-btn"
              disabled={!previewPositionSizing || ticketBusy}
              onClick={() => void handlePreviewTicket()}
            >
              {bu.ticket.previewBtn}
            </button>
            <button
              type="button"
              className="btn-primary btn-xs"
              data-testid="execution-ticket-submit-draft-btn"
              disabled={!submitTradePlanDraft || ticketBusy || isAnyReplayActive}
              onClick={() => void handleCreateTicketDraft()}
            >
              {bu.ticket.createDraftBtn}
            </button>
          </div>
          {ticketStatus && (
            <p className="mono-small is-up" style={{ marginTop: 6 }}>
              {ticketStatus}
            </p>
          )}
          {ticketSizing && (
            <div
              className="item-card mono-small"
              data-testid="execution-ticket-result"
              style={{ marginTop: 8, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4 }}
            >
              <div>
                {bu.ticket.qtyLabel}: <strong>{formatReadableDecimal(ticketSizing.qty, 4)}</strong>
              </div>
              <div>
                {bu.ticket.marginLabel}:{" "}
                <strong>{formatReadableDecimal(ticketSizing.initialMargin, 2)}</strong>
              </div>
              <div>
                {bu.ticket.liqLabel}:{" "}
                <strong>{formatDisplayPrice(ticketSizing.estimatedLiquidationPrice)}</strong>
              </div>
              <div>
                {bu.ticket.netRrLabel}:{" "}
                <strong>{formatReadableDecimal(ticketSizing.netRR, 2)}</strong>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
