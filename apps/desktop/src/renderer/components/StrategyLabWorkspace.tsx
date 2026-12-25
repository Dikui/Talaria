import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Bot, Play, Square } from "lucide-react";
import {
  TIMEFRAMES,
  assertDecimalStr,
  type BacktestJobRecord,
  type BacktestReport,
  type BacktestRequest,
  type EntryOrderType,
  type Timeframe,
} from "@talaria/types";
import { useWorkbench, type StrategyLabMode } from "../context/WorkbenchContext.js";
import {
  formatDisplayPrice,
  formatLocalDateTimeMinute,
  formatReadableDecimal,
  formatSignedReadableDecimal,
  timeframeToMs,
} from "../lib/format.js";
import { localizePluginDisplayName, localizeReplayExitReason } from "../lib/i18n.js";
import { AgentReplayLabView } from "./AgentReplayLabView.js";
import { BacktestEquityCurveSvg, SixDimWaterfallSvg } from "./ResearchPanel.js";

const DAY_MS = 86_400_000;
type LabMode = StrategyLabMode;
type LabAnalyticsTab = "overview" | "trades" | "validation";

function toUtcDateString(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function parseUtcDateStartTs(dateStr: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const [y, m, d] = dateStr.split("-").map(Number);
  const ts = Date.UTC(y!, m! - 1, d!, 0, 0, 0, 0);
  return Number.isFinite(ts) ? ts : null;
}

function parseUtcDateEndTs(dateStr: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const [y, m, d] = dateStr.split("-").map(Number);
  const ts = Date.UTC(y!, m! - 1, d!, 23, 59, 59, 999);
  return Number.isFinite(ts) ? ts : null;
}

/**
 * Full-width offline Strategy Lab & Full-Cost Backtest workspace modeled on
 * QuantConnect Backtest Results, TradingView Strategy Tester, and NinjaTrader Strategy Analyzer.
 */
export function StrategyLabWorkspace() {
  const {
    locale,
    messages: t,
    instrumentId,
    timeframe,
    instruments,
    plugins,
    bars,
    localDatasets,
    submitBacktestJob,
    listBacktestJobs,
    getBacktestJob,
    cancelBacktestJob,
    activeBacktestReplay = null,
    enterBacktestTradeReplay,
    exitBacktestTradeReplay,
    navigateToTimestamp,
    setActiveWorkspaceMode,
    activeLabMode,
    setActiveLabMode,
  } = useWorkbench();

  const ep = t.executionPanel;
  const rp = t.researchPanel;
  const bu = t.benchmarkUi;

  const [selectedInstrumentId, setSelectedInstrumentId] = useState<string>(instrumentId);
  const [selectedTimeframe, setSelectedTimeframe] = useState<Timeframe>(timeframe);
  const [pluginId, setPluginId] = useState<string>("");
  const [entryType, setEntryType] = useState<EntryOrderType>("MARKET");
  const [rUnitPct, setRUnitPct] = useState<string>("1");
  const [slPct, setSlPct] = useState<string>("2");
  const [tpRr, setTpRr] = useState<string>("2");
  const [slipBps, setSlipBps] = useState<string>("5");
  const [enableValidation, setEnableValidation] = useState<boolean>(true);
  const [activeJob, setActiveJob] = useState<BacktestJobRecord | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [localLabMode, setLocalLabMode] = useState<LabMode>("deterministic");
  const labMode: LabMode = activeLabMode ?? localLabMode;
  const setLabMode = setActiveLabMode ?? setLocalLabMode;
  const [analyticsTab, setAnalyticsTab] = useState<LabAnalyticsTab>("overview");

  const signalPlugins = useMemo(
    () => plugins.filter((p) => p.manifest.kind === "signal"),
    [plugins],
  );

  useEffect(() => {
    if (!listBacktestJobs || !getBacktestJob) return;
    let alive = true;
    void listBacktestJobs(4)
      .then(async (summaries) => {
        if (!alive || summaries.length === 0) return;
        const full = await getBacktestJob(summaries[0]!.jobId).catch(() => null);
        if (alive && full) {
          setActiveJob((cur) => cur ?? full);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [getBacktestJob, listBacktestJobs]);

  useEffect(() => {
    if (!activeJob || !getBacktestJob) return;
    if (activeJob.status !== "queued" && activeJob.status !== "running") return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void getBacktestJob(activeJob.jobId)
        .then((next) => {
          if (!cancelled) setActiveJob(next);
        })
        .catch(() => {});
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeJob, getBacktestJob]);

  const anchorCoverage = useMemo(() => {
    const dataset = localDatasets.find((d) => d.instrumentId === selectedInstrumentId);
    const tfCov = dataset?.timeframes.find((item) => item.timeframe === selectedTimeframe);
    const earliestTs =
      tfCov?.earliestBarTs ??
      (selectedInstrumentId === instrumentId && bars.length > 0 ? bars[0]!.tsEvent : undefined);
    const latestTs =
      tfCov?.latestBarTs ??
      (selectedInstrumentId === instrumentId && bars.length > 0
        ? bars[bars.length - 1]!.tsEvent
        : Date.now());
    return { earliestTs, latestTs };
  }, [bars, instrumentId, localDatasets, selectedInstrumentId, selectedTimeframe]);
  const anchorEndTs = anchorCoverage.latestTs;

  const [startDate, setStartDate] = useState<string>(() =>
    toUtcDateString(Math.max(0, anchorEndTs - Math.max(7 * DAY_MS, 60 * timeframeToMs(timeframe)))),
  );
  const [endDate, setEndDate] = useState<string>(() => toUtcDateString(anchorEndTs));
  const [dateRangeTouched, setDateRangeTouched] = useState<boolean>(false);

  useEffect(() => {
    if (dateRangeTouched) return;
    const defaultStart =
      anchorCoverage.earliestTs !== undefined
        ? Math.max(
            anchorCoverage.earliestTs,
            anchorEndTs - Math.max(7 * DAY_MS, 60 * timeframeToMs(selectedTimeframe)),
          )
        : Math.max(0, anchorEndTs - Math.max(7 * DAY_MS, 60 * timeframeToMs(selectedTimeframe)));
    setStartDate(toUtcDateString(defaultStart));
    setEndDate(toUtcDateString(anchorEndTs));
  }, [anchorCoverage.earliestTs, anchorEndTs, dateRangeTouched, selectedTimeframe]);

  const applyDatePreset = (days: 7 | 30 | 90 | "all") => {
    setDateRangeTouched(true);
    setEndDate(toUtcDateString(anchorEndTs));
    if (days === "all") {
      const start =
        anchorCoverage.earliestTs ?? Math.max(0, anchorEndTs - 365 * DAY_MS);
      setStartDate(toUtcDateString(start));
    } else {
      setStartDate(toUtcDateString(Math.max(0, anchorEndTs - days * DAY_MS)));
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (!submitBacktestJob) {
      setErrorMsg(t.strategyLabUi.errApiUnavailable);
      return;
    }
    try {
      const rUnitDec = assertDecimalStr(rUnitPct.trim() || "1");
      const slDec = assertDecimalStr(slPct.trim() || "2");
      const tpDec = assertDecimalStr(tpRr.trim() || "2");
      const slipDec = assertDecimalStr(slipBps.trim() || "5");
      const parsedStart = parseUtcDateStartTs(startDate);
      const parsedEnd = parseUtcDateEndTs(endDate);
      if (parsedStart === null || parsedEnd === null) {
        setErrorMsg(t.strategyLabUi.errInvalidDate);
        return;
      }
      if (parsedEnd < parsedStart) {
        setErrorMsg(t.strategyLabUi.errDateOrder);
        return;
      }
      const startTs = parsedStart;
      const endTs = parsedEnd;
      const req: BacktestRequest = {
        instrumentId: selectedInstrumentId,
        timeframe: selectedTimeframe,
        startTs,
        endTs,
        warmupBars: 10,
        slippageModel: {
          mode: "fixed_bps",
          fixedBps: slipDec,
        },
        strategy: {
          ...(pluginId ? { pluginId } : {}),
          entryType,
          rUnitPct: rUnitDec,
          fixedStopLossPct: slDec,
          takeProfitRR: tpDec,
        },
        ...(enableValidation
          ? {
              validation: {
                enableTrainValidationOos: true,
                walkForwardWindows: 3,
                sensitivityPerturbPct: [assertDecimalStr("5"), assertDecimalStr("10")],
              },
            }
          : {}),
      };
      setSubmitting(true);
      const job = await submitBacktestJob(req);
      setActiveJob(job);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const btReport: BacktestReport | null = activeJob?.sets[0]?.report ?? null;

  const handleJumpToTradeOnChart = (report: BacktestReport, entryTs: number) => {
    enterBacktestTradeReplay?.(report);
    void navigateToTimestamp?.(entryTs, {
      instrumentId: report.instrumentId,
      timeframe: report.timeframe,
    });
    setActiveWorkspaceMode?.("trade");
  };

  return (
    <section className="strategy-lab-workspace" data-testid="workspace-strategy-lab">
      <div className="lab-mode-bar" role="tablist" data-testid="lab-mode-bar">
        <button
          type="button"
          role="tab"
          aria-selected={labMode === "deterministic"}
          data-testid="lab-mode-deterministic"
          className={`audit-subtab-btn ${labMode === "deterministic" ? "is-active" : ""}`}
          onClick={() => setLabMode("deterministic")}
        >
          <span>{bu.lab.deterministicModeBtn}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={labMode === "agent"}
          data-testid="lab-mode-agent"
          className={`audit-subtab-btn ${labMode === "agent" ? "is-active" : ""}`}
          onClick={() => setLabMode("agent")}
        >
          <Bot size={13} aria-hidden="true" />
          <span>{bu.lab.agentReplayModeBtn}</span>
        </button>
      </div>

      {labMode === "agent" ? (
        <AgentReplayLabView />
      ) : (
        <>
          <div className="lab-runtime-banner" data-testid="lab-runtime-banner">
        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{bu.lab.title}</span>
          <strong className="mono-small">
            {btReport ? `${btReport.instrumentId} · ${btReport.timeframe}` : selectedInstrumentId}
          </strong>
        </div>
        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{t.strategyLabUi.equityPnlLabel}</span>
          <strong
            className={`mono-small ${btReport && Number(btReport.metrics.netPnl) >= 0 ? "is-up" : "is-down"}`}
            title={btReport ? `${btReport.finalEquity} (${btReport.metrics.netPnl})` : undefined}
          >
            {btReport
              ? `${formatReadableDecimal(btReport.finalEquity, 2)} (${formatSignedReadableDecimal(btReport.metrics.netPnl, 2)})`
              : "—"}
          </strong>
        </div>
        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{t.strategyLabUi.winRateMaxDdLabel}</span>
          <strong className="mono-small">
            {btReport
              ? `${formatReadableDecimal(btReport.metrics.winRatePct, 1)}% (${t.strategyLabUi.winLossShort(btReport.metrics.wins, btReport.metrics.losses)}) · ${t.strategyLabUi.ddShortLabel} ${formatReadableDecimal(btReport.metrics.maxDrawdownPct, 2)}%`
              : "—"}
          </strong>
        </div>
        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{t.strategyLabUi.expRPfLabel}</span>
          <strong className="mono-small">
            {btReport
              ? `${formatReadableDecimal(btReport.metrics.meanR, 2)}R · ${t.strategyLabUi.pfShortLabel} ${formatReadableDecimal(btReport.metrics.profitFactor, 2)}`
              : "—"}
          </strong>
        </div>
        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{bu.lab.lookAheadLabel} / {bu.lab.warmupDriftLabel}</span>
          <strong className={`mono-small ${btReport?.validation?.lookAheadAuditPassed === false ? "is-down" : "is-up"}`}>
            {btReport?.validation
              ? `${btReport.validation.lookAheadAuditPassed ? t.passLabel : t.failLabel} · ${formatReadableDecimal(btReport.validation.warmupDriftDeltaPct ?? "0", 1)}%`
              : "—"}
          </strong>
        </div>
        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{bu.lab.flatnessLabel} / {ep.residualZeroLabel}</span>
          <strong className="mono-small is-up">
            {btReport
              ? `${formatReadableDecimal(btReport.validation?.neighborhoodFlatness?.flatnessScore, 3)} · ${t.strategyLabUi.residualShortLabel}=${btReport.waterfall.identityResidual}`
              : "—"}
          </strong>
        </div>
      </div>

      <div className="lab-shell">
        <aside className="lab-config-sidebar">
          <form className="research-form" onSubmit={(e) => void handleSubmit(e)}>
            <label className="research-field">
              <span className="research-field-label">{rp.instrumentLabel}</span>
              <select
                className="compact-input"
                data-testid="lab-instrument-select"
                value={selectedInstrumentId}
                onChange={(e) => setSelectedInstrumentId(e.target.value)}
              >
                {instruments.length === 0 ? (
                  <option value={selectedInstrumentId}>{selectedInstrumentId}</option>
                ) : (
                  instruments.map((inst) => (
                    <option key={inst.instrumentId} value={inst.instrumentId}>
                      {inst.instrumentId}
                    </option>
                  ))
                )}
              </select>
            </label>

            <div className="research-grid-2">
              <label className="research-field">
                <span className="research-field-label">{rp.timeframeLabel}</span>
                <select
                  className="compact-input"
                  data-testid="lab-timeframe-select"
                  value={selectedTimeframe}
                  onChange={(e) => setSelectedTimeframe(e.target.value as Timeframe)}
                >
                  {TIMEFRAMES.map((tf) => (
                    <option key={tf} value={tf}>
                      {tf}
                    </option>
                  ))}
                </select>
              </label>

              <label className="research-field">
                <span className="research-field-label">{ep.entryTypeLabel}</span>
                <select
                  className="compact-input"
                  data-testid="lab-entry-type-select"
                  value={entryType}
                  onChange={(e) => setEntryType(e.target.value as EntryOrderType)}
                >
                  <option value="MARKET">{bu.agentReplay.entryTypes.MARKET}</option>
                  <option value="LIMIT">{bu.agentReplay.entryTypes.LIMIT}</option>
                  <option value="POST_ONLY">{bu.agentReplay.entryTypes.POST_ONLY}</option>
                  <option value="STOP_MARKET">{bu.agentReplay.entryTypes.STOP_MARKET}</option>
                </select>
              </label>
            </div>

            <div className="badge-row">
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={() => applyDatePreset(7)}
              >
                {rp.preset7d}
              </button>
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={() => applyDatePreset(30)}
              >
                {rp.preset30d}
              </button>
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={() => applyDatePreset(90)}
              >
                {rp.preset90d}
              </button>
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={() => applyDatePreset("all")}
              >
                {bu.lab.rangePresetAll}
              </button>
            </div>

            <div className="research-grid-2">
              <label className="research-field">
                <span className="research-field-label">{bu.lab.startDateLabel}</span>
                <input
                  type="date"
                  className="compact-input"
                  data-testid="lab-start-date-input"
                  value={startDate}
                  onChange={(e) => {
                    setDateRangeTouched(true);
                    setStartDate(e.target.value);
                  }}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{bu.lab.endDateLabel}</span>
                <input
                  type="date"
                  className="compact-input"
                  data-testid="lab-end-date-input"
                  value={endDate}
                  onChange={(e) => {
                    setDateRangeTouched(true);
                    setEndDate(e.target.value);
                  }}
                />
              </label>
            </div>

            {signalPlugins.length > 0 && (
              <label className="research-field">
                <span className="research-field-label">{rp.pluginsLabel}</span>
                <select
                  className="compact-input"
                  data-testid="lab-plugin-select"
                  value={pluginId}
                  onChange={(e) => setPluginId(e.target.value)}
                >
                  <option value="">{t.strategyLabUi.defaultPluginOption}</option>
                  {signalPlugins.map((p) => (
                    <option key={p.manifest.id} value={p.manifest.id}>
                      {localizePluginDisplayName(locale, p.manifest.id, p.manifest.displayName)}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <div className="research-grid-2">
              <label className="research-field">
                <span className="research-field-label">{ep.rUnitPctLabel}</span>
                <input
                  type="text"
                  className="compact-input"
                  data-testid="lab-runit-input"
                  value={rUnitPct}
                  onChange={(e) => setRUnitPct(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ep.stopLossPctLabel}</span>
                <input
                  type="text"
                  className="compact-input"
                  data-testid="lab-sl-pct-input"
                  value={slPct}
                  onChange={(e) => setSlPct(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ep.takeProfitRRLabel}</span>
                <input
                  type="text"
                  className="compact-input"
                  data-testid="lab-tp-rr-input"
                  value={tpRr}
                  onChange={(e) => setTpRr(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ep.slippageBpsLabel}</span>
                <input
                  type="text"
                  className="compact-input"
                  data-testid="lab-slip-bps-input"
                  value={slipBps}
                  onChange={(e) => setSlipBps(e.target.value)}
                />
              </label>
            </div>

            <label className="mono-small lab-checkbox-row">
              <input
                type="checkbox"
                checked={enableValidation}
                onChange={(e) => setEnableValidation(e.target.checked)}
              />
              <span>{ep.enableValidationLabel}</span>
            </label>

            {errorMsg && (
              <div className="form-error" role="alert">
                {errorMsg}
              </div>
            )}

            <div className="action-row">
              <button
                type="submit"
                className="btn-primary btn-xs"
                data-testid="lab-submit-btn"
                disabled={submitting}
              >
                <Play size={12} aria-hidden="true" />{" "}
                {submitting ? ep.backtestRunningBtn : bu.lab.runBacktestBtn}
              </button>
              {activeJob &&
                (activeJob.status === "queued" || activeJob.status === "running") &&
                cancelBacktestJob && (
                  <button
                    type="button"
                    className="btn-danger-outline btn-xs"
                    data-testid="lab-cancel-btn"
                    onClick={() => void cancelBacktestJob(activeJob.jobId).then(setActiveJob)}
                  >
                    <Square size={11} aria-hidden="true" /> {bu.lab.cancelBtn}
                  </button>
                )}
            </div>
          </form>
        </aside>

        <main className="lab-analytics-main">
          <div className="badge-row" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={analyticsTab === "overview"}
              data-testid="lab-tab-overview"
              className={analyticsTab === "overview" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
              onClick={() => setAnalyticsTab("overview")}
            >
              {bu.lab.overviewTab}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={analyticsTab === "trades"}
              data-testid="lab-tab-trades"
              className={analyticsTab === "trades" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
              onClick={() => setAnalyticsTab("trades")}
            >
              {bu.lab.tradesTab} ({btReport?.trades.length ?? 0})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={analyticsTab === "validation"}
              data-testid="lab-tab-validation"
              className={analyticsTab === "validation" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
              onClick={() => setAnalyticsTab("validation")}
            >
              {bu.lab.validationTab}
            </button>

            {btReport && enterBacktestTradeReplay && exitBacktestTradeReplay && (
              <button
                type="button"
                data-testid="lab-chart-replay-btn"
                className={
                  activeBacktestReplay?.runId === btReport.runId
                    ? "btn-danger-outline btn-xs"
                    : "btn-secondary btn-xs"
                }
                style={{ marginLeft: "auto" }}
                onClick={() => {
                  if (activeBacktestReplay?.runId === btReport.runId) {
                    exitBacktestTradeReplay();
                  } else {
                    enterBacktestTradeReplay(btReport);
                    setActiveWorkspaceMode?.("trade");
                  }
                }}
              >
                {activeBacktestReplay?.runId === btReport.runId
                  ? ep.backtestStopReplayBtn
                  : ep.backtestReplayBtn}
              </button>
            )}
          </div>

          {!btReport ? (
            <div className="empty-state" data-testid="lab-empty-report">
              <span>{bu.lab.noReportHint}</span>
            </div>
          ) : (
            <>
              {analyticsTab === "overview" && (
                <div className="lab-overview-content">
                  <div className="lab-charts-grid">
                    <SixDimWaterfallSvg
                      waterfall={btReport.waterfall}
                      title={ep.waterfallTitle}
                      residualLabel={ep.residualZeroLabel}
                      stepLabels={t.waterfallStepLabels}
                      width={440}
                      height={180}
                      testIdPrefix="lab"
                    />
                    <BacktestEquityCurveSvg
                      points={btReport.equityCurve}
                      title={ep.equityCurveTitle}
                      width={440}
                      height={180}
                      testIdPrefix="lab"
                    />
                  </div>
                  <div className="item-card mono-small" style={{ marginTop: 10 }}>
                    <div>{bu.lab.waterfallFormulaLabel}</div>
                    <div style={{ marginTop: 4 }}>
                      {t.strategyLabUi.waterfallBreakdown.gross}:{" "}
                      <strong>{formatSignedReadableDecimal(btReport.waterfall.grossTheoreticalPnl, 2)}</strong> ·{" "}
                      {t.strategyLabUi.waterfallBreakdown.latency}:{" "}
                      <strong>-{formatReadableDecimal(btReport.waterfall.latencyDriftCost, 2)}</strong> ·{" "}
                      {t.strategyLabUi.waterfallBreakdown.slippage}:{" "}
                      <strong>-{formatReadableDecimal(btReport.waterfall.slippageCost, 2)}</strong> ·{" "}
                      {t.strategyLabUi.waterfallBreakdown.fees}:{" "}
                      <strong>-{formatReadableDecimal(btReport.waterfall.tradingFees, 2)}</strong> ·{" "}
                      {t.strategyLabUi.waterfallBreakdown.funding}:{" "}
                      <strong>{formatSignedReadableDecimal(btReport.waterfall.netFunding, 2)}</strong> ·{" "}
                      {t.strategyLabUi.waterfallBreakdown.liq}:{" "}
                      <strong>-{formatReadableDecimal(btReport.waterfall.liquidationPenalty, 2)}</strong> ⇒{" "}
                      {t.strategyLabUi.waterfallBreakdown.net}:{" "}
                      <strong>{formatSignedReadableDecimal(btReport.waterfall.netPnl, 2)}</strong>{" "}
                      ({t.strategyLabUi.waterfallBreakdown.residual}: {btReport.waterfall.identityResidual})
                    </div>
                  </div>
                </div>
              )}

              {analyticsTab === "trades" && (
                <div className="item-card" style={{ overflowX: "auto" }}>
                  <table className="terminal-table mono-small" data-testid="lab-trades-table">
                    <thead>
                      <tr>
                        <th>{t.strategyLabUi.tradesCols.round}</th>
                        <th>{t.strategyLabUi.tradesCols.side}</th>
                        <th>{t.strategyLabUi.tradesCols.qty}</th>
                        <th>{t.strategyLabUi.tradesCols.entryExit}</th>
                        <th>{t.strategyLabUi.tradesCols.reason}</th>
                        <th>{t.strategyLabUi.tradesCols.mfeMae}</th>
                        <th>{t.strategyLabUi.tradesCols.feesSlip}</th>
                        <th>{t.strategyLabUi.tradesCols.netPnlR}</th>
                        <th>{t.strategyLabUi.tradesCols.chart}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {btReport.trades.map((tr, idx) => (
                        <tr key={tr.roundId} data-testid={`lab-trade-row-${idx}`}>
                          <td>{tr.roundId}</td>
                          <td className={tr.side === "long" ? "is-up" : "is-down"}>
                            {t.tradeDirections[tr.side]}
                          </td>
                          <td>{formatReadableDecimal(tr.qty, 4)}</td>
                          <td>
                            {formatDisplayPrice(tr.entryPrice)} → {formatDisplayPrice(tr.exitPrice)}
                          </td>
                          <td>
                            <span className="kind-badge">
                              {localizeReplayExitReason(t, tr.exitReason)}
                            </span>
                          </td>
                          <td>
                            +{formatReadableDecimal(tr.mfePct, 2)}% / -{formatReadableDecimal(tr.maePct, 2)}%
                          </td>
                          <td>
                            {formatReadableDecimal(tr.fees, 2)} / {formatReadableDecimal(tr.slippageCost, 2)}
                          </td>
                          <td
                            className={Number(tr.netPnl) >= 0 ? "is-up" : "is-down"}
                            title={`${tr.netPnl} (${tr.rMultiple}R)`}
                          >
                            {formatSignedReadableDecimal(tr.netPnl, 2)} (
                            {formatReadableDecimal(tr.rMultiple, 2)}R)
                          </td>
                          <td>
                            <button
                              type="button"
                              className="btn-primary btn-xs"
                              data-testid={`lab-replay-trade-${idx}`}
                              onClick={() => handleJumpToTradeOnChart(btReport, tr.entryTs)}
                            >
                              {bu.lab.replayOnChartBtn}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {analyticsTab === "validation" && (
                <div className="lab-validation-stack">
                  <div className="item-card" style={{ overflowX: "auto" }}>
                    <div className="section-header">
                      <h3>{bu.lab.splitsTitle}</h3>
                    </div>
                    {!btReport.validation?.splits?.length ? (
                      <div className="terminal-empty mono-small">—</div>
                    ) : (
                      <table className="terminal-table mono-small">
                        <thead>
                          <tr>
                            <th>{t.strategyLabUi.splitsCols.split}</th>
                            <th>{t.strategyLabUi.splitsCols.window}</th>
                            <th>{t.strategyLabUi.splitsCols.returnPct}</th>
                            <th>{t.strategyLabUi.splitsCols.sharpe}</th>
                            <th>{t.strategyLabUi.splitsCols.rounds}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {btReport.validation.splits.map((sp) => (
                            <tr key={sp.name}>
                              <td>
                                <strong>
                                  {t.strategyLabUi.splitNames[sp.name.toLowerCase()] ??
                                    sp.name.toUpperCase()}
                                </strong>
                              </td>
                              <td>
                                {formatLocalDateTimeMinute(sp.startTs)} →{" "}
                                {formatLocalDateTimeMinute(sp.endTs)}
                              </td>
                              <td className={Number(sp.netReturnPct) >= 0 ? "is-up" : "is-down"}>
                                {formatReadableDecimal(sp.netReturnPct, 2)}%
                              </td>
                              <td>{formatReadableDecimal(sp.sharpeRatio, 2)}</td>
                              <td>{sp.totalRounds}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>

                  {btReport.validation?.neighborhoodFlatness && (
                    <div className="item-card" style={{ overflowX: "auto" }}>
                      <div className="section-header">
                        <h3>{bu.lab.sensitivityTitle}</h3>
                        <span className="kind-badge">
                          {t.strategyLabUi.flatnessBadge(
                            formatReadableDecimal(
                              btReport.validation.neighborhoodFlatness.flatnessScore,
                              3,
                            ),
                          )}
                        </span>
                      </div>
                      <table className="terminal-table mono-small">
                        <thead>
                          <tr>
                            <th>{t.strategyLabUi.sensitivityCols.neighbor}</th>
                            <th>{t.strategyLabUi.sensitivityCols.perturbPct}</th>
                            <th>{t.strategyLabUi.sensitivityCols.netReturnPct}</th>
                            <th>{t.strategyLabUi.sensitivityCols.sharpe}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {btReport.validation.neighborhoodFlatness.neighbors.map((nb) => (
                            <tr key={nb.label}>
                              <td>{nb.label}</td>
                              <td>{formatReadableDecimal(nb.perturbPct, 1)}%</td>
                              <td>{formatReadableDecimal(nb.netReturnPct, 2)}%</td>
                              <td>{formatReadableDecimal(nb.sharpeRatio, 2)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </main>
      </div>
        </>
      )}
    </section>
  );
}
