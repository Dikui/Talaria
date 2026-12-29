import { useState } from "react";
import { ChevronDown, ChevronUp, ShieldCheck } from "lucide-react";
import {
  TradePlanPayloadSchema,
  addDec,
  assertDecimalStr,
  cmpDec,
  type ExecutionIntervention,
  type PositionRound,
  type ProposalDraft,
} from "@talaria/types";
import { classifyStopDragIntervention } from "../../chart/execution-chart-helpers.js";
import { useWorkbench } from "../context/WorkbenchContext.js";
import {
  formatDisplayPrice,
  formatLocalTimestamp,
  formatReadableDecimal,
  formatSignedReadableDecimal,
} from "../lib/format.js";
import { GatewayHttpError } from "../lib/gateway-client.js";
import { formatLocalizedDraftPayloadSummary } from "../lib/i18n.js";

type DockTab = "positions" | "orders" | "drafts" | "history";

function makeDockCommandId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  return `${prefix}-${rand}`;
}

function isClosedRound(round: PositionRound): boolean {
  return (
    round.status === "CLOSED" ||
    round.status === "CANCELLED" ||
    round.status === "LIQUIDATED"
  );
}

export interface ExecutionTerminalDockProps {
  readonly expanded?: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
}

/**
 * Full-width collapsible bottom trading terminal dock combining TradingView Account Manager,
 * Binance/OKX horizontal Positions table, and Tealstreet one-click inline risk actions.
 */
export function ExecutionTerminalDock({
  expanded,
  onExpandedChange,
}: ExecutionTerminalDockProps = {}) {
  const {
    locale,
    messages: t,
    activeSubAccountId = "paper-default",
    accountSummary = null,
    executionRounds = [],
    drafts = [], editingDraftId,
    focusedReplay = null,
    inBarReplay = false,
    activeBacktestReplay = null,
    isAnyReplayActive: ctxAnyReplayActive,
    interveneExecution,
    reconcileExecutionVenue,
    reviewDraft,
    setActiveWorkspaceMode,
  } = useWorkbench();
  const isAnyReplayActive =
    ctxAnyReplayActive ??
    (Boolean(focusedReplay) || Boolean(inBarReplay) || Boolean(activeBacktestReplay));

  const bu = t.benchmarkUi;
  const ep = t.executionPanel;
  const [internalCollapsed, setInternalCollapsed] = useState(true);
  const collapsed = expanded !== undefined ? !expanded : internalCollapsed;
  const setCollapsed = (next: boolean | ((prev: boolean) => boolean)) => {
    const nextCollapsed = typeof next === "function" ? next(collapsed) : next;
    if (expanded === undefined) {
      setInternalCollapsed(nextCollapsed);
    }
    onExpandedChange?.(!nextCollapsed);
  };
  const [activeTab, setActiveTab] = useState<DockTab>("positions");
  const [stopInputs, setStopInputs] = useState<Record<string, string>>({});
  const [pendingWiden, setPendingWiden] = useState<{
    readonly roundId: string;
    readonly newStopLossPrice: string;
  } | null>(null);
  const [staleDraftIds, setStaleDraftIds] = useState<Record<string, string>>({});
  const [reconciling, setReconciling] = useState(false);
  const [dockError, setDockError] = useState<string | null>(null);

  const activeRounds = executionRounds.filter((r) => !isClosedRound(r));
  const historyRounds = executionRounds.filter(isClosedRound);
  const pendingTradePlans = drafts.filter(
    (d) => d.status === "PENDING_REVIEW" && d.kind === "trade_plan",
  );
  const protectiveOrderCount = activeRounds.reduce(
    (sum, r) => sum + 1 + r.takeProfitTargets.length,
    0,
  );
  const nonCompliantRounds = activeRounds.filter((r) => r.complianceStatus !== "COMPLIANT");
  const hasComplianceAlert = nonCompliantRounds.length > 0;
  const zeroDec = assertDecimalStr("0");
  const totalUnrealizedPnl = activeRounds.reduce(
    (sum, r) => addDec(sum, r.unrealizedPnl),
    zeroDec,
  );
  const pnlSign = cmpDec(totalUnrealizedPnl, zeroDec);
  const complianceTooltip = hasComplianceAlert
    ? nonCompliantRounds
        .map(
          (r) =>
            `${r.instrumentId}: ${bu.audit.complianceStatuses[r.complianceStatus] ?? r.complianceStatus}`,
        )
        .join("\n")
    : bu.dock.compliantLabel;
  const ledgerSeq = accountSummary?.ledgerSeq ?? 0;

  const dispatchIntervention = async (
    round: PositionRound,
    kind: ExecutionIntervention["kind"],
    extra?: {
      readonly newStopLossPrice?: string;
      readonly reduceRatioPct?: string;
      readonly humanConfirmedRiskIncrease?: boolean;
    },
  ) => {
    if (!interveneExecution || isAnyReplayActive) return;
    setDockError(null);
    try {
      await interveneExecution({
        commandId: makeDockCommandId(`dock-${kind.toLowerCase()}`),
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
        actorId: "human-terminal-dock",
        tsUtc: Date.now(),
      });
    } catch (error) {
      setDockError(error instanceof Error ? error.message : String(error));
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
      setDockError(t.invalidStopPriceError(raw));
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

  const handleBeAll = async () => {
    if (isAnyReplayActive) return;
    for (const round of activeRounds) {
      await dispatchIntervention(round, "MOVE_TO_BREAKEVEN");
    }
  };

  const handleApproveDraft = async (draft: ProposalDraft, acknowledgeStale = false) => {
    if (isAnyReplayActive) return;
    setDockError(null);
    try {
      await reviewDraft(draft.draftId, "APPROVED", {
        ...(draft.version !== undefined ? { expectedVersion: draft.version } : {}),
        ...(draft.contentHash !== undefined ? { expectedContentHash: draft.contentHash } : {}),
        ...(acknowledgeStale ? { acknowledgeStale: true } : {}),
        deliberationMs: Math.max(0, Date.now() - draft.createdTs),
      });
      setStaleDraftIds((prev) => {
        if (!prev[draft.draftId]) return prev;
        const copy = { ...prev };
        delete copy[draft.draftId];
        return copy;
      });
    } catch (error) {
      const isStale =
        (error instanceof GatewayHttpError && error.code === "DRAFT_STALE") ||
        (error instanceof Error && error.message.includes("DRAFT_STALE"));
      if (isStale) {
        setStaleDraftIds((prev) => ({
          ...prev,
          [draft.draftId]: error instanceof Error ? error.message : "DRAFT_STALE",
        }));
      } else {
        setDockError(error instanceof Error ? error.message : String(error));
      }
    }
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
    <section
      className={`terminal-dock${collapsed ? " is-collapsed" : ""}`}
      data-testid="execution-terminal-dock"
      data-collapsed={collapsed ? "true" : "false"}
    >
      <div className="terminal-dock-bar">
        <div className="terminal-dock-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "positions"}
            data-testid="dock-tab-positions"
            data-highlighted={activeRounds.length > 0 ? "true" : undefined}
            className={`${activeTab === "positions" ? "btn-primary" : "btn-secondary"} btn-xs${
              activeRounds.length > 0 ? " has-count-highlight" : ""
            }${hasComplianceAlert ? " has-compliance-alert" : ""}`}
            onClick={() => {
              setActiveTab("positions");
              setCollapsed(false);
            }}
          >
            {bu.dock.positionsTab} ({activeRounds.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "orders"}
            data-testid="dock-tab-orders"
            data-highlighted={protectiveOrderCount > 0 ? "true" : undefined}
            className={`${activeTab === "orders" ? "btn-primary" : "btn-secondary"} btn-xs${
              protectiveOrderCount > 0 ? " has-count-highlight" : ""
            }`}
            onClick={() => {
              setActiveTab("orders");
              setCollapsed(false);
            }}
          >
            {bu.dock.ordersTab} ({protectiveOrderCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "drafts"}
            data-testid="dock-tab-drafts"
            data-highlighted={pendingTradePlans.length > 0 ? "true" : undefined}
            className={`${activeTab === "drafts" ? "btn-primary" : "btn-secondary"} btn-xs${
              pendingTradePlans.length > 0 ? " has-count-highlight" : ""
            }`}
            onClick={() => {
              setActiveTab("drafts");
              setCollapsed(false);
            }}
          >
            {bu.dock.draftsTab} ({pendingTradePlans.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "history"}
            data-testid="dock-tab-history"
            className={activeTab === "history" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
            onClick={() => {
              setActiveTab("history");
              setCollapsed(false);
            }}
          >
            {bu.dock.historyTab} ({historyRounds.length})
          </button>
        </div>

        {activeRounds.length > 0 && (
          <div className="dock-risk-summary mono-small" data-testid="dock-risk-summary">
            <span
              className="dock-upnl-wrap"
              title={`${bu.dock.unrealizedLabel}: ${totalUnrealizedPnl}`}
            >
              <span className="dock-upnl-label">{bu.dock.unrealizedLabel}</span>{" "}
              <strong
                className={pnlSign > 0 ? "is-up" : pnlSign < 0 ? "is-down" : ""}
              >
                {formatSignedReadableDecimal(totalUnrealizedPnl, 2)}
              </strong>
            </span>
            <span
              className={`dock-compliance-badge${hasComplianceAlert ? " is-alert" : ""}`}
              data-testid="dock-compliance-badge"
              data-alert={hasComplianceAlert ? "true" : "false"}
              title={complianceTooltip}
            >
              <span className="dock-compliance-dot" aria-hidden="true" />
              {hasComplianceAlert
                ? bu.dock.complianceAlertLabel(nonCompliantRounds.length)
                : bu.dock.compliantLabel}
            </span>
          </div>
        )}

        <div className="terminal-dock-meta mono-small">
          {accountSummary && (
            <span
              className="dock-account-pill"
              title={`${ep.availableLabel}=${accountSummary.balances.ASSET_AVAILABLE ?? "0"} · ${ep.compositeLeverageLabel}=${accountSummary.compositeLeverage}x`}
            >
              {ep.availableLabel}:{" "}
              <strong>
                {formatReadableDecimal(accountSummary.balances.ASSET_AVAILABLE ?? "0", 2)}
              </strong>{" "}
              · {ep.compositeLeverageLabel}:{" "}
              <strong>{formatReadableDecimal(accountSummary.compositeLeverage, 2)}x</strong>
            </span>
          )}
          <span className="dock-zerosum-badge">
            <ShieldCheck size={12} aria-hidden="true" /> {bu.dock.zeroSumOk} · #{ledgerSeq}
          </span>
          {activeRounds.length > 0 && interveneExecution && (
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="dock-be-all-btn"
              disabled={isAnyReplayActive}
              onClick={() => void handleBeAll()}
            >
              {bu.dock.beAllBtn}
            </button>
          )}
          {reconcileExecutionVenue && (
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="dock-reconcile-btn"
              disabled={reconciling}
              onClick={() => void handleReconcile()}
            >
              {reconciling ? ep.reconcilingBtn : ep.reconcileBtn}
            </button>
          )}
          {setActiveWorkspaceMode && (
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="dock-open-audit-btn"
              onClick={() => setActiveWorkspaceMode("audit")}
            >
              {bu.dock.openAuditBtn}
            </button>
          )}
          <button
            type="button"
            className="btn-secondary btn-xs"
            data-testid="dock-toggle-btn"
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? (
              <>
                <ChevronUp size={12} aria-hidden="true" /> {bu.dock.expandBtn}
              </>
            ) : (
              <>
                <ChevronDown size={12} aria-hidden="true" /> {bu.dock.collapseBtn}
              </>
            )}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="terminal-dock-body">
          {dockError && (
            <div className="form-error" role="alert" style={{ marginBottom: 6 }}>
              {dockError}
            </div>
          )}

          {pendingWiden && (
            <div
              className="item-card terminal-widen-bar"
              data-testid={`dock-widen-confirm-${pendingWiden.roundId}`}
            >
              <span className="mono-small is-down">{ep.widenConfirmPrompt}</span>
              <div className="action-row">
                <button
                  type="button"
                  className="btn-danger-outline btn-xs"
                  data-testid={`dock-widen-confirm-btn-${pendingWiden.roundId}`}
                  disabled={isAnyReplayActive}
                  onClick={() => {
                    if (isAnyReplayActive) return;
                    const targetRound = executionRounds.find(
                      (r) => r.roundId === pendingWiden.roundId,
                    );
                    const nextStop = pendingWiden.newStopLossPrice;
                    setPendingWiden(null);
                    if (targetRound) {
                      void dispatchIntervention(targetRound, "WIDEN_STOP", {
                        newStopLossPrice: nextStop,
                        humanConfirmedRiskIncrease: true,
                      });
                    }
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

          {activeTab === "positions" &&
            (activeRounds.length === 0 ? (
              <div className="terminal-empty mono-small" data-testid="dock-empty-positions">
                {bu.dock.emptyPositions}
              </div>
            ) : (
              <table className="terminal-table mono-small" data-testid="dock-positions-table">
                <thead>
                  <tr>
                    <th>{t.executionDock.positionsCols.instrument}</th>
                    <th>{t.executionDock.positionsCols.sideMargin}</th>
                    <th>{t.executionDock.positionsCols.qtyPeak}</th>
                    <th>{t.executionDock.positionsCols.entry}</th>
                    <th>{t.executionDock.positionsCols.hardSl}</th>
                    <th>{t.executionDock.positionsCols.pnlFees}</th>
                    <th>{t.executionDock.positionsCols.compliance}</th>
                    <th>{t.executionDock.positionsCols.actions}</th>
                  </tr>
                </thead>
                <tbody>
                  {activeRounds.map((round) => (
                    <tr key={round.roundId} data-testid={`dock-round-row-${round.roundId}`}>
                      <td>
                        <strong>{round.instrumentId}</strong>{" "}
                        <span className="kind-badge">
                          {t.positionRoundStatuses[round.status] ?? round.status}
                        </span>
                      </td>
                      <td className={round.direction === "long" ? "is-up" : "is-down"}>
                        {t.tradeDirections[round.direction]} · {round.leverage}x{" "}
                        {t.marginModes[round.marginMode] ?? round.marginMode}
                      </td>
                      <td>
                        {formatReadableDecimal(round.currentQty, 4)} (
                        {formatReadableDecimal(round.peakQty, 4)})
                      </td>
                      <td>{formatDisplayPrice(round.entryAvgPrice)}</td>
                      <td className="is-down">
                        <strong>{formatDisplayPrice(round.stopLossPrice)}</strong>
                      </td>
                      <td
                        title={t.executionDock.pnlFeeTooltip(
                          round.unrealizedPnl,
                          round.totalFees,
                        )}
                      >
                        {formatSignedReadableDecimal(round.unrealizedPnl, 2)} /{" "}
                        {t.executionDock.feeLabel} {formatReadableDecimal(round.totalFees, 2)}
                      </td>
                      <td>
                        <span
                          className={`kind-badge ${round.complianceStatus === "COMPLIANT" ? "is-up" : "is-down"}`}
                        >
                          {bu.audit.complianceStatuses[round.complianceStatus] ??
                            round.complianceStatus}
                        </span>
                      </td>
                      <td>
                        {interveneExecution && (
                          <div className="dock-inline-actions">
                            <input
                              type="text"
                              className="compact-input dock-stop-input"
                              data-testid={`dock-stop-input-${round.roundId}`}
                              placeholder={ep.newStopPlaceholder}
                              disabled={isAnyReplayActive}
                              value={stopInputs[round.roundId] ?? ""}
                              onChange={(e) =>
                                setStopInputs((prev) => ({
                                  ...prev,
                                  [round.roundId]: e.target.value,
                                }))
                              }
                            />
                            <button
                              type="button"
                              className="btn-secondary btn-xs"
                              data-testid={`dock-stop-btn-${round.roundId}`}
                              disabled={isAnyReplayActive}
                              onClick={() => void handleStopAdjust(round)}
                            >
                              {ep.tightenStopBtn}
                            </button>
                            <button
                              type="button"
                              className="btn-secondary btn-xs"
                              data-testid={`dock-MOVE_TO_BREAKEVEN-${round.roundId}`}
                              disabled={isAnyReplayActive}
                              onClick={() =>
                                void dispatchIntervention(round, "MOVE_TO_BREAKEVEN")
                              }
                            >
                              {ep.moveToBreakevenBtn}
                            </button>
                            <button
                              type="button"
                              className="btn-secondary btn-xs"
                              data-testid={`dock-REDUCE_RATIO-${round.roundId}`}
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
                              data-testid={`dock-CLOSE_ALL-${round.roundId}`}
                              disabled={isAnyReplayActive}
                              onClick={() => void dispatchIntervention(round, "CLOSE_ALL")}
                            >
                              {ep.closeAllBtn}
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ))}

          {activeTab === "orders" &&
            (activeRounds.length === 0 ? (
              <div className="terminal-empty mono-small" data-testid="dock-empty-orders">
                {bu.dock.emptyOrders}
              </div>
            ) : (
              <table className="terminal-table mono-small" data-testid="dock-orders-table">
                <thead>
                  <tr>
                    <th>{t.executionDock.ordersCols.instrument}</th>
                    <th>{t.executionDock.ordersCols.custody}</th>
                    <th>{t.executionDock.ordersCols.type}</th>
                    <th>{t.executionDock.ordersCols.triggerPrice}</th>
                    <th>{t.executionDock.ordersCols.qtyRatio}</th>
                    <th>{t.executionDock.ordersCols.round}</th>
                  </tr>
                </thead>
                <tbody>
                  {activeRounds.flatMap((round) => [
                    <tr key={`${round.roundId}-sl`}>
                      <td>{round.instrumentId}</td>
                      <td>
                        <span className="kind-badge">
                          {round.venueStopOrderId
                            ? t.executionDock.custodyAlgoPlusCore
                            : t.executionDock.custodyCoreDual}
                        </span>
                      </td>
                      <td className="is-down">{t.executionDock.orderTypeHardStop}</td>
                      <td>{formatDisplayPrice(round.stopLossPrice)}</td>
                      <td>
                        {formatReadableDecimal(round.currentQty, 4)}
                        {t.executionDock.reduceOnlySuffix}
                      </td>
                      <td>{round.roundId}</td>
                    </tr>,
                    ...round.takeProfitTargets.map((tp, idx) => (
                      <tr key={`${round.roundId}-tp-${idx}`}>
                        <td>{round.instrumentId}</td>
                        <td>
                          <span className="kind-badge">
                            {t.executionDock.custodyCoreTarget(idx + 1)}
                          </span>
                        </td>
                        <td className="is-up">{t.executionDock.orderTypeTakeProfit}</td>
                        <td>{formatDisplayPrice(tp.price)}</td>
                        <td>{formatReadableDecimal(tp.ratioPct, 1)}%</td>
                        <td>{round.roundId}</td>
                      </tr>
                    )),
                  ])}
                </tbody>
              </table>
            ))}

          {activeTab === "drafts" &&
            (pendingTradePlans.length === 0 ? (
              <div className="terminal-empty mono-small" data-testid="dock-empty-drafts">
                {bu.dock.emptyDrafts}
              </div>
            ) : (
              <table className="terminal-table mono-small" data-testid="dock-drafts-table">
                <thead>
                  <tr>
                    <th>{t.executionDock.draftsCols.title}</th>
                    <th>{t.executionDock.draftsCols.instrument}</th>
                    <th>{t.executionDock.draftsCols.plan}</th>
                    <th>{t.executionDock.draftsCols.sizing}</th>
                    <th>{t.executionDock.draftsCols.action}</th>
                  </tr>
                </thead>
                <tbody>
                  {pendingTradePlans.map((draft) => {
                    const parsed = TradePlanPayloadSchema.safeParse(draft.payload);
                    const tp = parsed.success ? parsed.data : null;
                    return (
                      <tr key={draft.draftId} data-testid={`dock-draft-row-${draft.draftId}`}>
                        <td>
                          <span className="kind-badge">{t.outputSources[draft.source]}</span>{" "}
                          {draft.title}
                        </td>
                        <td>{draft.instrumentId}</td>
                        <td>
                          {tp
                            ? `${t.tradeDirections[tp.direction]} ${bu.agentReplay.entryTypes[tp.entryType] ?? tp.entryType}${tp.entryPrice ? ` @ ${formatDisplayPrice(tp.entryPrice)}` : ""} · ${t.tradePlanPreview.slLabel} ${formatDisplayPrice(tp.stopLossPrice)}`
                            : formatLocalizedDraftPayloadSummary(draft, locale)}
                        </td>
                        <td>
                          {tp
                            ? `${t.sizingModes[tp.sizingMode] ?? tp.sizingMode} · ${t.marginModes[tp.marginMode ?? "isolated"] ?? (tp.marginMode ?? "isolated")} ${tp.leverage ?? 10}x`
                            : "—"}
                        </td>
                        <td>
                          <div className="dock-inline-actions">
                            <button
                              type="button"
                              className="btn-primary btn-xs"
                              data-testid={`dock-approve-draft-${draft.draftId}`}
                              disabled={isAnyReplayActive || editingDraftId === draft.draftId}
                              onClick={() => void handleApproveDraft(draft)}
                            >
                              {t.confirmPromoteBtn}
                            </button>
                            {staleDraftIds[draft.draftId] && (
                              <button
                                type="button"
                                className="btn-danger-outline btn-xs"
                                data-testid={`dock-ack-stale-${draft.draftId}`}
                                disabled={isAnyReplayActive || editingDraftId === draft.draftId}
                                onClick={() => void handleApproveDraft(draft, true)}
                              >
                                {ep.draftStaleAckBtn}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn-secondary btn-xs"
                              data-testid={`dock-reject-draft-${draft.draftId}`}
                              onClick={() => void reviewDraft(draft.draftId, "REJECTED")}
                            >
                              {t.discardBtn}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ))}

          {activeTab === "history" &&
            (historyRounds.length === 0 ? (
              <div className="terminal-empty mono-small" data-testid="dock-empty-history">
                {bu.dock.emptyHistory}
              </div>
            ) : (
              <table className="terminal-table mono-small" data-testid="dock-history-table">
                <thead>
                  <tr>
                    <th>{t.executionDock.historyCols.instrument}</th>
                    <th>{t.executionDock.historyCols.sideStatus}</th>
                    <th>{t.executionDock.historyCols.entry}</th>
                    <th>{t.executionDock.historyCols.finalSl}</th>
                    <th>{t.executionDock.historyCols.realizedPnl}</th>
                    <th>{t.executionDock.historyCols.feesFunding}</th>
                    <th>{t.executionDock.historyCols.compliance}</th>
                    <th>{t.executionDock.historyCols.closed}</th>
                  </tr>
                </thead>
                <tbody>
                  {historyRounds.map((round) => (
                    <tr key={round.roundId}>
                      <td>{round.instrumentId}</td>
                      <td>
                        {t.tradeDirections[round.direction]} ·{" "}
                        {t.positionRoundStatuses[round.status] ?? round.status}
                      </td>
                      <td>{formatDisplayPrice(round.entryAvgPrice)}</td>
                      <td>{formatDisplayPrice(round.stopLossPrice)}</td>
                      <td className={Number(round.realizedPnl) >= 0 ? "is-up" : "is-down"}>
                        {formatSignedReadableDecimal(round.realizedPnl, 2)}
                      </td>
                      <td>
                        {formatReadableDecimal(round.totalFees, 2)} /{" "}
                        {formatSignedReadableDecimal(round.netFunding, 2)}
                      </td>
                      <td>
                        <span
                          className={`kind-badge ${round.complianceStatus === "COMPLIANT" ? "is-up" : "is-down"}`}
                        >
                          {bu.audit.complianceStatuses[round.complianceStatus] ??
                            round.complianceStatus}
                        </span>
                      </td>
                      <td>{formatLocalTimestamp(round.closedTs ?? round.openedTs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ))}
        </div>
      )}
    </section>
  );
}
