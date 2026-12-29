import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Bot, Play, Shield, Square } from "lucide-react";
import {
  AGENT_REPLAY_ACTION_TYPES,
  DEFAULT_BACKTEST_AVAILABILITY_MODE,
  TIMEFRAMES,
  assertDecimalStr,
  type AgentReplayActionType,
  type AgentReplayDriverMode,
  type AgentReplayMonteCarloSummary,
  type AgentReplayRequest,
  type AgentReplaySessionRecord,
  type AgentReplaySessionSummary,
  type AgentReplayTriggerMode,
  type BacktestAvailabilityMode,
  type BacktestReport,
  type EntryOrderType,
  type Timeframe,
  type TradeDirection,
} from "@talaria/types";
import { useWorkbench } from "../context/WorkbenchContext.js";
import {
  formatDisplayPrice,
  formatLocalDateTimeMinute,
  formatLocalMinuteLabel,
  formatLocalTimeSeconds,
  formatLocalTimestamp,
  formatReadableDecimal,
  formatSignedReadableDecimal,
  timeframeToMs,
} from "../lib/format.js";
import {
  localizeAgentReplayOutcomeDetail,
  localizeAgentReplayRationale,
  localizePluginDisplayName,
  localizeReplayExitReason,
  localizeReplayTriggerReason,
} from "../lib/i18n.js";
import { triggerBrowserDownload } from "../lib/download.js";
import { BacktestEquityCurveSvg, SixDimWaterfallSvg } from "./ResearchPanel.js";

const DAY_MS = 86_400_000;
type AgentAnalyticsTab = "overview" | "distribution" | "traces" | "trades";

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

function toUtcDateTimeMinute(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "—";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toISOString().slice(0, 16).replace("T", " ");
}

function formatReplayWindowUtc(startTs: number, endTs: number): string {
  if (!Number.isFinite(startTs) || startTs <= 0 || !Number.isFinite(endTs) || endTs <= 0) {
    return "—";
  }
  const startDay = toUtcDateString(startTs);
  const endDay = toUtcDateString(endTs);
  if (startDay === endDay) {
    return `${toUtcDateTimeMinute(startTs)} ~ ${toUtcDateTimeMinute(endTs)}`;
  }
  return `${startDay} ~ ${endDay}`;
}

function formatSessionTestTimeRange(createdTs: number, completedTs?: number): string {
  const created = formatLocalTimestamp(createdTs);
  if (created === "—") return "—";
  if (completedTs !== undefined && Number.isFinite(completedTs) && completedTs > 0) {
    const completed = formatLocalTimestamp(completedTs);
    if (completed !== "—") {
      return completed.slice(0, 10) === created.slice(0, 10)
        ? `${created} → ${formatLocalTimeSeconds(completedTs)}`
        : `${created} → ${completed}`;
    }
  }
  return created;
}

function formatSessionOptionLabel(
  s: AgentReplaySessionSummary,
  driverLabel: string,
  statusLabel: string,
): string {
  const parts: string[] = [];
  const shortCreated = formatLocalMinuteLabel(s.createdTs);
  if (shortCreated !== "—") parts.push(shortCreated);
  parts.push(s.timeframe);
  if (s.medianReturnPct !== undefined) {
    parts.push(`${formatSignedReadableDecimal(s.medianReturnPct, 2)}%`);
  }
  parts.push(driverLabel, statusLabel, s.sessionId);
  return parts.join(" · ");
}

function DistributionSpreadSvg(props: {
  readonly summary: AgentReplayMonteCarloSummary;
  readonly title: string;
  readonly labels: {
    readonly baseline: string;
    readonly min: string;
    readonly med: string;
    readonly max: string;
  };
}) {
  const { summary, title, labels } = props;
  const vals = [
    Number(summary.worstReturnPct),
    Number(summary.p10ReturnPct),
    Number(summary.medianReturnPct),
    Number(summary.p90ReturnPct),
    Number(summary.bestReturnPct),
  ];
  const baseRet = summary.baselineComparison
    ? Number(summary.baselineComparison.baselineReport.metrics.netReturnPct)
    : null;
  const allVals = baseRet !== null ? [...vals, baseRet, 0] : [...vals, 0];
  const minV = Math.min(...allVals);
  const maxV = Math.max(...allVals);
  const span = Math.max(1e-6, maxV - minV);
  const padL = 28;
  const padR = 28;
  const width = 620;
  const height = 104;
  const plotW = width - padL - padR;
  const xFor = (v: number) => padL + ((v - minV) / span) * plotW;

  const p10X = xFor(Number(summary.p10ReturnPct));
  const p90X = xFor(Number(summary.p90ReturnPct));
  const worstX = xFor(Number(summary.worstReturnPct));
  const bestX = xFor(Number(summary.bestReturnPct));
  const medX = xFor(Number(summary.medianReturnPct));
  const zeroX = xFor(0);
  const baseX = baseRet !== null ? xFor(baseRet) : null;

  return (
    <div className="item-card">
      <div className="section-header">
        <h3>{title}</h3>
        <span className="muted-count mono-small">
          N={summary.completedRuns}/{summary.plannedRuns}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="backtest-svg"
        data-testid="agent-distribution-svg"
      >
        <line x1={zeroX} y1={14} x2={zeroX} y2={70} stroke="rgba(148,163,184,0.35)" strokeDasharray="3 3" />
        <line x1={worstX} y1={42} x2={bestX} y2={42} stroke="rgba(148,163,184,0.6)" strokeWidth={2} />
        <rect
          x={Math.min(p10X, p90X)}
          y={28}
          width={Math.max(4, Math.abs(p90X - p10X))}
          height={28}
          rx={4}
          fill="rgba(56, 189, 248, 0.25)"
          stroke="#38bdf8"
          strokeWidth={1.5}
        />
        <line x1={medX} y1={22} x2={medX} y2={62} stroke="#22c55e" strokeWidth={2.5} />
        <circle cx={worstX} cy={42} r={3.5} fill="#ef4444" />
        <circle cx={bestX} cy={42} r={3.5} fill="#22c55e" />
        {baseX !== null && (
          <g>
            <polygon points={`${baseX},16 ${baseX - 5},8 ${baseX + 5},8`} fill="#f59e0b" />
            <line x1={baseX} y1={16} x2={baseX} y2={66} stroke="#f59e0b" strokeDasharray="2 2" />
            <text x={baseX} y={78} textAnchor="middle" fill="#f59e0b" fontSize={10}>
              {labels.baseline} {formatReadableDecimal(summary.baselineComparison!.baselineReport.metrics.netReturnPct, 2)}%
            </text>
          </g>
        )}
        <text x={worstX} y={94} textAnchor="middle" fill="#94a3b8" fontSize={10}>
          {labels.min} {formatReadableDecimal(summary.worstReturnPct, 2)}%
        </text>
        <text x={medX} y={94} textAnchor="middle" fill="#22c55e" fontSize={10}>
          {labels.med} {formatReadableDecimal(summary.medianReturnPct, 2)}%
        </text>
        <text x={bestX} y={94} textAnchor="middle" fill="#94a3b8" fontSize={10}>
          {labels.max} {formatReadableDecimal(summary.bestReturnPct, 2)}%
        </text>
      </svg>
    </div>
  );
}

/**
 * Agent Historical Replay Lab view supporting external_mcp step-by-step wakeup driving,
 * built_in_stochastic multi-run Monte Carlo sampling, and OpenAI-compatible llm_endpoint runs.
 */
export function AgentReplayLabView() {
  const {
    locale,
    messages: t,
    instrumentId,
    timeframe,
    instruments,
    plugins,
    bars,
    localDatasets,
    createAgentReplaySession,
    listAgentReplaySessions,
    getAgentReplaySession,
    submitAgentReplayDecision,
    cancelAgentReplaySession,
    activeBacktestReplay = null,
    enterBacktestTradeReplay,
    exitBacktestTradeReplay,
    navigateToTimestamp,
    setActiveWorkspaceMode,
  } = useWorkbench();

  const ep = t.executionPanel;
  const rp = t.researchPanel;
  const bu = t.benchmarkUi;
  const ar = bu.agentReplay;

  const [driverMode, setDriverMode] = useState<AgentReplayDriverMode>("built_in_stochastic");
  const [selectedInstrumentId, setSelectedInstrumentId] = useState<string>(instrumentId);
  const [selectedTimeframe, setSelectedTimeframe] = useState<Timeframe>(timeframe);
  const [pluginId, setPluginId] = useState<string>("");
  const [triggerMode, setTriggerMode] = useState<AgentReplayTriggerMode>("hybrid");
  const [strideBars, setStrideBars] = useState<string>("4");
  const [runsCount, setRunsCount] = useState<string>("3");
  const [temperature, setTemperature] = useState<string>("0.7");
  const [thinkingLatencyMs, setThinkingLatencyMs] = useState<string>("5000");
  const [entryType, setEntryType] = useState<EntryOrderType>("MARKET");
  const [rUnitPct, setRUnitPct] = useState<string>("1");
  const [slPct, setSlPct] = useState<string>("2");
  const [tpRr, setTpRr] = useState<string>("2");
  const [slipBps, setSlipBps] = useState<string>("5");
  const [availabilityMode, setAvailabilityMode] = useState<BacktestAvailabilityMode>(
    DEFAULT_BACKTEST_AVAILABILITY_MODE,
  );
  const [anonymize, setAnonymize] = useState<boolean>(false);
  const [compareBaseline, setCompareBaseline] = useState<boolean>(true);
  const [llmBaseUrl, setLlmBaseUrl] = useState<string>("https://api.openai.com/v1");
  const [llmModel, setLlmModel] = useState<string>("gpt-4o-mini");
  const [llmApiKey, setLlmApiKey] = useState<string>("");
  const [llmPrompt, setLlmPrompt] = useState<string>("");

  const [sessions, setSessions] = useState<readonly AgentReplaySessionSummary[]>([]);
  const [activeSession, setActiveSession] = useState<AgentReplaySessionRecord | null>(null);
  const [selectedRunIndex, setSelectedRunIndex] = useState<number>(0);
  const [analyticsTab, setAnalyticsTab] = useState<AgentAnalyticsTab>("overview");
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [stepping, setStepping] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Manual step inputs for external_mcp awaiting_decision console
  const [stepAction, setStepAction] = useState<AgentReplayActionType>("HOLD");
  const [stepDirection, setStepDirection] = useState<TradeDirection>("long");
  const [stepStopPrice, setStepStopPrice] = useState<string>("");
  const [stepReduceRatio, setStepReduceRatio] = useState<string>("50");
  const [stepLatency, setStepLatency] = useState<string>("5000");
  const [stepRationale, setStepRationale] = useState<string>(ar.defaultStepRationale);
  const [stepRationaleTouched, setStepRationaleTouched] = useState<boolean>(false);

  useEffect(() => {
    if (!stepRationaleTouched) {
      setStepRationale(ar.defaultStepRationale);
    }
  }, [ar.defaultStepRationale, stepRationaleTouched]);

  const signalPlugins = useMemo(
    () => plugins.filter((p) => p.manifest.kind === "signal"),
    [plugins],
  );

  useEffect(() => {
    if (!listAgentReplaySessions || !getAgentReplaySession) return;
    let alive = true;
    void listAgentReplaySessions(50)
      .then(async (list) => {
        if (!alive) return;
        setSessions(list);
        if (list.length > 0) {
          const full = await getAgentReplaySession(list[0]!.sessionId).catch(() => null);
          if (alive && full) {
            setActiveSession((cur) => cur ?? full);
          }
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [getAgentReplaySession, listAgentReplaySessions]);

  useEffect(() => {
    if (!activeSession || !getAgentReplaySession) return;
    if (activeSession.status !== "queued" && activeSession.status !== "running") return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void getAgentReplaySession(activeSession.sessionId)
        .then((next) => {
          if (!cancelled) {
            setActiveSession(next);
            if (listAgentReplaySessions) {
              void listAgentReplaySessions(50).then((l) => {
                if (!cancelled) setSessions(l);
              });
            }
          }
        })
        .catch(() => {});
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeSession, getAgentReplaySession, listAgentReplaySessions]);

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
      setStartDate(
        toUtcDateString(anchorCoverage.earliestTs ?? Math.max(0, anchorEndTs - 365 * DAY_MS)),
      );
    } else {
      setStartDate(toUtcDateString(Math.max(0, anchorEndTs - days * DAY_MS)));
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (!createAgentReplaySession) {
      setErrorMsg(ar.errApiUnavailable);
      return;
    }
    try {
      const parsedStart = parseUtcDateStartTs(startDate);
      const parsedEnd = parseUtcDateEndTs(endDate);
      if (parsedStart === null || parsedEnd === null) {
        setErrorMsg(ar.errInvalidDate);
        return;
      }
      if (parsedEnd < parsedStart) {
        setErrorMsg(ar.errDateOrder);
        return;
      }
      const startTs = parsedStart;
      const endTs = parsedEnd;
      const parsedStride = Math.max(1, Math.min(200, Number.parseInt(strideBars || "4", 10) || 4));
      const parsedRuns =
        driverMode === "external_mcp"
          ? 1
          : Math.max(1, Math.min(10, Number.parseInt(runsCount || "3", 10) || 3));
      const parsedLatency = Math.max(0, Number.parseInt(thinkingLatencyMs || "5000", 10) || 5000);

      const req: AgentReplayRequest = {
        instrumentId: selectedInstrumentId,
        timeframe: selectedTimeframe,
        startTs,
        endTs,
        warmupBars: 10,
        availabilityMode,
        driverMode,
        triggerMode,
        decisionStrideBars: parsedStride,
        thinkingLatencyMs: parsedLatency,
        runs: parsedRuns,
        temperature: assertDecimalStr(temperature.trim() || "0.7"),
        anonymize: { enabled: anonymize },
        compareWithDeterministicBaseline: compareBaseline,
        slippageModel: {
          mode: "fixed_bps",
          fixedBps: assertDecimalStr(slipBps.trim() || "5"),
        },
        strategy: {
          ...(pluginId ? { pluginId } : {}),
          entryType,
          rUnitPct: assertDecimalStr(rUnitPct.trim() || "1"),
          fixedStopLossPct: assertDecimalStr(slPct.trim() || "2"),
          takeProfitRR: assertDecimalStr(tpRr.trim() || "2"),
        },
        ...(driverMode === "llm_endpoint"
          ? {
              llmEndpoint: {
                baseUrl: llmBaseUrl.trim(),
                model: llmModel.trim(),
                ...(llmApiKey.trim() ? { apiKey: llmApiKey.trim() } : {}),
                temperature: assertDecimalStr(temperature.trim() || "0.7"),
                ...(llmPrompt.trim() ? { systemPrompt: llmPrompt.trim() } : {}),
              },
            }
          : {}),
      };
      setSubmitting(true);
      const created = await createAgentReplaySession(req);
      setActiveSession(created);
      setSelectedRunIndex(0);
      if (listAgentReplaySessions) {
        void listAgentReplaySessions(50).then(setSessions).catch(() => {});
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleStepSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeSession || !submitAgentReplayDecision || stepping) return;
    setErrorMsg(null);
    setStepping(true);
    try {
      const latMs = Math.max(0, Number.parseInt(stepLatency || "5000", 10) || 5000);
      const next = await submitAgentReplayDecision(activeSession.sessionId, {
        action: stepAction,
        ...(stepAction === "OPEN_PLAN" ? { direction: stepDirection } : {}),
        ...(stepStopPrice.trim() && (stepAction === "OPEN_PLAN" || stepAction === "TIGHTEN_STOP")
          ? { stopLossPrice: assertDecimalStr(stepStopPrice.trim()) }
          : {}),
        ...(stepAction === "REDUCE_POSITION"
          ? { reduceRatioPct: assertDecimalStr(stepReduceRatio.trim() || "50") }
          : {}),
        rationale: stepRationale.trim() || ar.manualStepFallback(ar.actionTypes[stepAction]),
        thinkingLatencyMs: latMs,
      });
      setActiveSession(next);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setStepping(false);
    }
  };

  const handleJumpTs = async (ts: number, inst: string, tf: Timeframe, report?: BacktestReport) => {
    if (report) {
      await enterBacktestTradeReplay?.(report);
    } else if (activeBacktestReplay) {
      exitBacktestTradeReplay?.();
    }
    await navigateToTimestamp?.(ts, { instrumentId: inst, timeframe: tf });
    setActiveWorkspaceMode?.("trade");
  };

  const selectedRun =
    activeSession?.runs[selectedRunIndex] ?? activeSession?.runs[0] ?? null;
  const activeTraces =
    selectedRun?.traces ?? activeSession?.activeRunTraces ?? [];
  const mc = activeSession?.monteCarlo;
  const ab = mc?.baselineComparison;
  const driverHint =
    driverMode === "built_in_stochastic"
      ? ar.driverHintStochastic
      : driverMode === "external_mcp"
        ? ar.driverHintExternalMcp
        : ar.driverHintLlmEndpoint;

  return (
    <div className="agent-replay-view" data-testid="agent-replay-view">
      <div className="lab-runtime-banner" data-testid="agent-lab-banner">
        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{ar.driverKpiLabel}</span>
          <strong className="mono-small">
            {activeSession
              ? `${ar.driverModeShort[activeSession.driverMode]} · ${ar.sessionStatuses[activeSession.status]} (${activeSession.progress.percent}%)`
              : ar.driverModeShort[driverMode]}
          </strong>
        </div>

        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{ar.medianP10P90Label}</span>
          <strong
            className={`mono-small ${mc && Number(mc.medianReturnPct) >= 0 ? "is-up" : "is-down"}`}
            data-testid="agent-kpi-median"
          >
            {mc
              ? `${formatSignedReadableDecimal(mc.medianReturnPct, 2)}% (${formatReadableDecimal(mc.p10ReturnPct, 2)} ~ ${formatReadableDecimal(mc.p90ReturnPct, 2)}%)`
              : "—"}
          </strong>
        </div>

        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{ar.abAlphaLabel}</span>
          <strong
            className={`mono-small ${ab && Number(ab.medianAlphaReturnPct) >= 0 ? "is-up" : "is-down"}`}
          >
            {ab
              ? `${formatSignedReadableDecimal(ab.medianAlphaReturnPct, 2)}% (${ab.winVsBaselineCount}/${mc?.completedRuns ?? 0})`
              : "—"}
          </strong>
        </div>

        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{ar.medianWorstDdLabel}</span>
          <strong className="mono-small">
            {mc
              ? `${formatReadableDecimal(mc.medianMaxDrawdownPct, 2)}% / ${formatReadableDecimal(mc.worstMaxDrawdownPct, 2)}%`
              : "—"}
          </strong>
        </div>

        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{ar.agreementLatencyLabel}</span>
          <strong className="mono-small">
            {mc
              ? `${formatReadableDecimal(mc.decisionAgreementRatePct, 1)}% · ${selectedRun ? selectedRun.meanThinkingLatencyMs : 0}ms`
              : "—"}
          </strong>
        </div>

        <div className="lab-kpi-card">
          <span className="lab-kpi-label">{ar.sandboxResidualLabel}</span>
          <strong className="mono-small is-up">
            {activeSession
              ? `${activeSession.anonymized ? ar.sandboxOn : ar.sandboxOff} · ${ar.residualShort}${selectedRun?.report.waterfall.identityResidual ?? "0"}`
              : anonymize
                ? ar.sandboxOn
                : ar.sandboxOff}
          </strong>
        </div>
      </div>

      <div className="lab-shell">
        <aside className="lab-config-sidebar">
          <form className="research-form" onSubmit={(e) => void handleSubmit(e)}>
            {sessions.length > 0 && (
              <label className="research-field">
                <span className="research-field-label">{ar.sessionsHistoryLabel}</span>
                <select
                  className="compact-input"
                  data-testid="agent-session-select"
                  title={
                    activeSession
                      ? `${activeSession.sessionId} · ${activeSession.instrumentId} (${activeSession.timeframe}) · ${formatSessionTestTimeRange(activeSession.createdTs, activeSession.completedTs)}`
                      : undefined
                  }
                  value={activeSession?.sessionId ?? ""}
                  onChange={(e) => {
                    const id = e.target.value;
                    if (!id || !getAgentReplaySession) return;
                    void getAgentReplaySession(id).then((rec) => {
                      setActiveSession(rec);
                      setSelectedRunIndex(0);
                    });
                  }}
                >
                  {sessions.map((s) => (
                    <option key={s.sessionId} value={s.sessionId}>
                      {formatSessionOptionLabel(
                        s,
                        ar.driverModeShort[s.driverMode],
                        ar.sessionStatuses[s.status],
                      )}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="research-field">
              <span className="research-field-label">{ar.driverLabel}</span>
              <select
                className="compact-input"
                data-testid="agent-driver-select"
                value={driverMode}
                onChange={(e) => setDriverMode(e.target.value as AgentReplayDriverMode)}
              >
                <option value="built_in_stochastic">{ar.driverStochastic}</option>
                <option value="external_mcp">{ar.driverExternalMcp}</option>
                <option value="llm_endpoint">{ar.driverLlmEndpoint}</option>
              </select>
            </label>
            <div className="agent-driver-hint mono-small" data-testid="agent-driver-hint">
              <Bot size={12} aria-hidden="true" /> <span>{driverHint}</span>
            </div>

            <label className="research-field">
              <span className="research-field-label">{rp.instrumentLabel}</span>
              <select
                className="compact-input"
                data-testid="agent-instrument-select"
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
                <span className="research-field-label">{ar.triggerModeLabel}</span>
                <select
                  className="compact-input"
                  value={triggerMode}
                  onChange={(e) => setTriggerMode(e.target.value as AgentReplayTriggerMode)}
                >
                  <option value="hybrid">{ar.triggerHybrid}</option>
                  <option value="key_level_and_signal">{ar.triggerKeyLevelAndSignal}</option>
                  <option value="signal_and_position">{ar.triggerSignalAndPosition}</option>
                  <option value="bar_close">{ar.triggerBarClose}</option>
                  <option value="signal_plugin">{ar.triggerSignalPlugin}</option>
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
                  data-testid="agent-start-date-input"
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
                  data-testid="agent-end-date-input"
                  value={endDate}
                  onChange={(e) => {
                    setDateRangeTouched(true);
                    setEndDate(e.target.value);
                  }}
                />
              </label>
            </div>

            <label className="research-field">
              <span className="research-field-label">{ep.entryTypeLabel}</span>
              <select
                className="compact-input"
                data-testid="agent-entry-type-select"
                value={entryType}
                onChange={(e) => setEntryType(e.target.value as EntryOrderType)}
              >
                <option value="MARKET">{ar.entryTypes.MARKET}</option>
                <option value="LIMIT">{ar.entryTypes.LIMIT}</option>
                <option value="POST_ONLY">{ar.entryTypes.POST_ONLY}</option>
                <option value="STOP_MARKET">{ar.entryTypes.STOP_MARKET}</option>
              </select>
            </label>

            <label className="research-field">
              <span className="research-field-label">{ep.availabilityModeLabel}</span>
              <select
                className="compact-input"
                data-testid="agent-availability-mode-select"
                value={availabilityMode}
                onChange={(e) =>
                  setAvailabilityMode(e.target.value as BacktestAvailabilityMode)
                }
              >
                <option value="event_clock">{ep.availabilityModes.event_clock}</option>
                <option value="strict_pit">{ep.availabilityModes.strict_pit}</option>
              </select>
            </label>

            {signalPlugins.length > 0 && (
              <label className="research-field">
                <span className="research-field-label">{rp.pluginsLabel}</span>
                <select
                  className="compact-input"
                  value={pluginId}
                  onChange={(e) => setPluginId(e.target.value)}
                >
                  <option value="">{ar.defaultPluginOption}</option>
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
                <span className="research-field-label">{ar.strideBarsLabel}</span>
                <input
                  type="text"
                  className="compact-input"
                  value={strideBars}
                  onChange={(e) => setStrideBars(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ar.runsLabel}</span>
                <input
                  type="text"
                  className="compact-input"
                  data-testid="agent-runs-input"
                  disabled={driverMode === "external_mcp"}
                  value={driverMode === "external_mcp" ? "1" : runsCount}
                  onChange={(e) => setRunsCount(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ar.temperatureLabel}</span>
                <input
                  type="text"
                  className="compact-input"
                  value={temperature}
                  onChange={(e) => setTemperature(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ar.thinkingLatencyLabel}</span>
                <input
                  type="text"
                  className="compact-input"
                  value={thinkingLatencyMs}
                  onChange={(e) => setThinkingLatencyMs(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ep.rUnitPctLabel}</span>
                <input
                  type="text"
                  className="compact-input"
                  value={rUnitPct}
                  onChange={(e) => setRUnitPct(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ep.stopLossPctLabel}</span>
                <input
                  type="text"
                  className="compact-input"
                  value={slPct}
                  onChange={(e) => setSlPct(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ep.takeProfitRRLabel}</span>
                <input
                  type="text"
                  className="compact-input"
                  value={tpRr}
                  onChange={(e) => setTpRr(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ep.slippageBpsLabel}</span>
                <input
                  type="text"
                  className="compact-input"
                  value={slipBps}
                  onChange={(e) => setSlipBps(e.target.value)}
                />
              </label>
            </div>

            {driverMode === "llm_endpoint" && (
              <div className="agent-llm-box" data-testid="agent-llm-config-box">
                <label className="research-field">
                  <span className="research-field-label">{ar.llmBaseUrlLabel}</span>
                  <input
                    type="text"
                    className="compact-input"
                    data-testid="agent-llm-url-input"
                    value={llmBaseUrl}
                    onChange={(e) => setLlmBaseUrl(e.target.value)}
                  />
                </label>
                <label className="research-field">
                  <span className="research-field-label">{ar.llmModelLabel}</span>
                  <input
                    type="text"
                    className="compact-input"
                    data-testid="agent-llm-model-input"
                    value={llmModel}
                    onChange={(e) => setLlmModel(e.target.value)}
                  />
                </label>
                <label className="research-field">
                  <span className="research-field-label">{ar.llmApiKeyLabel}</span>
                  <input
                    type="password"
                    className="compact-input"
                    data-testid="agent-llm-key-input"
                    value={llmApiKey}
                    placeholder="sk-..."
                    onChange={(e) => setLlmApiKey(e.target.value)}
                  />
                  <span className="muted-count mono-small">{ar.llmApiKeyNote}</span>
                </label>
                <label className="research-field">
                  <span className="research-field-label">{ar.llmPromptLabel}</span>
                  <input
                    type="text"
                    className="compact-input"
                    value={llmPrompt}
                    onChange={(e) => setLlmPrompt(e.target.value)}
                  />
                </label>
              </div>
            )}

            <label className="mono-small lab-checkbox-row">
              <input
                type="checkbox"
                data-testid="agent-anonymize-checkbox"
                checked={anonymize}
                onChange={(e) => setAnonymize(e.target.checked)}
              />
              <span>{ar.anonymizeLabel}</span>
            </label>
            <label className="mono-small lab-checkbox-row">
              <input
                type="checkbox"
                data-testid="agent-baseline-checkbox"
                checked={compareBaseline}
                onChange={(e) => setCompareBaseline(e.target.checked)}
              />
              <span>{ar.baselineLabel}</span>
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
                data-testid="agent-replay-submit-btn"
                disabled={submitting}
              >
                <Play size={12} aria-hidden="true" />{" "}
                {submitting ? ar.startingBtn : ar.startReplayBtn}
              </button>
              {activeSession &&
                (activeSession.status === "queued" ||
                  activeSession.status === "running" ||
                  activeSession.status === "awaiting_decision") &&
                cancelAgentReplaySession && (
                  <button
                    type="button"
                    className="btn-danger-outline btn-xs"
                    data-testid="agent-replay-cancel-btn"
                    onClick={() =>
                      void cancelAgentReplaySession(activeSession.sessionId).then(setActiveSession)
                    }
                  >
                    <Square size={11} aria-hidden="true" /> {ar.cancelReplayBtn}
                  </button>
                )}
            </div>
          </form>
        </aside>

        <main className="lab-analytics-main">
          {activeSession?.status === "awaiting_decision" && activeSession.pendingWakeup && (
            <div className="item-card agent-wakeup-console" data-testid="agent-wakeup-console">
              <div className="section-header">
                <h3>
                  {ar.wakeupConsoleTitle} (#{activeSession.pendingWakeup.wakeupIndex})
                </h3>
                <div className="badge-row">
                  <span className="kind-badge is-up">
                    {activeSession.pendingWakeup.displaySymbol} · {activeSession.pendingWakeup.timeframe}
                  </span>
                  {activeSession.pendingWakeup.anonymized && (
                    <span className="kind-badge">
                      <Shield size={11} aria-hidden="true" /> {ar.sandboxOn}
                    </span>
                  )}
                </div>
              </div>

              <div className="mono-small agent-wakeup-meta">
                <span>
                  {ar.wakeupMeta.session}: {activeSession.sessionId}
                </span>
                <span>
                  {ar.wakeupMeta.cutoff}: {formatLocalTimestamp(activeSession.pendingWakeup.displayCutoffTs)}
                </span>
                <span>
                  {ar.wakeupMeta.price}: {formatDisplayPrice(activeSession.pendingWakeup.currentPrice)}
                </span>
                <span>
                  {ar.wakeupMeta.atr14}: {formatReadableDecimal(activeSession.pendingWakeup.atr14, 4)}
                </span>
                <span>
                  {ar.wakeupMeta.equity}: {formatReadableDecimal(activeSession.pendingWakeup.equity, 2)}
                </span>
              </div>
              {(activeSession.pendingWakeup.marketRegime ||
                activeSession.pendingWakeup.higherTfRegime) && (
                <div
                  className="badge-row mono-small"
                  data-testid="agent-wakeup-regime"
                  style={{ marginTop: 4 }}
                >
                  {activeSession.pendingWakeup.marketRegime && (
                    <span className="kind-badge">
                      {activeSession.pendingWakeup.marketRegime.timeframe} {ar.wakeupMeta.regime}{" "}
                      {activeSession.pendingWakeup.marketRegime.regimeCode > 0
                        ? `+${activeSession.pendingWakeup.marketRegime.regimeCode}`
                        : activeSession.pendingWakeup.marketRegime.regimeCode}{" "}
                      ({ar.regimeLabels[activeSession.pendingWakeup.marketRegime.regimeLabel]}) · BFTR{" "}
                      {formatReadableDecimal(activeSession.pendingWakeup.marketRegime.bftr, 2)} ·{" "}
                      {ar.wakeupMeta.clean}{" "}
                      {formatReadableDecimal(
                        activeSession.pendingWakeup.marketRegime.cleanScore,
                        2,
                      )}
                    </span>
                  )}
                  {activeSession.pendingWakeup.higherTfRegime && (
                    <span className="kind-badge">
                      {ar.wakeupMeta.htf} {activeSession.pendingWakeup.higherTfRegime.timeframe}{" "}
                      {activeSession.pendingWakeup.higherTfRegime.regimeCode > 0
                        ? `+${activeSession.pendingWakeup.higherTfRegime.regimeCode}`
                        : activeSession.pendingWakeup.higherTfRegime.regimeCode}{" "}
                      ({ar.regimeLabels[activeSession.pendingWakeup.higherTfRegime.regimeLabel]}) · BFTR{" "}
                      {formatReadableDecimal(activeSession.pendingWakeup.higherTfRegime.bftr, 2)}
                    </span>
                  )}
                </div>
              )}
              {activeSession.pendingWakeup.keyLevels &&
                activeSession.pendingWakeup.keyLevels.length > 0 && (
                  <div
                    className="badge-row mono-small"
                    data-testid="agent-wakeup-key-levels"
                    style={{ marginTop: 4 }}
                  >
                    {activeSession.pendingWakeup.keyLevels.slice(0, 6).map((lv, idx) => (
                      <span
                        key={`${lv.timeframe}-${lv.source}-${idx}`}
                        className={`kind-badge ${
                          lv.role === "support"
                            ? "is-up"
                            : lv.role === "resistance"
                              ? "is-down"
                              : ""
                        }`}
                      >
                        {lv.timeframe} {ar.keyLevelRoles[lv.role]} {formatDisplayPrice(lv.price)} (
                        {Number(lv.distancePct) >= 0 ? `+${lv.distancePct}` : lv.distancePct}%)
                      </span>
                    ))}
                  </div>
                )}
              <div className="mono-small muted-count" style={{ marginTop: 4 }}>
                {ar.mcpHintLabel} · {activeSession.pendingWakeup.promptSummary}
              </div>
              {activeSession.pendingWakeup.anonymized && (
                <div
                  className="mono-small agent-sandbox-mcp-hint"
                  data-testid="agent-sandbox-mcp-hint"
                >
                  {ar.sandboxMcpHint}: <code>/mcp?replaySessionId={activeSession.sessionId}</code>
                </div>
              )}

              {activeSession.pendingWakeup.recentBars.length > 0 && (
                <div style={{ overflowX: "auto", marginTop: 6 }}>
                  <table className="terminal-table mono-small">
                    <thead>
                      <tr>
                        <th>{ar.recentBarsCols.displayTs}</th>
                        <th>{ar.recentBarsCols.open}</th>
                        <th>{ar.recentBarsCols.high}</th>
                        <th>{ar.recentBarsCols.low}</th>
                        <th>{ar.recentBarsCols.close}</th>
                        <th>{ar.recentBarsCols.vol}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeSession.pendingWakeup.recentBars.slice(-5).map((b) => (
                        <tr key={b.displayTs}>
                          <td>{formatLocalDateTimeMinute(b.displayTs)}</td>
                          <td>{formatDisplayPrice(b.open)}</td>
                          <td>{formatDisplayPrice(b.high)}</td>
                          <td>{formatDisplayPrice(b.low)}</td>
                          <td>{formatDisplayPrice(b.close)}</td>
                          <td>{formatReadableDecimal(b.volume, 2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <form
                className="agent-step-form"
                onSubmit={(e) => void handleStepSubmit(e)}
                data-testid="agent-step-form"
              >
                <label className="research-field">
                  <span className="research-field-label">{ar.stepActionLabel}</span>
                  <select
                    className="compact-input"
                    data-testid="agent-step-action-select"
                    value={stepAction}
                    onChange={(e) => setStepAction(e.target.value as AgentReplayActionType)}
                  >
                    {AGENT_REPLAY_ACTION_TYPES.map((act) => (
                      <option key={act} value={act}>
                        {ar.actionTypes[act]}
                      </option>
                    ))}
                  </select>
                </label>

                {stepAction === "OPEN_PLAN" && (
                  <label className="research-field">
                    <span className="research-field-label">{ar.stepDirectionLabel}</span>
                    <select
                      className="compact-input"
                      data-testid="agent-step-direction-select"
                      value={stepDirection}
                      onChange={(e) => setStepDirection(e.target.value as TradeDirection)}
                    >
                      <option value="long">{ar.directions.long}</option>
                      <option value="short">{ar.directions.short}</option>
                    </select>
                  </label>
                )}

                {(stepAction === "OPEN_PLAN" || stepAction === "TIGHTEN_STOP") && (
                  <label className="research-field">
                    <span className="research-field-label">{bu.ticket.stopLossLabel}</span>
                    <input
                      type="text"
                      className="compact-input"
                      placeholder={ar.autoPlaceholder}
                      value={stepStopPrice}
                      onChange={(e) => setStepStopPrice(e.target.value)}
                    />
                  </label>
                )}

                {stepAction === "REDUCE_POSITION" && (
                  <label className="research-field">
                    <span className="research-field-label">{ar.reducePctLabel}</span>
                    <input
                      type="text"
                      className="compact-input"
                      value={stepReduceRatio}
                      onChange={(e) => setStepReduceRatio(e.target.value)}
                    />
                  </label>
                )}

                <label className="research-field">
                  <span className="research-field-label">{ar.stepLatencyLabel}</span>
                  <input
                    type="text"
                    className="compact-input"
                    value={stepLatency}
                    onChange={(e) => setStepLatency(e.target.value)}
                  />
                </label>

                <label className="research-field agent-step-rationale">
                  <span className="research-field-label">{ar.stepRationaleLabel}</span>
                  <input
                    type="text"
                    className="compact-input"
                    data-testid="agent-step-rationale-input"
                    value={stepRationale}
                    onChange={(e) => {
                    setStepRationaleTouched(true);
                    setStepRationale(e.target.value);
                  }}
                  />
                </label>

                <button
                  type="submit"
                  className="btn-primary btn-xs"
                  data-testid="agent-step-submit-btn"
                  disabled={stepping}
                >
                  {ar.stepSubmitBtn}
                </button>
              </form>
            </div>
          )}

          {activeSession && (
            <div className="agent-session-meta-bar mono-small" data-testid="agent-session-meta">
              <span className="agent-session-meta-item">
                <span>{ar.sessionMeta.session}:</span>
                <strong className="agent-session-meta-value">{activeSession.sessionId}</strong>
              </span>
              <span className="agent-session-meta-item">
                <span>{ar.sessionMeta.instrument}:</span>
                <strong className="agent-session-meta-value">
                  {activeSession.instrumentId} · {activeSession.timeframe}
                </strong>
              </span>
              <span
                className="agent-session-meta-item"
                title={formatSessionTestTimeRange(activeSession.createdTs, activeSession.completedTs)}
              >
                <span>{ar.sessionMeta.testedAt}:</span>
                <strong className="agent-session-meta-value">
                  {formatSessionTestTimeRange(activeSession.createdTs, activeSession.completedTs)}
                </strong>
              </span>
              <span
                className="agent-session-meta-item"
                title={`${toUtcDateTimeMinute(activeSession.startTs)} ~ ${toUtcDateTimeMinute(activeSession.endTs)} UTC`}
              >
                <span>{ar.sessionMeta.replayWindow}:</span>
                <strong className="agent-session-meta-value">
                  {formatReplayWindowUtc(activeSession.startTs, activeSession.endTs)}
                </strong>
              </span>
              {(() => {
                const effMode =
                  activeSession.availabilityMode ??
                  selectedRun?.report.availabilityMode ??
                  mc?.availabilityMode;
                const effAssumption =
                  activeSession.availabilityAssumption ??
                  selectedRun?.report.availabilityAssumption ??
                  mc?.availabilityAssumption;
                if (!effMode && !effAssumption) return null;
                return (
                  <span
                    className="agent-session-meta-item"
                    data-testid="agent-availability-info"
                  >
                    <span>{ep.availabilityModeLabel}:</span>
                    <strong className="agent-session-meta-value">
                      {effMode ? ep.availabilityModes[effMode] : "—"}
                    </strong>
                    {effAssumption ? (
                      <span>
                        {" · "}
                        {ep.availabilityAssumptionLabel}: {effAssumption}
                      </span>
                    ) : null}
                  </span>
                );
              })()}
            </div>
          )}

          <div className="badge-row" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={analyticsTab === "overview"}
              data-testid="agent-tab-overview"
              className={analyticsTab === "overview" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
              onClick={() => setAnalyticsTab("overview")}
            >
              {ar.overviewTab}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={analyticsTab === "distribution"}
              data-testid="agent-tab-distribution"
              className={analyticsTab === "distribution" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
              onClick={() => setAnalyticsTab("distribution")}
            >
              {ar.distributionTab} ({activeSession?.runs.length ?? 0})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={analyticsTab === "traces"}
              data-testid="agent-tab-traces"
              className={analyticsTab === "traces" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
              onClick={() => setAnalyticsTab("traces")}
            >
              {ar.tracesTab} ({activeTraces.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={analyticsTab === "trades"}
              data-testid="agent-tab-trades"
              className={analyticsTab === "trades" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
              onClick={() => setAnalyticsTab("trades")}
            >
              {ar.tradesTab} ({selectedRun?.report.trades.length ?? 0})
            </button>

            {selectedRun && enterBacktestTradeReplay && exitBacktestTradeReplay && (
              <button
                type="button"
                data-testid="agent-chart-replay-btn"
                className={
                  activeBacktestReplay?.runId === selectedRun.report.runId
                    ? "btn-danger-outline btn-xs"
                    : "btn-secondary btn-xs"
                }
                style={{ marginLeft: "auto" }}
                onClick={() => {
                  if (activeBacktestReplay?.runId === selectedRun.report.runId) {
                    exitBacktestTradeReplay();
                  } else {
                    void Promise.resolve(enterBacktestTradeReplay(selectedRun.report)).then(() => {
                      setActiveWorkspaceMode?.("trade");
                    });
                  }
                }}
              >
                {activeBacktestReplay?.runId === selectedRun.report.runId
                  ? ep.backtestStopReplayBtn
                  : ep.backtestReplayBtn}
              </button>
            )}
          </div>

          {!activeSession ? (
            <div className="empty-state" data-testid="agent-empty-state">
              <span>{ar.emptyHint}</span>
            </div>
          ) : (
            <>
              {analyticsTab === "overview" && (
                <div className="lab-overview-content">
                  {activeSession.runs.length > 1 && (
                    <div className="agent-run-selector-row mono-small">
                      <span>{ar.selectRunLabel}:</span>
                      <select
                        className="compact-input"
                        value={selectedRunIndex}
                        onChange={(e) => setSelectedRunIndex(Number(e.target.value))}
                      >
                        {activeSession.runs.map((r) => (
                          <option key={r.runIndex} value={r.runIndex}>
                            {ar.runOptionLabel(
                              r.runIndex + 1,
                              r.seed,
                              formatReadableDecimal(r.report.metrics.netReturnPct, 2),
                            )}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {selectedRun ? (
                    <div className="lab-charts-grid">
                      <SixDimWaterfallSvg
                        waterfall={selectedRun.report.waterfall}
                        title={ep.waterfallTitle}
                        residualLabel={ep.residualZeroLabel}
                        stepLabels={t.waterfallStepLabels}
                        width={440}
                        height={180}
                        testIdPrefix="agent"
                      />
                      <BacktestEquityCurveSvg
                        points={selectedRun.report.equityCurve}
                        title={ep.equityCurveTitle}
                        width={440}
                        height={180}
                        testIdPrefix="agent"
                      />
                    </div>
                  ) : (
                    <div className="empty-state mono-small">
                      {activeSession.status === "awaiting_decision"
                        ? `${ar.wakeupConsoleTitle} — ${ar.waitingStepsLabel(activeTraces.length)}`
                        : `${ar.sessionStatuses[activeSession.status]} (${activeSession.progress.percent}%)`}
                    </div>
                  )}

                  {ab && mc && (
                    <div className="item-card" style={{ marginTop: 10, overflowX: "auto" }}>
                      <div className="section-header">
                        <h3>{ar.abComparisonTitle}</h3>
                        <span className="kind-badge">
                          {ar.winVsBaselineBadge(ab.winVsBaselineCount, mc.completedRuns)}
                        </span>
                      </div>
                      <table className="terminal-table mono-small" data-testid="agent-ab-table">
                        <thead>
                          <tr>
                            <th>{ar.abCols.cohort}</th>
                            <th>{ar.abCols.netReturnPct}</th>
                            <th>{ar.abCols.netPnl}</th>
                            <th>{ar.abCols.maxDdPct}</th>
                            <th>{ar.abCols.sharpe}</th>
                            <th>{ar.abCols.trades}</th>
                            <th>{ar.abCols.latencyCost}</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            <td>
                              <strong>{ar.abRowAgent}</strong>
                            </td>
                            <td className={Number(mc.medianReturnPct) >= 0 ? "is-up" : "is-down"}>
                              {formatSignedReadableDecimal(mc.medianReturnPct, 2)}%
                            </td>
                            <td>
                              {selectedRun ? formatSignedReadableDecimal(selectedRun.report.metrics.netPnl, 2) : "—"}
                            </td>
                            <td>{formatReadableDecimal(mc.medianMaxDrawdownPct, 2)}%</td>
                            <td>{formatReadableDecimal(mc.medianSharpe, 2)}</td>
                            <td>{formatReadableDecimal(mc.meanTradesPerRun, 1)}</td>
                            <td>
                              {selectedRun
                                ? formatReadableDecimal(selectedRun.report.waterfall.latencyDriftCost, 2)
                                : "—"}
                            </td>
                          </tr>
                          <tr>
                            <td>
                              <strong>{ar.abRowBaseline}</strong>
                            </td>
                            <td
                              className={
                                Number(ab.baselineReport.metrics.netReturnPct) >= 0 ? "is-up" : "is-down"
                              }
                            >
                              {formatSignedReadableDecimal(ab.baselineReport.metrics.netReturnPct, 2)}%
                            </td>
                            <td>{formatSignedReadableDecimal(ab.baselineReport.metrics.netPnl, 2)}</td>
                            <td>{formatReadableDecimal(ab.baselineReport.metrics.maxDrawdownPct, 2)}%</td>
                            <td>{formatReadableDecimal(ab.baselineReport.metrics.sharpeRatio, 2)}</td>
                            <td>{ab.baselineReport.metrics.totalRounds}</td>
                            <td>{formatReadableDecimal(ab.baselineReport.waterfall.latencyDriftCost, 2)}</td>
                          </tr>
                          <tr>
                            <td>
                              <strong>{ar.abRowAlpha}</strong>
                            </td>
                            <td className={Number(ab.medianAlphaReturnPct) >= 0 ? "is-up" : "is-down"}>
                              {formatSignedReadableDecimal(ab.medianAlphaReturnPct, 2)}%
                            </td>
                            <td className={Number(ab.medianAlphaNetPnl) >= 0 ? "is-up" : "is-down"}>
                              {formatSignedReadableDecimal(ab.medianAlphaNetPnl, 2)}
                            </td>
                            <td>—</td>
                            <td>—</td>
                            <td>—</td>
                            <td>{formatSignedReadableDecimal(ab.latencyCostDelta, 2)}</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {analyticsTab === "distribution" && (
                <div className="lab-validation-stack">
                  {mc && (
                    <DistributionSpreadSvg
                      summary={mc}
                      title={ar.distributionTitle}
                      labels={{
                        baseline: ar.distBaseline,
                        min: ar.distMin,
                        med: ar.distMed,
                        max: ar.distMax,
                      }}
                    />
                  )}
                  <div className="item-card" style={{ overflowX: "auto" }}>
                    <div className="section-header">
                      <h3>{ar.runsTableTitle}</h3>
                    </div>
                    <table className="terminal-table mono-small" data-testid="agent-runs-table">
                      <thead>
                        <tr>
                          <th>{ar.runsCols.run}</th>
                          <th>{ar.runsCols.seed}</th>
                          <th>{ar.runsCols.returnPct}</th>
                          <th>{ar.runsCols.netPnl}</th>
                          <th>{ar.runsCols.maxDdPct}</th>
                          <th>{ar.runsCols.sharpe}</th>
                          <th>{ar.runsCols.trades}</th>
                          <th>{ar.runsCols.wakeups}</th>
                          <th>{ar.runsCols.meanLatency}</th>
                          <th>{ar.runsCols.residual}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeSession.runs.map((r) => (
                          <tr
                            key={r.runIndex}
                            className={r.runIndex === selectedRunIndex ? "is-selected" : ""}
                            onClick={() => {
                              setSelectedRunIndex(r.runIndex);
                              setAnalyticsTab("overview");
                            }}
                            style={{ cursor: "pointer" }}
                          >
                            <td>#{r.runIndex + 1}</td>
                            <td>{r.seed}</td>
                            <td className={Number(r.report.metrics.netReturnPct) >= 0 ? "is-up" : "is-down"}>
                              {formatSignedReadableDecimal(r.report.metrics.netReturnPct, 2)}%
                            </td>
                            <td>{formatSignedReadableDecimal(r.report.metrics.netPnl, 2)}</td>
                            <td>{formatReadableDecimal(r.report.metrics.maxDrawdownPct, 2)}%</td>
                            <td>{formatReadableDecimal(r.report.metrics.sharpeRatio, 2)}</td>
                            <td>{r.report.trades.length}</td>
                            <td>{r.wakeupCount}</td>
                            <td>{r.meanThinkingLatencyMs}ms</td>
                            <td className="is-up">{r.report.waterfall.identityResidual}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {analyticsTab === "traces" && (
                <div className="item-card" style={{ overflowX: "auto" }}>
                  <div className="section-header">
                    <div>
                      <h3>{ar.tracesTitle}</h3>
                      <span className="muted-count">{activeTraces.length}</span>
                    </div>
                    <div className="audit-filter-row">
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        data-testid="agent-export-traces-md"
                        onClick={() => {
                          const lines = [
                            ar.exportMdTitle(activeSession.sessionId),
                            `- ${ar.exportMdInstrument}: ${activeSession.instrumentId} (${activeSession.timeframe})`,
                            `- ${ar.sessionMeta.testedAt}: ${formatSessionTestTimeRange(activeSession.createdTs, activeSession.completedTs)}`,
                            `- ${ar.sessionMeta.replayWindow}: ${formatReplayWindowUtc(activeSession.startTs, activeSession.endTs)}`,
                            `- ${ar.exportMdDriver}: ${ar.driverModeShort[activeSession.driverMode]} · ${ar.exportMdStatus}: ${ar.sessionStatuses[activeSession.status]}`,
                            ...(activeSession.monteCarlo
                              ? [
                                  `- ${ar.exportMdMedianReturn}: ${activeSession.monteCarlo.medianReturnPct}% · ${ar.exportMdMedianMaxDd}: ${activeSession.monteCarlo.medianMaxDrawdownPct}%`,
                                ]
                              : []),
                            "",
                            ...activeTraces.map(
                              (tr) =>
                                `### #${tr.wakeupIndex} ${ar.actionTypes[tr.decision.action]}${tr.decision.direction ? ` (${ar.directions[tr.decision.direction]})` : ""}${tr.decision.isFallback ? ` [${ar.fallbackBadge}]` : ""}\n- ${ar.exportMdTrigger}: ${localizeReplayTriggerReason(t, tr.triggerReason)}\n- ${ar.exportMdOutcome}: ${ar.outcomes[tr.executionOutcome]}\n- ${ar.exportMdRationale}: ${tr.decision.rationale}\n`,
                            ),
                          ];
                          triggerBrowserDownload(
                            `talaria-replay-${activeSession.sessionId}.md`,
                            lines.join("\n"),
                            "text/markdown; charset=utf-8",
                          );
                        }}
                      >
                        {ar.exportMarkdownBtn}
                      </button>
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        data-testid="agent-export-traces-json"
                        onClick={() => {
                          triggerBrowserDownload(
                            `talaria-replay-${activeSession.sessionId}.json`,
                            JSON.stringify(
                              {
                                sessionId: activeSession.sessionId,
                                instrumentId: activeSession.instrumentId,
                                timeframe: activeSession.timeframe,
                                driverMode: activeSession.driverMode,
                                status: activeSession.status,
                                createdTs: activeSession.createdTs,
                                completedTs: activeSession.completedTs,
                                startTs: activeSession.startTs,
                                endTs: activeSession.endTs,
                                monteCarlo: activeSession.monteCarlo,
                                traces: activeTraces,
                              },
                              null,
                              2,
                            ),
                            "application/json; charset=utf-8",
                          );
                        }}
                      >
                        {ar.exportJsonBtn}
                      </button>
                    </div>
                  </div>
                  <table className="terminal-table mono-small" data-testid="agent-traces-table">
                    <thead>
                      <tr>
                        <th>{ar.tracesCols.index}</th>
                        <th>{ar.tracesCols.trigger}</th>
                        <th>{ar.tracesCols.price}</th>
                        <th>{ar.tracesCols.action}</th>
                        <th>{ar.tracesCols.conf}</th>
                        <th>{ar.tracesCols.latency}</th>
                        <th>{ar.tracesCols.outcome}</th>
                        <th>{ar.tracesCols.rationale}</th>
                        <th>{ar.tracesCols.chart}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeTraces.map((tr, idx) => (
                        <tr key={tr.traceId} data-testid={`agent-trace-row-${idx}`}>
                          <td>#{tr.wakeupIndex}</td>
                          <td>{localizeReplayTriggerReason(t, tr.triggerReason)}</td>
                          <td>{formatDisplayPrice(tr.marketPrice)}</td>
                          <td>
                            <strong>{ar.actionTypes[tr.decision.action]}</strong>
                            {tr.decision.direction ? ` (${ar.directions[tr.decision.direction]})` : ""}
                            {tr.decision.isFallback && (
                              <span
                                className="kind-badge is-down"
                                data-testid={`agent-trace-fallback-${idx}`}
                                style={{ marginLeft: 4 }}
                              >
                                {ar.fallbackBadge}
                              </span>
                            )}
                          </td>
                          <td>
                            {tr.decision.confidence
                              ? formatReadableDecimal(tr.decision.confidence, 2)
                              : "—"}
                          </td>
                          <td>{tr.effectiveLatencyMs}ms</td>
                          <td>
                            <span
                              className={`kind-badge ${tr.executionOutcome === "RISK_DENIED" || tr.executionOutcome === "INVALID_STOP" ? "is-down" : tr.executionOutcome === "APPLIED" || tr.executionOutcome === "RESIZED" ? "is-up" : ""}`}
                            >
                              {ar.outcomes[tr.executionOutcome]}
                            </span>
                          </td>
                          <td title={localizeAgentReplayOutcomeDetail(tr.outcomeDetail, locale)}>
                            {localizeAgentReplayRationale(tr.decision.rationale, locale)}
                          </td>
                          <td>
                            <button
                              type="button"
                              className="btn-secondary btn-xs"
                              data-testid={`agent-jump-trace-${idx}`}
                              onClick={() =>
                                handleJumpTs(
                                  tr.tsEvent,
                                  activeSession.instrumentId,
                                  activeSession.timeframe,
                                  selectedRun?.report,
                                )
                              }
                            >
                              {ar.jumpToChartBtn}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {analyticsTab === "trades" && (
                <div className="item-card" style={{ overflowX: "auto" }}>
                  <table className="terminal-table mono-small" data-testid="agent-trades-table">
                    <thead>
                      <tr>
                        <th>{ar.tradesCols.round}</th>
                        <th>{ar.tradesCols.side}</th>
                        <th>{ar.tradesCols.qty}</th>
                        <th>{ar.tradesCols.entryExit}</th>
                        <th>{ar.tradesCols.reason}</th>
                        <th>{ar.tradesCols.feesSlipLat}</th>
                        <th>{ar.tradesCols.netPnlR}</th>
                        <th>{ar.tradesCols.chart}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(selectedRun?.report.trades ?? []).map((tr, idx) => (
                        <tr key={tr.roundId}>
                          <td>{tr.roundId}</td>
                          <td className={tr.side === "long" ? "is-up" : "is-down"}>
                            {ar.directions[tr.side]}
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
                            {formatReadableDecimal(tr.fees, 2)} /{" "}
                            {formatReadableDecimal(tr.slippageCost, 2)} /{" "}
                            {formatReadableDecimal(tr.latencyDriftCost, 2)}
                          </td>
                          <td className={Number(tr.netPnl) >= 0 ? "is-up" : "is-down"}>
                            {formatSignedReadableDecimal(tr.netPnl, 2)} (
                            {formatReadableDecimal(tr.rMultiple, 2)}R)
                          </td>
                          <td>
                            <button
                              type="button"
                              className="btn-primary btn-xs"
                              data-testid={`agent-replay-trade-${idx}`}
                              onClick={() =>
                                handleJumpTs(
                                  tr.entryTs,
                                  selectedRun!.report.instrumentId,
                                  selectedRun!.report.timeframe,
                                  selectedRun!.report,
                                )
                              }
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
            </>
          )}
        </main>
      </div>
    </div>
  );
}
