import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { AlertTriangle, FlaskConical, Play, Plus, Square, Trash2 } from "lucide-react";
import {
  assertDecimalStr,
  DEFAULT_BACKTEST_AVAILABILITY_MODE,
  MAX_RESEARCH_PARAMETER_SETS,
  TIMEFRAMES,
  type BacktestAvailabilityMode,
  type BacktestEquityPoint,
  type BacktestJobRecord,
  type BacktestReport,
  type BacktestRequest,
  type EntryOrderType,
  type ResearchCoverageWarning,
  type ResearchScanJobRecord,
  type ResearchScanJobRequest,
  type ResearchScanJobSummary,
  type ScanHitRecord,
  type SixDimCostWaterfall,
  type Timeframe,
} from "@talaria/types";
import { useWorkbench } from "../context/WorkbenchContext.js";
import {
  formatDisplayPrice,
  formatLocalMinuteLabel,
  formatReadableDecimal,
  formatSignedReadableDecimal,
  timeframeToMs,
} from "../lib/format.js";
import {
  buildPluginParamDraft,
  coercePluginParamDraft,
  getSeriesCapablePlugins,
  isClassicPluginDescriptor,
  isPluginDescriptorEnabled,
  type PluginDescriptor,
  type PluginParamField,
} from "../lib/gateway-client.js";
import {
  localizeCoverageWarning,
  localizePluginDisplayName,
  localizePluginParamLabel,
  localizePluginParamOption,
  localizeReplayExitReason,
  type WorkbenchLocale,
  type WorkbenchMessages,
} from "../lib/i18n.js";
import {
  IndicatorConditionFields,
  coerceIndicatorConditionDraft,
  createDefaultConditionDraft,
  type IndicatorConditionDraft,
} from "./AlertsAuditPanel.js";

const DAY_MS = 86_400_000;
const LONG_SCAN_BAR_THRESHOLD = 2_000;

type RangePresetDays = 7 | 30 | 90;

interface ParamSetDraft {
  readonly id: string;
  readonly label: string;
  readonly values: Readonly<Record<string, Readonly<Record<string, string | boolean>>>>;
}

interface ResearchConditionRow {
  readonly id: string;
  readonly draft: IndicatorConditionDraft;
}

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

function formatRatioPct(raw: string | undefined): string {
  if (!raw) return "0.0%";
  const n = Number(raw);
  if (!Number.isFinite(n)) return `${raw}`;
  return `${(n * 100).toFixed(1)}%`;
}

function formatExcursionPct(raw: string | undefined): string {
  if (!raw) return "0.00%";
  const n = Number(raw);
  if (!Number.isFinite(n)) return `${raw}%`;
  return `${n.toFixed(2)}%`;
}

function buildDefaultValuesMap(
  plugins: readonly PluginDescriptor[],
): Record<string, Record<string, string | boolean>> {
  const defaults: Record<string, Record<string, string | boolean>> = {};
  for (const p of plugins) {
    defaults[p.manifest.id] = buildPluginParamDraft(p);
  }
  return defaults;
}

function coerceParamSetForRequest(
  draft: ParamSetDraft,
  selectedPlugins: readonly PluginDescriptor[],
  locale: WorkbenchLocale,
  t: WorkbenchMessages,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const plugin of selectedPlugins) {
    const pid = plugin.manifest.id;
    const entries = Object.entries(plugin.manifest.paramsSchema ?? {});
    if (entries.length === 0) continue;
    const draftVals = draft.values[pid] ?? {};
    out[pid] = coercePluginParamDraft(plugin, draftVals, {
      formatIntegerError: (key, spec) =>
        t.mustBeInteger(localizePluginParamLabel(locale, key, spec.label)),
    });
  }
  return out;
}

interface ExcursionBucket {
  readonly label: string;
  readonly mfeCount: number;
  readonly maeCount: number;
}

function buildExcursionBuckets(hits: readonly ScanHitRecord[]): {
  readonly buckets: readonly ExcursionBucket[];
  readonly maxCount: number;
} {
  let maxPct = 0;
  const mfeVals: number[] = [];
  const maeVals: number[] = [];
  for (const hit of hits) {
    if (!hit.touched || hit.evaluatedForwardBars <= 0) continue;
    const mfe = Math.max(0, Number(hit.mfePct) || 0);
    const mae = Math.max(0, Number(hit.maePct) || 0);
    mfeVals.push(mfe);
    maeVals.push(mae);
    if (mfe > maxPct) maxPct = mfe;
    if (mae > maxPct) maxPct = mae;
  }

  const edges: readonly number[] =
    maxPct <= 0.5
      ? [0, 0.1, 0.2, 0.3, 0.4]
      : maxPct <= 2
        ? [0, 0.25, 0.5, 1.0, 1.5]
        : [0, 0.5, 1.0, 2.0, 5.0];

  const labels = [
    `${edges[0]}–${edges[1]}%`,
    `${edges[1]}–${edges[2]}%`,
    `${edges[2]}–${edges[3]}%`,
    `${edges[3]}–${edges[4]}%`,
    `${edges[4]}%+`,
  ];

  const mfeCounts = [0, 0, 0, 0, 0];
  const maeCounts = [0, 0, 0, 0, 0];

  const findBucketIdx = (val: number): number => {
    for (let i = 0; i < 4; i += 1) {
      if (val < edges[i + 1]!) return i;
    }
    return 4;
  };

  for (const v of mfeVals) {
    mfeCounts[findBucketIdx(v)]! += 1;
  }
  for (const v of maeVals) {
    maeCounts[findBucketIdx(v)]! += 1;
  }

  let maxCount = 1;
  const buckets: ExcursionBucket[] = labels.map((label, i) => {
    const mfeCount = mfeCounts[i]!;
    const maeCount = maeCounts[i]!;
    if (mfeCount > maxCount) maxCount = mfeCount;
    if (maeCount > maxCount) maxCount = maeCount;
    return { label, mfeCount, maeCount };
  });

  return { buckets, maxCount };
}

function ExcursionDistributionSvg({
  hits,
  title,
  mfeLegend,
  maeLegend,
}: {
  readonly hits: readonly ScanHitRecord[];
  readonly title: string;
  readonly mfeLegend: string;
  readonly maeLegend: string;
}) {
  const { buckets, maxCount } = useMemo(() => buildExcursionBuckets(hits), [hits]);
  const centerX = 160;
  const maxBarWidth = 86;
  const rowHeight = 18;
  const topPad = 12;
  const svgHeight = topPad + buckets.length * rowHeight + 4;

  return (
    <div className="research-chart-card" data-testid="research-excursion-chart">
      <div className="research-chart-header">
        <span className="research-card-title">{title}</span>
        <div className="research-chart-legend">
          <span className="legend-mae">■ {maeLegend}</span>
          <span className="legend-mfe">■ {mfeLegend}</span>
        </div>
      </div>
      <svg
        className="research-excursion-svg"
        viewBox={`0 0 320 ${svgHeight}`}
        role="img"
        aria-label={title}
      >
        <line
          x1={centerX}
          y1={14}
          x2={centerX}
          y2={svgHeight - 4}
          className="research-svg-axis"
        />
        {buckets.map((bucket, idx) => {
          const y = topPad + idx * rowHeight;
          const maeWidth = Math.round((bucket.maeCount / maxCount) * maxBarWidth);
          const mfeWidth = Math.round((bucket.mfeCount / maxCount) * maxBarWidth);
          return (
            <g key={bucket.label} transform={`translate(0, ${y})`}>
              <text x={4} y={12} className="research-svg-label">
                {bucket.label}
              </text>
              {maeWidth > 0 && (
                <rect
                  x={centerX - 2 - maeWidth}
                  y={2}
                  width={maeWidth}
                  height={12}
                  rx={2}
                  className="research-svg-mae"
                />
              )}
              {bucket.maeCount > 0 && (
                <text
                  x={centerX - 6 - maeWidth}
                  y={12}
                  textAnchor="end"
                  className="research-svg-count"
                >
                  {bucket.maeCount}
                </text>
              )}
              {mfeWidth > 0 && (
                <rect
                  x={centerX + 2}
                  y={2}
                  width={mfeWidth}
                  height={12}
                  rx={2}
                  className="research-svg-mfe"
                />
              )}
              {bucket.mfeCount > 0 && (
                <text
                  x={centerX + 6 + mfeWidth}
                  y={12}
                  textAnchor="start"
                  className="research-svg-count"
                >
                  {bucket.mfeCount}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function CoverageWarningsBanner({
  warnings,
  heading,
  showAllBtn,
  collapseBtn,
  moreCountText,
  locale,
}: {
  readonly warnings: readonly ResearchCoverageWarning[];
  readonly heading: string;
  readonly showAllBtn: (count: number) => string;
  readonly collapseBtn: string;
  readonly moreCountText: (count: number) => string;
  readonly locale: WorkbenchLocale;
}) {
  const [expanded, setExpanded] = useState(false);
  if (warnings.length === 0) return null;
  const hasError = warnings.some((w) => w.severity === "error");
  const visibleWarnings = expanded ? warnings : warnings.slice(0, 2);
  const hiddenCount = warnings.length - visibleWarnings.length;

  return (
    <div
      className={`research-warnings-banner ${hasError ? "is-error" : "is-warning"}`}
      role="alert"
      data-testid="research-warnings-banner"
    >
      <div className="research-warnings-header">
        <div className="research-warnings-title">
          <AlertTriangle size={14} aria-hidden="true" />
          <strong>{heading}</strong>
        </div>
        {warnings.length > 2 && (
          <button
            type="button"
            className="btn-secondary btn-xs research-warnings-toggle"
            data-testid="research-warnings-toggle"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? collapseBtn : showAllBtn(warnings.length)}
          </button>
        )}
      </div>
      <ul className="research-warnings-list">
        {visibleWarnings.map((w, idx) => {
          const localized = localizeCoverageWarning(w, locale);
          return (
            <li key={`${w.code}-${w.dataKind}-${idx}`} className="wrap-anywhere">
              <span className="research-warning-code" title={w.code}>
                {localized.codeLabel}
                {localized.dataKindLabel ? ` (${localized.dataKindLabel})` : ""}
              </span>
              <span>: {localized.message}</span>
            </li>
          );
        })}
        {!expanded && hiddenCount > 0 && (
          <li className="muted-count">{moreCountText(hiddenCount)}</li>
        )}
      </ul>
    </div>
  );
}

export function SixDimWaterfallSvg({
  waterfall,
  title,
  residualLabel,
  stepLabels,
  width = 320,
  height = 110,
  testIdPrefix = "backtest",
}: {
  readonly waterfall: SixDimCostWaterfall;
  readonly title: string;
  readonly residualLabel: string;
  readonly stepLabels?: readonly [string, string, string, string, string, string, string];
  readonly width?: number;
  readonly height?: number;
  readonly testIdPrefix?: string;
}) {
  const labels = stepLabels ?? ["Gross", "Latency", "Slip", "Fees", "Fund", "Liq", "Net"];
  const steps = [
    { label: labels[0], value: Number(waterfall.grossTheoreticalPnl) || 0 },
    { label: labels[1], value: -(Number(waterfall.latencyDriftCost) || 0) },
    { label: labels[2], value: -(Number(waterfall.slippageCost) || 0) },
    { label: labels[3], value: -(Number(waterfall.tradingFees) || 0) },
    { label: labels[4], value: Number(waterfall.netFunding) || 0 },
    { label: labels[5], value: -(Number(waterfall.liquidationPenalty) || 0) },
    { label: labels[6], value: Number(waterfall.netPnl) || 0 },
  ];
  const maxMag = Math.max(1, ...steps.map((s) => Math.abs(s.value)));
  const padX = 16;
  const zeroY = Math.round(height * 0.5);
  const slotW = (width - padX * 2) / steps.length;
  const barW = Math.max(18, slotW * 0.66);
  const maxBarH = Math.max(20, height * 0.34);

  return (
    <div className="research-chart-card" data-testid={`${testIdPrefix}-waterfall-svg`}>
      <div className="research-chart-title">
        <span>{title}</span>
        <span className="mono-small" data-testid={`${testIdPrefix}-waterfall-residual`}>
          ({residualLabel}: {waterfall.identityResidual})
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} aria-label={title}>
        <line x1={8} y1={zeroY} x2={width - 8} y2={zeroY} stroke="#475569" strokeWidth={1} />
        {steps.map((step, idx) => {
          const magH = Math.max(2, (Math.abs(step.value) / maxMag) * maxBarH);
          const x = padX + idx * slotW + (slotW - barW) / 2;
          const y = step.value >= 0 ? zeroY - magH : zeroY;
          const color =
            idx === steps.length - 1
              ? step.value >= 0
                ? "#38bdf8"
                : "#f87171"
              : step.value >= 0
                ? "#34d399"
                : "#fb923c";
          const valLabelY = step.value >= 0 ? Math.max(11, y - 3) : Math.min(height - 16, y + magH + 10);
          return (
            <g key={step.label}>
              <rect x={x} y={y} width={barW} height={magH} fill={color} rx={3} />
              <text
                x={x + barW / 2}
                y={valLabelY}
                textAnchor="middle"
                fontSize={8.5}
                fill="var(--talaria-muted)"
              >
                {formatSignedReadableDecimal(String(step.value), 1)}
              </text>
              <text
                x={x + barW / 2}
                y={height - 4}
                textAnchor="middle"
                fontSize={9}
                fill="currentColor"
              >
                {step.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function BacktestEquityCurveSvg({
  points,
  title,
  width = 320,
  height = 90,
  testIdPrefix = "backtest",
}: {
  readonly points: readonly BacktestEquityPoint[];
  readonly title: string;
  readonly width?: number;
  readonly height?: number;
  readonly testIdPrefix?: string;
}) {
  if (points.length === 0) return null;
  const eqVals = points.map((p) => Number(p.equity) || 0);
  const bhVals = points.map((p) => Number(p.benchmarkEquity) || 0);
  const minV = Math.min(...eqVals, ...bhVals);
  const maxV = Math.max(...eqVals, ...bhVals);
  const span = Math.max(1e-6, maxV - minV);
  const toPath = (vals: readonly number[]) =>
    vals
      .map((v, i) => {
        const x = vals.length === 1 ? 8 : 8 + (i / (vals.length - 1)) * (width - 16);
        const y = height - 10 - ((v - minV) / span) * (height - 20);
        return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

  return (
    <div className="research-chart-card" data-testid={`${testIdPrefix}-equity-svg`}>
      <div className="research-chart-title">{title}</div>
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} aria-label={title}>
        <path d={toPath(bhVals)} fill="none" stroke="#64748b" strokeWidth={1.2} strokeDasharray="3 2" />
        <path d={toPath(eqVals)} fill="none" stroke="#38bdf8" strokeWidth={1.8} />
      </svg>
    </div>
  );
}

export interface ResearchPanelProps {
  readonly compactHeader?: boolean;
}

export function ResearchPanel({ compactHeader = false }: ResearchPanelProps = {}) {
  const {
    locale,
    messages: t,
    instrumentId,
    timeframe,
    instruments,
    plugins,
    bars,
    localDatasets,
    submitResearchJob,
    listResearchJobs,
    getResearchJob,
    cancelResearchJob,
    submitBacktestJob,
    listBacktestJobs,
    getBacktestJob,
    cancelBacktestJob,
    activeBacktestReplay = null,
    enterBacktestTradeReplay,
    exitBacktestTradeReplay,
    navigateToTimestamp,
  } = useWorkbench();

  const rp = t.researchPanel;
  const ep = t.executionPanel;
  const [modeTab, setModeTab] = useState<"scan" | "backtest">("scan");
  const [btEntryType, setBtEntryType] = useState<EntryOrderType>("MARKET");
  const [btRUnitPct, setBtRUnitPct] = useState("1");
  const [btSlPct, setBtSlPct] = useState("2");
  const [btTpRr, setBtTpRr] = useState("2");
  const [btSlipBps, setBtSlipBps] = useState("5");
  const [btAvailabilityMode, setBtAvailabilityMode] = useState<BacktestAvailabilityMode>(
    DEFAULT_BACKTEST_AVAILABILITY_MODE,
  );
  const [btEnableValidation, setBtEnableValidation] = useState(false);
  const [activeBtJob, setActiveBtJob] = useState<BacktestJobRecord | null>(null);
  const [btSubmitting, setBtSubmitting] = useState(false);
  const [btError, setBtError] = useState<string | null>(null);

  useEffect(() => {
    if (!activeBtJob || !getBacktestJob) return;
    if (activeBtJob.status !== "queued" && activeBtJob.status !== "running") return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void getBacktestJob(activeBtJob.jobId)
        .then((next) => {
          if (!cancelled) setActiveBtJob(next);
        })
        .catch(() => {});
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeBtJob, getBacktestJob]);

  useEffect(() => {
    if (!listBacktestJobs || !getBacktestJob) return;
    let alive = true;
    void listBacktestJobs(4)
      .then(async (jobs) => {
        if (!alive || jobs.length === 0) return;
        const full = await getBacktestJob(jobs[0]!.jobId).catch(() => null);
        if (alive && full) {
          setActiveBtJob((cur) => cur ?? full);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [getBacktestJob, listBacktestJobs]);

  const handleSubmitBacktest = async (e: FormEvent) => {
    e.preventDefault();
    setBtError(null);
    if (!submitBacktestJob) {
      setBtError(t.strategyLabUi.errApiUnavailable);
      return;
    }
    const startTs = parseUtcDateStartTs(startDateStr) ?? Math.max(0, anchorEndTs - 7 * DAY_MS);
    const endTs = Math.min(parseUtcDateEndTs(endDateStr) ?? anchorEndTs, anchorEndTs);
    let rUnitDec;
    let slPctDec;
    let tpRrDec;
    let slipBpsDec;
    try {
      rUnitDec = assertDecimalStr(btRUnitPct.trim() || "1");
      slPctDec = assertDecimalStr(btSlPct.trim() || "2");
      tpRrDec = assertDecimalStr(btTpRr.trim() || "2");
      slipBpsDec = assertDecimalStr(btSlipBps.trim() || "5");
    } catch (err) {
      setBtError(err instanceof Error ? err.message : String(err));
      return;
    }
    const primaryPluginId = selectedPluginIds[0];
    const req: BacktestRequest = {
      instrumentId: selectedInstrumentId,
      timeframe: selectedTimeframe,
      startTs,
      endTs,
      warmupBars: 10,
      availabilityMode: btAvailabilityMode,
      slippageModel: {
        mode: "fixed_bps",
        fixedBps: slipBpsDec,
      },
      strategy: {
        ...(primaryPluginId ? { pluginId: primaryPluginId } : {}),
        entryType: btEntryType,
        rUnitPct: rUnitDec,
        fixedStopLossPct: slPctDec,
        takeProfitRR: tpRrDec,
      },
      ...(btEnableValidation
        ? {
            validation: {
              enableTrainValidationOos: true,
              walkForwardWindows: 3,
              sensitivityPerturbPct: [assertDecimalStr("5"), assertDecimalStr("10")],
            },
          }
        : {}),
    };
    setBtSubmitting(true);
    try {
      const submitted = await submitBacktestJob(req);
      setActiveBtJob(submitted);
    } catch (err) {
      setBtError(err instanceof Error ? err.message : String(err));
    } finally {
      setBtSubmitting(false);
    }
  };

  const btReport: BacktestReport | null = activeBtJob?.sets[0]?.report ?? null;

  const [selectedInstrumentId, setSelectedInstrumentId] = useState<string>(instrumentId);
  const [selectedTimeframe, setSelectedTimeframe] = useState<Timeframe>(timeframe);
  const [instrumentEdited, setInstrumentEdited] = useState<boolean>(false);
  const [timeframeEdited, setTimeframeEdited] = useState<boolean>(false);

  useEffect(() => {
    if (!instrumentEdited) {
      setSelectedInstrumentId(instrumentId);
    }
  }, [instrumentId, instrumentEdited]);

  useEffect(() => {
    if (!timeframeEdited) {
      setSelectedTimeframe(timeframe);
    }
  }, [timeframe, timeframeEdited]);

  const anchorEndTs = useMemo(() => {
    const dataset = localDatasets.find((d) => d.instrumentId === selectedInstrumentId);
    const tfCov = dataset?.timeframes.find((item) => item.timeframe === selectedTimeframe);
    if (tfCov?.latestBarTs !== undefined) {
      return tfCov.latestBarTs;
    }
    if (selectedInstrumentId === instrumentId && bars.length > 0) {
      return bars[bars.length - 1]!.tsEvent;
    }
    return Date.now();
  }, [bars, instrumentId, localDatasets, selectedInstrumentId, selectedTimeframe]);

  const [activePreset, setActivePreset] = useState<RangePresetDays | null>(7);
  const [startDateStr, setStartDateStr] = useState<string>(() =>
    toUtcDateString(Math.max(0, anchorEndTs - 7 * DAY_MS)),
  );
  const [endDateStr, setEndDateStr] = useState<string>(() => toUtcDateString(anchorEndTs));
  const [datesEdited, setDatesEdited] = useState<boolean>(false);

  useEffect(() => {
    if (!datesEdited && activePreset !== null) {
      setEndDateStr(toUtcDateString(anchorEndTs));
      setStartDateStr(toUtcDateString(Math.max(0, anchorEndTs - activePreset * DAY_MS)));
    }
  }, [activePreset, anchorEndTs, datesEdited]);

  const [horizonBarsInput, setHorizonBarsInput] = useState<string>("10");
  const [selectedPluginIds, setSelectedPluginIds] = useState<readonly string[]>([]);
  const [pluginSearch, setPluginSearch] = useState<string>("");
  const [conditionRows, setConditionRows] = useState<readonly ResearchConditionRow[]>([]);
  const conditionCounterRef = useRef<number>(0);
  const pluginsInitializedRef = useRef<boolean>(false);

  const pluginById = useMemo(() => {
    const map = new Map<string, PluginDescriptor>();
    for (const plugin of plugins) {
      map.set(plugin.manifest.id, plugin);
    }
    return map;
  }, [plugins]);
  const seriesPlugins = useMemo(() => getSeriesCapablePlugins(plugins), [plugins]);

  useEffect(() => {
    if (plugins.length === 0) return;
    if (!pluginsInitializedRef.current) {
      pluginsInitializedRef.current = true;
      const enabled = plugins
        .filter(isPluginDescriptorEnabled)
        .map((p) => p.manifest.id);
      setSelectedPluginIds(enabled.length > 0 ? enabled : [plugins[0]!.manifest.id]);
    }
  }, [plugins]);

  const [parameterSets, setParameterSets] = useState<readonly ParamSetDraft[]>(() => [
    { id: "set-1", label: rp.defaultSetLabel(0), values: {} },
  ]);
  const setCounterRef = useRef<number>(1);
  const paramDefaultsSyncedRef = useRef<boolean>(false);

  useEffect(() => {
    if (plugins.length === 0 || paramDefaultsSyncedRef.current) return;
    paramDefaultsSyncedRef.current = true;
    const defaults = buildDefaultValuesMap(plugins);
    setParameterSets((prev) =>
      prev.map((s) => ({
        ...s,
        values: { ...defaults, ...s.values },
      })),
    );
  }, [plugins]);

  const [activeJob, setActiveJob] = useState<ResearchScanJobRecord | null>(null);
  const [recentJobs, setRecentJobs] = useState<readonly ResearchScanJobSummary[]>([]);
  const [selectedSetIndex, setSelectedSetIndex] = useState<number>(0);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [cancelling, setCancelling] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Load recent jobs on mount
  useEffect(() => {
    if (!listResearchJobs) return;
    let alive = true;
    void listResearchJobs(8)
      .then(async (summaries) => {
        if (!alive) return;
        setRecentJobs(summaries);
        if (summaries.length > 0 && getResearchJob) {
          const full = await getResearchJob(summaries[0]!.jobId).catch(() => null);
          if (alive && full) {
            setActiveJob((cur) => cur ?? full);
          }
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [getResearchJob, listResearchJobs]);

  // Poll active queued/running job
  useEffect(() => {
    if (!activeJob || !getResearchJob) return;
    if (activeJob.status !== "queued" && activeJob.status !== "running") {
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const pollOnce = async () => {
      try {
        const updated = await getResearchJob(activeJob.jobId);
        if (cancelled) return;
        setActiveJob(updated);
        if (updated.status === "queued" || updated.status === "running") {
          timer = setTimeout(() => void pollOnce(), 250);
        } else if (listResearchJobs) {
          void listResearchJobs(8)
            .then((list) => {
              if (!cancelled) setRecentJobs(list);
            })
            .catch(() => {});
        }
      } catch {
        if (!cancelled) {
          timer = setTimeout(() => void pollOnce(), 500);
        }
      }
    };

    timer = setTimeout(() => void pollOnce(), 150);
    return () => {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [activeJob?.jobId, activeJob?.status, getResearchJob, listResearchJobs]);

  const selectedPlugins = useMemo(
    () => plugins.filter((p) => selectedPluginIds.includes(p.manifest.id)),
    [plugins, selectedPluginIds],
  );

  const { filteredCustomPlugins, filteredClassicPlugins } = useMemo(() => {
    const q = pluginSearch.trim().toLowerCase();
    const custom: PluginDescriptor[] = [];
    const classic: PluginDescriptor[] = [];
    for (const plugin of plugins) {
      const id = plugin.manifest.id;
      const localized = localizePluginDisplayName(locale, id, plugin.manifest.displayName);
      if (
        q.length > 0 &&
        !id.toLowerCase().includes(q) &&
        !localized.toLowerCase().includes(q) &&
        !plugin.manifest.displayName.toLowerCase().includes(q)
      ) {
        continue;
      }
      if (isClassicPluginDescriptor(plugin)) {
        classic.push(plugin);
      } else {
        custom.push(plugin);
      }
    }
    return { filteredCustomPlugins: custom, filteredClassicPlugins: classic };
  }, [locale, pluginSearch, plugins]);

  const addIndicatorCondition = () => {
    conditionCounterRef.current += 1;
    setConditionRows((prev) => [
      ...prev,
      {
        id: `cond-${conditionCounterRef.current}`,
        draft: createDefaultConditionDraft(seriesPlugins),
      },
    ]);
  };

  const updateIndicatorCondition = (rowId: string, nextDraft: IndicatorConditionDraft) => {
    setConditionRows((prev) =>
      prev.map((row) => (row.id === rowId ? { ...row, draft: nextDraft } : row)),
    );
  };

  const removeIndicatorCondition = (rowId: string) => {
    setConditionRows((prev) => prev.filter((row) => row.id !== rowId));
  };

  const selectedInstrument = useMemo(
    () => instruments.find((inst) => inst.instrumentId === selectedInstrumentId) ?? null,
    [instruments, selectedInstrumentId],
  );

  const parsedRange = useMemo(() => {
    const startTs = parseUtcDateStartTs(startDateStr);
    const endTs = parseUtcDateEndTs(endDateStr);
    return { startTs, endTs };
  }, [endDateStr, startDateStr]);

  const estimatedBars = useMemo(() => {
    if (
      parsedRange.startTs === null ||
      parsedRange.endTs === null ||
      parsedRange.endTs < parsedRange.startTs
    ) {
      return 0;
    }
    const tfMs = timeframeToMs(selectedTimeframe);
    return Math.ceil((parsedRange.endTs - parsedRange.startTs) / tfMs);
  }, [parsedRange.endTs, parsedRange.startTs, selectedTimeframe]);

  const applyPreset = (days: RangePresetDays) => {
    setDatesEdited(false);
    setActivePreset(days);
    setEndDateStr(toUtcDateString(anchorEndTs));
    setStartDateStr(toUtcDateString(Math.max(0, anchorEndTs - days * DAY_MS)));
  };

  const toggleSelectedPlugin = (pluginId: string) => {
    setSelectedPluginIds((prev) =>
      prev.includes(pluginId) ? prev.filter((id) => id !== pluginId) : [...prev, pluginId],
    );
  };

  const addParameterSet = () => {
    if (parameterSets.length >= MAX_RESEARCH_PARAMETER_SETS) return;
    setCounterRef.current += 1;
    const nextIdx = parameterSets.length;
    setParameterSets((prev) => [
      ...prev,
      {
        id: `set-${setCounterRef.current}`,
        label: rp.defaultSetLabel(nextIdx),
        values: buildDefaultValuesMap(plugins),
      },
    ]);
  };

  const removeParameterSet = (setId: string) => {
    if (parameterSets.length <= 1) return;
    setParameterSets((prev) => prev.filter((s) => s.id !== setId));
  };

  const updateSetLabel = (setId: string, label: string) => {
    setParameterSets((prev) => prev.map((s) => (s.id === setId ? { ...s, label } : s)));
  };

  const updateSetParam = (
    setId: string,
    pluginId: string,
    paramKey: string,
    value: string | boolean,
  ) => {
    setParameterSets((prev) =>
      prev.map((s) => {
        if (s.id !== setId) return s;
        return {
          ...s,
          values: {
            ...s.values,
            [pluginId]: {
              ...(s.values[pluginId] ?? {}),
              [paramKey]: value,
            },
          },
        };
      }),
    );
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);

    if (!submitResearchJob) {
      setFormError(rp.apiUnavailableError);
      return;
    }
    if (selectedPluginIds.length === 0 && conditionRows.length === 0) {
      setFormError(rp.conditionSelectError);
      return;
    }
    const { startTs, endTs } = parsedRange;
    if (startTs === null || endTs === null || endTs < startTs) {
      setFormError(rp.invalidRangeError);
      return;
    }

    const parsedHorizon = Number.parseInt(horizonBarsInput, 10);
    const horizonBars =
      Number.isFinite(parsedHorizon) && parsedHorizon >= 1 ? parsedHorizon : 10;

    let coercedSets: ResearchScanJobRequest["parameterSets"];
    try {
      coercedSets =
        selectedPlugins.length > 0
          ? parameterSets.map((draft, idx) => ({
              label: draft.label.trim() || rp.defaultSetLabel(idx),
              pluginParams: coerceParamSetForRequest(draft, selectedPlugins, locale, t),
            }))
          : undefined;
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
      return;
    }

    let coercedConditions: ResearchScanJobRequest["indicatorConditions"];
    if (conditionRows.length > 0) {
      try {
        coercedConditions = conditionRows.map((row) =>
          coerceIndicatorConditionDraft(row.draft, pluginById, locale, t),
        );
      } catch (error) {
        setFormError(error instanceof Error ? error.message : String(error));
        return;
      }
    }

    const request: ResearchScanJobRequest = {
      instrumentId: selectedInstrumentId,
      timeframe: selectedTimeframe,
      startTs,
      endTs,
      ...(selectedPluginIds.length > 0 ? { pluginIds: [...selectedPluginIds] } : {}),
      horizonBars,
      ...(coercedSets !== undefined ? { parameterSets: coercedSets } : {}),
      ...(coercedConditions !== undefined ? { indicatorConditions: coercedConditions } : {}),
    };

    setSubmitting(true);
    try {
      const created = await submitResearchJob(request);
      setActiveJob(created);
      setSelectedSetIndex(0);
      if (listResearchJobs) {
        void listResearchJobs(8).then(setRecentJobs).catch(() => {});
      }
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (!activeJob || !cancelResearchJob) return;
    setCancelling(true);
    try {
      const updated = await cancelResearchJob(activeJob.jobId);
      setActiveJob(updated);
      if (listResearchJobs) {
        void listResearchJobs(8).then(setRecentJobs).catch(() => {});
      }
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    } finally {
      setCancelling(false);
    }
  };

  const handleSelectRecentJob = async (jobId: string) => {
    if (!getResearchJob) return;
    try {
      const full = await getResearchJob(jobId);
      setActiveJob(full);
      setSelectedSetIndex(0);
    } catch {
      // Ignore transient fetch failure
    }
  };

  const isRunningOrQueued =
    activeJob !== null && (activeJob.status === "queued" || activeJob.status === "running");

  const activeSets = activeJob?.sets ?? [];
  const safeSetIndex =
    activeSets.length > 0 ? Math.min(selectedSetIndex, activeSets.length - 1) : 0;
  const selectedSetResult = activeSets[safeSetIndex] ?? null;
  const selectedReport = selectedSetResult?.report ?? null;

  return (
    <div className="panel-body research-panel" data-testid="panel-research">
      {!compactHeader && (
        <div className="section-header">
          <h3>{t.researchTitle}</h3>
          <span className="muted-count">{selectedInstrumentId}</span>
        </div>
      )}

      <div className="badge-row" style={{ marginBottom: 8 }}>
        <button
          type="button"
          data-testid="research-tab-scan"
          className={modeTab === "scan" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
          onClick={() => setModeTab("scan")}
        >
          {ep.scanTab}
        </button>
        <button
          type="button"
          data-testid="research-tab-backtest"
          className={modeTab === "backtest" ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
          onClick={() => setModeTab("backtest")}
        >
          {ep.backtestTab}
        </button>
      </div>

      {modeTab === "backtest" && (
        <div data-testid="panel-research-backtest">
          <form className="research-form" onSubmit={(e) => void handleSubmitBacktest(e)}>
            <div className="research-grid-2">
              <label className="research-field">
                <span className="research-field-label">{ep.entryTypeLabel}</span>
                <select
                  data-testid="backtest-entry-type-select"
                  value={btEntryType}
                  onChange={(e) => setBtEntryType(e.target.value as EntryOrderType)}
                >
                  <option value="MARKET">{t.benchmarkUi.agentReplay.entryTypes.MARKET}</option>
                  <option value="LIMIT">{t.benchmarkUi.agentReplay.entryTypes.LIMIT}</option>
                  <option value="POST_ONLY">{t.benchmarkUi.agentReplay.entryTypes.POST_ONLY}</option>
                  <option value="STOP_MARKET">{t.benchmarkUi.agentReplay.entryTypes.STOP_MARKET}</option>
                </select>
              </label>
              <label className="research-field">
                <span className="research-field-label">{ep.rUnitPctLabel}</span>
                <input
                  type="text"
                  data-testid="backtest-runit-input"
                  value={btRUnitPct}
                  onChange={(e) => setBtRUnitPct(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ep.stopLossPctLabel}</span>
                <input
                  type="text"
                  data-testid="backtest-sl-pct-input"
                  value={btSlPct}
                  onChange={(e) => setBtSlPct(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ep.takeProfitRRLabel}</span>
                <input
                  type="text"
                  data-testid="backtest-tp-rr-input"
                  value={btTpRr}
                  onChange={(e) => setBtTpRr(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ep.slippageBpsLabel}</span>
                <input
                  type="text"
                  data-testid="backtest-slip-bps-input"
                  value={btSlipBps}
                  onChange={(e) => setBtSlipBps(e.target.value)}
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">{ep.availabilityModeLabel}</span>
                <select
                  data-testid="backtest-availability-mode-select"
                  value={btAvailabilityMode}
                  onChange={(e) =>
                    setBtAvailabilityMode(e.target.value as BacktestAvailabilityMode)
                  }
                >
                  <option value="event_clock">{ep.availabilityModes.event_clock}</option>
                  <option value="strict_pit">{ep.availabilityModes.strict_pit}</option>
                </select>
              </label>
            </div>
            <label className="mono-small" style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                type="checkbox"
                data-testid="backtest-validation-check"
                checked={btEnableValidation}
                onChange={(e) => setBtEnableValidation(e.target.checked)}
              />
              <span>{ep.enableValidationLabel}</span>
            </label>
            {btError && (
              <div className="form-error" role="alert">
                {btError}
              </div>
            )}
            <div className="action-row">
              <button
                type="submit"
                className="btn-primary btn-xs"
                data-testid="backtest-submit-btn"
                disabled={btSubmitting}
              >
                {btSubmitting ? ep.backtestRunningBtn : ep.backtestRunBtn}
              </button>
              {activeBtJob &&
                (activeBtJob.status === "queued" || activeBtJob.status === "running") &&
                cancelBacktestJob && (
                  <button
                    type="button"
                    className="btn-danger-outline btn-xs"
                    data-testid="backtest-cancel-btn"
                    onClick={() => void cancelBacktestJob(activeBtJob.jobId).then(setActiveBtJob)}
                  >
                    {rp.cancelScanBtn}
                  </button>
                )}
            </div>
          </form>

          {btReport && (
            <section style={{ marginTop: 10 }} data-testid="backtest-results">
              <div className="item-card mono-small" data-testid="backtest-metrics-grid">
                <div>
                  {t.researchBacktestMetrics.cagr}:{" "}
                  {formatReadableDecimal(btReport.metrics.cagrPct, 2)}% ·{" "}
                  {t.researchBacktestMetrics.maxDd}:{" "}
                  {formatReadableDecimal(btReport.metrics.maxDrawdownPct, 2)}% ·{" "}
                  {t.researchBacktestMetrics.sharpe}:{" "}
                  {formatReadableDecimal(btReport.metrics.sharpeRatio, 2)} ·{" "}
                  {t.researchBacktestMetrics.sortino}:{" "}
                  {formatReadableDecimal(btReport.metrics.sortinoRatio, 2)}
                </div>
                <div>
                  {t.researchBacktestMetrics.calmar}:{" "}
                  {formatReadableDecimal(btReport.metrics.calmarRatio, 2)} ·{" "}
                  {t.researchBacktestMetrics.pf}:{" "}
                  {formatReadableDecimal(btReport.metrics.profitFactor, 2)} ·{" "}
                  {t.researchBacktestMetrics.expR}:{" "}
                  {formatReadableDecimal(btReport.metrics.meanR, 2)}R ·{" "}
                  {t.researchBacktestMetrics.win}:{" "}
                  {formatReadableDecimal(btReport.metrics.winRatePct, 1)}%
                </div>
                {btReport.validation?.neighborhoodFlatness && (
                  <div
                    data-testid="backtest-validation-summary"
                    title={btReport.validation.neighborhoodFlatness.flatnessScore}
                  >
                    {t.researchBacktestMetrics.flatness}:{" "}
                    {formatReadableDecimal(btReport.validation.neighborhoodFlatness.flatnessScore, 3)}{" "}
                    · {t.researchBacktestMetrics.lookAhead}:{" "}
                    {btReport.validation.lookAheadAuditPassed ? t.passLabel : t.failLabel}
                  </div>
                )}
                {(btReport.availabilityMode || btReport.availabilityAssumption) && (
                  <div data-testid="backtest-availability-info">
                    {ep.availabilityModeLabel}:{" "}
                    <strong>
                      {btReport.availabilityMode
                        ? ep.availabilityModes[btReport.availabilityMode]
                        : "—"}
                    </strong>
                    {btReport.availabilityAssumption
                      ? ` · ${ep.availabilityAssumptionLabel}: ${btReport.availabilityAssumption}`
                      : ""}
                  </div>
                )}
              </div>

              <SixDimWaterfallSvg
                waterfall={btReport.waterfall}
                title={ep.waterfallTitle}
                residualLabel={ep.residualZeroLabel}
                stepLabels={t.waterfallStepLabels}
              />

              <BacktestEquityCurveSvg
                points={btReport.equityCurve}
                title={ep.equityCurveTitle}
              />

              {enterBacktestTradeReplay && exitBacktestTradeReplay && (
                <div className="action-row" style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className={
                      activeBacktestReplay?.runId === btReport.runId
                        ? "btn-danger-outline btn-xs"
                        : "btn-secondary btn-xs"
                    }
                    data-testid="backtest-chart-replay-btn"
                    onClick={() =>
                      activeBacktestReplay?.runId === btReport.runId
                        ? exitBacktestTradeReplay()
                        : enterBacktestTradeReplay(btReport)
                    }
                  >
                    {activeBacktestReplay?.runId === btReport.runId
                      ? ep.backtestStopReplayBtn
                      : ep.backtestReplayBtn}
                  </button>
                </div>
              )}

              {btReport.trades.length > 0 && (
                <div className="card-stack" style={{ marginTop: 8 }}>
                  {btReport.trades.map((tr, idx) => (
                    <button
                      key={tr.roundId}
                      type="button"
                      className="research-hit-row mono-small"
                      data-testid={`backtest-trade-row-${idx}`}
                      onClick={() =>
                        void navigateToTimestamp?.(tr.entryTs, {
                          instrumentId: btReport.instrumentId,
                          timeframe: btReport.timeframe,
                        })
                      }
                    >
                      <span>
                        {t.tradeDirections[tr.side]} {formatReadableDecimal(tr.qty, 4)} @{" "}
                        {formatDisplayPrice(tr.entryPrice)} → {formatDisplayPrice(tr.exitPrice)} (
                        {localizeReplayExitReason(t, tr.exitReason)})
                      </span>
                      <span
                        className={Number(tr.netPnl) >= 0 ? "is-up" : "is-down"}
                        title={`${tr.netPnl} (${tr.rMultiple}R)`}
                      >
                        {formatSignedReadableDecimal(tr.netPnl, 2)} (
                        {formatReadableDecimal(tr.rMultiple, 2)}R)
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {modeTab === "scan" && (
        <>
      <form className="research-form" noValidate onSubmit={(e) => void handleSubmit(e)}>
        <div className="research-grid-2">
          <label className="research-field">
            <span className="research-field-label">{rp.instrumentLabel}</span>
            <select
              data-testid="research-instrument-select"
              value={selectedInstrumentId}
              onChange={(e) => {
                setInstrumentEdited(true);
                setSelectedInstrumentId(e.target.value);
              }}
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

          <label className="research-field">
            <span className="research-field-label">{rp.timeframeLabel}</span>
            <select
              data-testid="research-timeframe-select"
              value={selectedTimeframe}
              onChange={(e) => {
                setTimeframeEdited(true);
                setSelectedTimeframe(e.target.value as Timeframe);
              }}
            >
              {TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="research-field">
          <div className="research-field-row">
            <span className="research-field-label">{rp.rangeLabel}</span>
            <div className="research-preset-group">
              {([7, 30, 90] as const).map((days) => (
                <button
                  key={days}
                  type="button"
                  data-testid={`research-range-${days}d`}
                  className={`btn-secondary btn-xs${activePreset === days ? " is-active" : ""}`}
                  onClick={() => applyPreset(days)}
                >
                  {days === 7 ? rp.preset7d : days === 30 ? rp.preset30d : rp.preset90d}
                </button>
              ))}
            </div>
          </div>
          <div className="research-grid-2">
            <label className="research-sub-field">
              <span>{rp.startDateLabel}</span>
              <input
                type="date"
                data-testid="research-start-date"
                value={startDateStr}
                onChange={(e) => {
                  setDatesEdited(true);
                  setActivePreset(null);
                  setStartDateStr(e.target.value);
                }}
              />
            </label>
            <label className="research-sub-field">
              <span>{rp.endDateLabel}</span>
              <input
                type="date"
                data-testid="research-end-date"
                value={endDateStr}
                onChange={(e) => {
                  setDatesEdited(true);
                  setActivePreset(null);
                  setEndDateStr(e.target.value);
                }}
              />
            </label>
          </div>
        </div>

        {estimatedBars >= LONG_SCAN_BAR_THRESHOLD && (
          <div className="research-duration-hint" data-testid="research-duration-hint">
            {rp.estimatedDurationHint(estimatedBars, parameterSets.length)}
          </div>
        )}

        <label className="research-field">
          <span className="research-field-label">{rp.horizonBarsLabel}</span>
          <input
            type="number"
            min={1}
            max={500}
            data-testid="research-horizon-input"
            value={horizonBarsInput}
            onChange={(e) => setHorizonBarsInput(e.target.value)}
          />
        </label>

        <div className="research-field">
          <div className="research-field-row">
            <span className="research-field-label">{rp.pluginsLabel}</span>
            <span className="muted-count">{rp.selectedCountBadge(selectedPluginIds.length)}</span>
          </div>
          {plugins.length > 0 && (
            <input
              type="text"
              className="research-plugin-search"
              data-testid="research-plugin-search"
              placeholder={rp.pluginsSearchPlaceholder}
              value={pluginSearch}
              onChange={(e) => setPluginSearch(e.target.value)}
            />
          )}
          <div className="research-plugin-list" data-testid="research-plugin-list">
            {[
              {
                key: "custom",
                heading: rp.customGroupLabel,
                items: filteredCustomPlugins,
              },
              {
                key: "classic",
                heading: rp.classicGroupLabel,
                items: filteredClassicPlugins,
              },
            ]
              .filter((group) => group.items.length > 0)
              .map((group) => (
                <div key={group.key} className="research-plugin-group">
                  {filteredCustomPlugins.length > 0 && filteredClassicPlugins.length > 0 && (
                    <div className="research-plugin-group-heading">{group.heading}</div>
                  )}
                  {group.items.map((plugin) => {
                    const id = plugin.manifest.id;
                    const checked = selectedPluginIds.includes(id);
                    const label = localizePluginDisplayName(locale, id, plugin.manifest.displayName);
                    return (
                      <label key={id} className="research-plugin-item">
                        <input
                          type="checkbox"
                          data-testid={`research-plugin-check-${id}`}
                          checked={checked}
                          onChange={() => toggleSelectedPlugin(id)}
                        />
                        <span className="research-plugin-name wrap-anywhere" title={id}>
                          {label}
                        </span>
                      </label>
                    );
                  })}
                </div>
              ))}
          </div>
        </div>

        <div className="research-field" data-testid="research-conditions-section">
          <div className="research-field-row">
            <span className="research-field-label">{rp.conditionsTitle}</span>
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="research-add-condition-btn"
              onClick={addIndicatorCondition}
            >
              <Plus size={11} aria-hidden="true" />
              <span>{rp.addConditionBtn}</span>
            </button>
          </div>

          {conditionRows.length === 0 ? (
            <div className="mono-small muted-count">{rp.emptyConditionsHint}</div>
          ) : (
            <div className="research-conditions-stack">
              {conditionRows.map((row, idx) => (
                <div
                  key={row.id}
                  className="research-condition-card"
                  data-testid={`research-condition-row-${idx}`}
                >
                  <div className="research-condition-card-head">
                    <span className="mono-small">#{idx + 1}</span>
                    <button
                      type="button"
                      className="btn-icon-xs"
                      data-testid={`research-remove-condition-${idx}`}
                      aria-label={rp.removeConditionAria}
                      onClick={() => removeIndicatorCondition(row.id)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                  <IndicatorConditionFields
                    draft={row.draft}
                    seriesPlugins={seriesPlugins}
                    pluginById={pluginById}
                    locale={locale}
                    t={t}
                    testIdPrefix={`research-condition-${idx}`}
                    showHints={false}
                    onChange={(nextDraft) => updateIndicatorCondition(row.id, nextDraft)}
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="research-field">
          <div className="research-field-row">
            <span className="research-field-label">{rp.parameterSetsTitle}</span>
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="research-add-set-btn"
              disabled={parameterSets.length >= MAX_RESEARCH_PARAMETER_SETS}
              onClick={addParameterSet}
            >
              <Plus size={11} aria-hidden="true" />
              <span>{rp.addSetBtn}</span>
            </button>
          </div>

          <div className="research-sets-stack">
            {parameterSets.map((setDraft, setIdx) => (
              <div
                key={setDraft.id}
                className="research-param-set-card"
                data-testid={`research-param-set-${setIdx}`}
              >
                <div className="research-param-set-head">
                  <input
                    type="text"
                    className="research-set-label-input"
                    data-testid={`research-param-set-label-${setIdx}`}
                    placeholder={rp.setLabelPlaceholder}
                    value={setDraft.label}
                    onChange={(e) => updateSetLabel(setDraft.id, e.target.value)}
                  />
                  {parameterSets.length > 1 && (
                    <button
                      type="button"
                      className="btn-icon-xs"
                      data-testid={`research-remove-set-${setIdx}`}
                      aria-label={rp.removeSetAria}
                      onClick={() => removeParameterSet(setDraft.id)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>

                {selectedPlugins.every(
                  (p) => Object.keys(p.manifest.paramsSchema ?? {}).length === 0,
                ) ? (
                  <div className="mono-small muted-count">{rp.noParamsLabel}</div>
                ) : (
                  <div className="research-param-fields">
                    {selectedPlugins.map((plugin) => {
                      const schemaEntries = Object.entries(plugin.manifest.paramsSchema ?? {});
                      if (schemaEntries.length === 0) return null;
                      const pluginTitle = localizePluginDisplayName(
                        locale,
                        plugin.manifest.id,
                        plugin.manifest.displayName,
                      );
                      return (
                        <div
                          key={plugin.manifest.id}
                          className="research-param-plugin-group"
                        >
                          <div
                            className="research-param-plugin-title wrap-anywhere"
                            title={plugin.manifest.id}
                          >
                            {pluginTitle}
                          </div>
                          {schemaEntries.map(([paramKey, spec]: [string, PluginParamField]) => {
                            const fieldLabel = localizePluginParamLabel(
                              locale,
                              paramKey,
                              spec.label ?? paramKey,
                            );
                            const val =
                              setDraft.values[plugin.manifest.id]?.[paramKey] ??
                              (spec.type === "boolean"
                                ? Boolean(plugin.config?.params?.[paramKey] ?? spec.defaultValue)
                                : String(
                                    plugin.config?.params?.[paramKey] ?? spec.defaultValue ?? "",
                                  ));
                            return (
                              <label
                                key={`${plugin.manifest.id}:${paramKey}`}
                                className="research-param-row"
                              >
                                <span
                                  className="wrap-anywhere"
                                  title={`${plugin.manifest.id}.${paramKey}`}
                                >
                                  {fieldLabel}
                                </span>
                                {spec.type === "boolean" ? (
                                  <input
                                    type="checkbox"
                                    checked={Boolean(val)}
                                    onChange={(e) =>
                                      updateSetParam(
                                        setDraft.id,
                                        plugin.manifest.id,
                                        paramKey,
                                        e.target.checked,
                                      )
                                    }
                                  />
                                ) : spec.type === "enum" ? (
                                  <select
                                    value={String(val)}
                                    onChange={(e) =>
                                      updateSetParam(
                                        setDraft.id,
                                        plugin.manifest.id,
                                        paramKey,
                                        e.target.value,
                                      )
                                    }
                                  >
                                    {spec.options.map((opt) => (
                                      <option key={opt} value={opt}>
                                        {localizePluginParamOption(locale, opt)}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <input
                                    type={spec.type === "integer" ? "number" : "text"}
                                    min={spec.type === "integer" ? spec.min : undefined}
                                    max={spec.type === "integer" ? spec.max : undefined}
                                    data-testid={`research-param-input-${setIdx}-${plugin.manifest.id}-${paramKey}`}
                                    value={String(val)}
                                    onChange={(e) =>
                                      updateSetParam(
                                        setDraft.id,
                                        plugin.manifest.id,
                                        paramKey,
                                        e.target.value,
                                      )
                                    }
                                  />
                                )}
                              </label>
                            );
                          })}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        {formError && (
          <div className="form-error" role="alert" data-testid="research-form-error">
            {formError}
          </div>
        )}

        <div className="research-actions-row">
          <button
            type="submit"
            className="btn-primary btn-xs research-submit-btn"
            data-testid="research-submit-btn"
            disabled={submitting || isRunningOrQueued}
          >
            <Play size={11} aria-hidden="true" />
            <span>{submitting ? rp.submittingBtn : rp.runScanBtn}</span>
          </button>

          {isRunningOrQueued && (
            <button
              type="button"
              className="btn-danger-outline btn-xs"
              data-testid="research-cancel-btn"
              disabled={cancelling}
              onClick={() => void handleCancel()}
            >
              <Square size={11} aria-hidden="true" />
              <span>{cancelling ? rp.cancellingBtn : rp.cancelScanBtn}</span>
            </button>
          )}
        </div>
      </form>

      {activeJob && (
        <section className="research-job-status-card" data-testid="research-job-status">
          <div className="research-job-status-head">
            <span className={`research-status-pill status-${activeJob.status}`}>
              {rp.jobStatus[activeJob.status]}
            </span>
            <span className="mono-small">
              {activeJob.progress.currentSetLabel
                ? `${activeJob.progress.currentSetLabel} · `
                : ""}
              {activeJob.progress.percent}%
            </span>
          </div>
          <div
            className="research-progress-track"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={activeJob.progress.percent}
            data-testid="research-progress-bar"
          >
            <div
              className="research-progress-fill"
              style={{ width: `${activeJob.progress.percent}%` }}
            />
          </div>
          <div className="mono-small muted-count">
            {rp.progressSummary(
              activeJob.progress.completedSets,
              activeJob.progress.totalSets,
              activeJob.progress.barsProcessed,
              activeJob.progress.totalBars,
            )}
          </div>
          {activeJob.error && (
            <div className="form-error wrap-anywhere" data-testid="research-job-error">
              {activeJob.error}
            </div>
          )}
        </section>
      )}

      {recentJobs.length > 1 && (
        <div className="research-recent-jobs">
          <span className="research-field-label">{rp.recentJobsTitle}</span>
          <div className="research-recent-chips">
            {recentJobs.slice(0, 4).map((job) => (
              <button
                key={job.jobId}
                type="button"
                className={`btn-secondary btn-xs${activeJob?.jobId === job.jobId ? " is-active" : ""}`}
                onClick={() => void handleSelectRecentJob(job.jobId)}
              >
                {job.timeframe} · {rp.jobStatus[job.status]}
              </button>
            ))}
          </div>
        </div>
      )}

      {selectedReport && (
        <section className="research-results" data-testid="research-results">
          <CoverageWarningsBanner
            warnings={selectedReport.warnings}
            heading={rp.warningsHeading}
            showAllBtn={rp.warningsShowAllBtn}
            collapseBtn={rp.warningsCollapseBtn}
            moreCountText={rp.warningsMoreCount}
            locale={locale}
          />

          <div className="research-section-title">{rp.summaryTitle}</div>
          <div className="research-summary-grid" data-testid="research-summary-cards">
            <div className="research-metric-card">
              <span className="research-metric-label">{rp.metricTriggers}</span>
              <strong className="research-metric-val">
                {selectedReport.summary.totalEvents}
              </strong>
              <span className="research-metric-sub">
                {rp.metricEvaluated}: {selectedReport.summary.evaluatedCount}
              </span>
            </div>
            <div className="research-metric-card">
              <span className="research-metric-label">{rp.metricTouchRate}</span>
              <strong className="research-metric-val">
                {formatRatioPct(selectedReport.summary.touchRate)}
              </strong>
              <span className="research-metric-sub">
                {selectedReport.summary.touches}/{selectedReport.summary.totalEvents}
              </span>
            </div>
            <div className="research-metric-card">
              <span className="research-metric-label">{rp.metricBounceRate}</span>
              <strong className="research-metric-val is-up">
                {formatRatioPct(selectedReport.summary.bounceRate)}
              </strong>
              <span className="research-metric-sub">{selectedReport.summary.bounces}</span>
            </div>
            <div className="research-metric-card">
              <span className="research-metric-label">{rp.metricBreakRate}</span>
              <strong className="research-metric-val is-down">
                {formatRatioPct(selectedReport.summary.breakRate)}
              </strong>
              <span className="research-metric-sub">{selectedReport.summary.breaks}</span>
            </div>
            <div className="research-metric-card">
              <span className="research-metric-label">{rp.metricMeanMfe}</span>
              <strong className="research-metric-val is-up">
                {formatExcursionPct(selectedReport.summary.meanMfePct)}
              </strong>
              <span className="research-metric-sub">
                {rp.metricMedianMfe}: {formatExcursionPct(selectedReport.summary.medianMfePct)}
              </span>
            </div>
            <div className="research-metric-card">
              <span className="research-metric-label">{rp.metricMeanMae}</span>
              <strong className="research-metric-val is-down">
                {formatExcursionPct(selectedReport.summary.meanMaePct)}
              </strong>
              <span className="research-metric-sub">
                {rp.metricMedianMae}: {formatExcursionPct(selectedReport.summary.medianMaePct)}
              </span>
            </div>
          </div>

          <ExcursionDistributionSvg
            hits={selectedReport.hits}
            title={rp.distributionTitle}
            mfeLegend={rp.mfeLegend}
            maeLegend={rp.maeLegend}
          />

          <div className="research-section-title">{rp.comparisonTitle}</div>
          <div className="research-table-wrap">
            <table className="research-comparison-table" data-testid="research-comparison-table">
              <thead>
                <tr>
                  <th>{rp.colSet}</th>
                  <th>{rp.colTriggers}</th>
                  <th>{rp.colTouchRate}</th>
                  <th>{rp.colBounceRate}</th>
                  <th>{rp.colBreakRate}</th>
                  <th>{rp.colMeanMfe}</th>
                  <th>{rp.colMeanMae}</th>
                </tr>
              </thead>
              <tbody>
                {activeSets.map((setItem, idx) => {
                  const isSelected = idx === safeSetIndex;
                  const s = setItem.report.summary;
                  return (
                    <tr
                      key={`${setItem.label}-${idx}`}
                      data-testid={`research-compare-row-${idx}`}
                      className={isSelected ? "is-selected" : undefined}
                      onClick={() => setSelectedSetIndex(idx)}
                    >
                      <td>{setItem.label}</td>
                      <td>{s.totalEvents}</td>
                      <td>{formatRatioPct(s.touchRate)}</td>
                      <td>{formatRatioPct(s.bounceRate)}</td>
                      <td>{formatRatioPct(s.breakRate)}</td>
                      <td className="is-up">{formatExcursionPct(s.meanMfePct)}</td>
                      <td className="is-down">{formatExcursionPct(s.meanMaePct)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="research-section-title">
            {rp.hitsTitle(selectedReport.hits.length)}
          </div>
          {selectedReport.hits.length === 0 ? (
            <div className="empty-state empty-state-compact" data-testid="research-empty-hits">
              <FlaskConical size={18} className="empty-state-icon" aria-hidden="true" />
              <strong>{rp.emptyHitsTitle}</strong>
              <span>{rp.emptyHitsBody}</span>
            </div>
          ) : (
            <div className="research-hits-list" data-testid="research-hits-list">
              {selectedReport.hits.map((hit, idx) => {
                const outcomeLabel = hit.bounced
                  ? rp.hitOutcomeBounced
                  : hit.broken
                    ? rp.hitOutcomeBroken
                    : hit.touched
                      ? rp.hitOutcomeTouched
                      : rp.hitOutcomeUntouched;
                const outcomeClass = hit.bounced
                  ? "is-bounced"
                  : hit.broken
                    ? "is-broken"
                    : hit.touched
                      ? "is-touched"
                      : "is-untouched";
                const pluginLabel = localizePluginDisplayName(
                  locale,
                  hit.pluginId,
                  plugins.find((p) => p.manifest.id === hit.pluginId)?.manifest.displayName ??
                    hit.pluginId,
                );
                return (
                  <button
                    key={hit.hitId}
                    type="button"
                    className="research-hit-row"
                    data-testid={`research-hit-row-${idx}`}
                    title={rp.jumpToChartHint}
                    onClick={() =>
                      void navigateToTimestamp?.(hit.activationTs, {
                        instrumentId: selectedReport.instrumentId,
                        timeframe: selectedReport.timeframe,
                      })
                    }
                  >
                    <div className="research-hit-top">
                      <span className="research-hit-title wrap-anywhere">{hit.title}</span>
                      <span className={`research-hit-dir dir-${hit.direction}`}>
                        {rp.directions[hit.direction]}
                      </span>
                    </div>
                    <div className="research-hit-meta mono-small">
                      <span className="wrap-anywhere">{pluginLabel}</span>
                      <span>{formatLocalMinuteLabel(hit.activationTs)}</span>
                    </div>
                    <div className="research-hit-bottom mono-small">
                      <span>
                        @{formatDisplayPrice(hit.referencePrice, selectedInstrument?.priceScale)}
                      </span>
                      <span className={`research-outcome-badge ${outcomeClass}`}>
                        {outcomeLabel}
                      </span>
                      <span className="is-up">+{formatExcursionPct(hit.mfePct)}</span>
                      <span className="is-down">-{formatExcursionPct(hit.maePct)}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}
        </>
      )}
    </div>
  );
}
