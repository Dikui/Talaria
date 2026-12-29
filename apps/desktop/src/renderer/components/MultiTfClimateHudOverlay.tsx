import { CanvasLinks } from "./CanvasCollaboration.js";
import { canvasCopy } from "../lib/canvas-copy.js";
import { useContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PricePaneViewportMetrics } from "@talaria/vela";
import type {
  ClimateCode,
  ClimateFlowDriver,
  ClimateSummaryProjection,
  ClimateTimeframeSummary,
  ClimateVolatilityState,
  DecimalStr,
  Instrument,
  Timeframe,
} from "@talaria/types";
import type { VelaWorkspaceCellLike } from "../../chart/vela-cell-bridge.js";
import type { TalariaGatewayClient } from "../lib/gateway-client.js";
import type { WorkbenchLocale } from "../lib/i18n.js";

export type { ClimateCode };
export type DriverSide = ClimateFlowDriver;
export type VolatilityState = ClimateVolatilityState;

export interface MultiTfClimateRow {
  readonly timeframe: Timeframe;
  readonly label: "1D" | "4H" | "1H";
  readonly climate: ClimateCode;
  readonly bftr: DecimalStr | null;
  readonly volRatio: DecimalStr | null;
  readonly volState: VolatilityState;
  readonly maSpreadPct: DecimalStr | null;
  readonly driver: DriverSide;
}

export interface MultiTfClimateSnapshot {
  readonly cellId: string;
  readonly instrumentId: string;
  readonly cutoffTs: number | null;
  readonly pairedSpotId: string;
  readonly peerInstrumentId: string;
  readonly pluginConfigVersion: string;
  readonly fetchedAt: number;
  readonly hasPairedSpot: boolean;
  readonly rows: readonly MultiTfClimateRow[];
}

export interface MultiTfClimateHudOverlayProps {
  readonly gatewayClient: TalariaGatewayClient;
  readonly cell: VelaWorkspaceCellLike | null;
  readonly cellId?: string;
  readonly instrumentId: string;
  readonly instruments: readonly Instrument[];
  readonly locale: WorkbenchLocale;
  readonly theme: "dark" | "light";
  readonly cutoffTs?: number | null;
  readonly pluginConfigVersion?: string;
  /** Optional Core-computed climate summary (e.g. from `SnapshotReplayPayload`). */
  readonly climateSummary?: ClimateSummaryProjection | null;
}

interface ChartWithMetricsAndEvents {
  readonly renderer?: {
    getPricePaneMetrics?: () => PricePaneViewportMetrics | null;
  };
  on?: (event: string, handler: () => void) => () => void;
}

interface HudCopy {
  readonly ariaLabel: string;
  readonly expandTitle: string;
  readonly collapseTitle: string;
  readonly matrixTitle: string;
  readonly replayTag: string;
  readonly loadingLabel: string;
  readonly noSpotHint: string;
  readonly colTf: string;
  readonly colClimate: string;
  readonly colBftr: string;
  readonly colVol: string;
  readonly colDriver: string;
  readonly climate: Readonly<Record<ClimateCode, string>>;
  readonly vol: Readonly<Record<VolatilityState, string>>;
  readonly driver: Readonly<Record<DriverSide, string>>;
}

const HUD_COPY_ZH: HudCopy = {
  ariaLabel: "多周期市场气候与主导方 HUD",
  expandTitle: "展开 1D / 4H / 1H 气候矩阵",
  collapseTitle: "收起气候矩阵",
  matrixTitle: "多周期气候 & 主导方",
  replayTag: "回放截断",
  loadingLabel: "同步中",
  noSpotHint: "无同所现货配对，主导方降级为 —",
  colTf: "周期",
  colClimate: "气候",
  colBftr: "BFTR",
  colVol: "波动/粘合",
  colDriver: "主导方",
  climate: {
    expansion: "突破",
    bullish: "偏多",
    bearish: "偏空",
    range: "震荡",
    squeeze: "蓄势",
    chop: "洗盘",
    unknown: "—",
  },
  vol: {
    compressed: "粘合",
    normal: "常态",
    expanded: "扩张",
    unknown: "—",
  },
  driver: {
    spot: "Spot",
    perp: "Perp",
    balanced: "均衡",
    unavailable: "—",
  },
};

const HUD_COPY_EN: HudCopy = {
  ariaLabel: "Multi-timeframe climate and flow driver HUD",
  expandTitle: "Expand 1D / 4H / 1H climate matrix",
  collapseTitle: "Collapse climate matrix",
  matrixTitle: "Multi-TF Climate & Driver",
  replayTag: "Replay Cutoff",
  loadingLabel: "Syncing",
  noSpotHint: "No same-venue spot pair; driver shown as —",
  colTf: "TF",
  colClimate: "Climate",
  colBftr: "BFTR",
  colVol: "Vol / MA",
  colDriver: "Driver",
  climate: {
    expansion: "Breakout",
    bullish: "Bullish",
    bearish: "Bearish",
    range: "Range",
    squeeze: "Squeeze",
    chop: "Chop",
    unknown: "—",
  },
  vol: {
    compressed: "Tight",
    normal: "Normal",
    expanded: "Expanded",
    unknown: "—",
  },
  driver: {
    spot: "Spot",
    perp: "Perp",
    balanced: "Balanced",
    unavailable: "—",
  },
};

const HUD_TIMEFRAMES: readonly { readonly timeframe: Timeframe; readonly label: "1D" | "4H" | "1H" }[] = [
  { timeframe: "1d", label: "1D" },
  { timeframe: "4h", label: "4H" },
  { timeframe: "1h", label: "1H" },
];

const FALLBACK_RIGHT_AXIS_WIDTH_PX = 68;
const HUD_TOP_CLEARANCE_PX = 32;
const HUD_RIGHT_MARGIN_PX = 8;
const LIVE_CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 64;

const climateCache = new Map<string, MultiTfClimateSnapshot>();

export function clearMultiTfClimateHudCache(): void {
  climateCache.clear();
}

function buildCacheKey(
  instrumentId: string,
  cutoffTs: number | null,
  peerInstrumentId: string,
  pluginConfigVersion: string,
): string {
  return `${instrumentId}::${cutoffTs ?? "live"}::${peerInstrumentId}::${pluginConfigVersion}`;
}

function setCacheEntry(key: string, value: MultiTfClimateSnapshot): void {
  if (climateCache.has(key)) {
    climateCache.delete(key);
  }
  climateCache.set(key, value);
  while (climateCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = climateCache.keys().next().value;
    if (oldestKey === undefined) break;
    climateCache.delete(oldestKey);
  }
}

function getCacheEntry(key: string, cutoffTs: number | null, now: number): MultiTfClimateSnapshot | null {
  const entry = climateCache.get(key);
  if (!entry) return null;
  if (cutoffTs === null && now - entry.fetchedAt >= LIVE_CACHE_TTL_MS) {
    climateCache.delete(key);
    return null;
  }
  return entry;
}

function getMetrics(cell: VelaWorkspaceCellLike | null): PricePaneViewportMetrics | null {
  const chart = cell?.chart as ChartWithMetricsAndEvents | undefined;
  if (typeof chart?.renderer?.getPricePaneMetrics !== "function") {
    return null;
  }
  return chart.renderer.getPricePaneMetrics();
}

const USD_STABLE_QUOTES = new Set(["USDT", "USDC", "USD", "FDUSD", "BUSD"]);

/**
 * Resolves the paired same-venue Spot (for perpetual) or Perpetual (for spot)
 * instrument metadata for HUD cache keying and fallback hints.
 * All financial flow/spread/climate metrics are computed exclusively in DeterministicCore.
 */
export function resolvePairedCounterpartInstrument(
  activeInstrumentId: string,
  instruments: readonly Instrument[],
): { readonly active: Instrument | null; readonly peer: Instrument | null; readonly activeIsSpot: boolean } {
  const active = instruments.find((inst) => inst.instrumentId === activeInstrumentId) ?? null;
  if (!active) {
    return { active: null, peer: null, activeIsSpot: false };
  }
  const activeIsSpot = active.contractType === "spot";
  const targetContractType = activeIsSpot ? "perpetual" : "spot";
  const activeVenueUpper = active.venue.toUpperCase();
  const activeBaseUpper = active.baseAsset.toUpperCase();
  const activeQuoteUpper = active.quoteAsset.toUpperCase();

  const compatibleCandidates = instruments.filter((inst) => {
    if (
      inst.venue.toUpperCase() !== activeVenueUpper ||
      inst.baseAsset.toUpperCase() !== activeBaseUpper ||
      inst.contractType !== targetContractType
    ) {
      return false;
    }
    const candQuote = inst.quoteAsset.toUpperCase();
    return (
      candQuote === activeQuoteUpper ||
      (USD_STABLE_QUOTES.has(activeQuoteUpper) && USD_STABLE_QUOTES.has(candQuote))
    );
  });

  const peer =
    compatibleCandidates.find(
      (inst) => inst.quoteAsset.toUpperCase() === activeQuoteUpper && inst.active,
    ) ??
    compatibleCandidates.find((inst) => inst.quoteAsset.toUpperCase() === activeQuoteUpper) ??
    compatibleCandidates.find((inst) => inst.active) ??
    compatibleCandidates[0] ??
    null;

  return { active, peer, activeIsSpot };
}

function buildEmptyRows(): MultiTfClimateRow[] {
  return HUD_TIMEFRAMES.map(({ timeframe, label }) => ({
    timeframe,
    label,
    climate: "unknown",
    bftr: null,
    volRatio: null,
    volState: "unknown",
    maSpreadPct: null,
    driver: "unavailable",
  }));
}

function mapClimateSummaryRows(
  summary: ClimateSummaryProjection | null | undefined,
): MultiTfClimateRow[] {
  if (!summary || !Array.isArray(summary.rows)) {
    return buildEmptyRows();
  }
  const byTf = new Map<Timeframe, ClimateTimeframeSummary>();
  for (const row of summary.rows) {
    byTf.set(row.timeframe, row);
  }
  return HUD_TIMEFRAMES.map(({ timeframe, label }) => {
    const coreRow = byTf.get(timeframe);
    if (!coreRow) {
      return {
        timeframe,
        label,
        climate: "unknown",
        bftr: null,
        volRatio: null,
        volState: "unknown",
        maSpreadPct: null,
        driver: "unavailable",
      };
    }
    return {
      timeframe,
      label,
      climate: coreRow.climate,
      bftr: coreRow.bftr,
      volRatio: coreRow.volRatio,
      volState: coreRow.volState,
      maSpreadPct: coreRow.maSpreadPct,
      driver: coreRow.driver,
    };
  });
}

function getToneClass(climate: ClimateCode): string {
  switch (climate) {
    case "expansion":
      return "is-expansion";
    case "bullish":
      return "is-bullish";
    case "bearish":
      return "is-bearish";
    case "squeeze":
      return "is-squeeze";
    case "chop":
      return "is-chop";
    case "range":
      return "is-range";
    default:
      return "is-unknown";
  }
}

function formatFixedDecimalDisplay(value: DecimalStr | null): string {
  if (value === null || value === "") return "—";
  const num = Number(value);
  return Number.isFinite(num) ? num.toFixed(2) : "—";
}

function formatVolDetail(row: MultiTfClimateRow, copy: HudCopy): string {
  const stateText = copy.vol[row.volState];
  if (row.volRatio !== null) {
    const formatted = formatFixedDecimalDisplay(row.volRatio);
    return formatted === "—" ? stateText : `${stateText} (${formatted}x)`;
  }
  if (row.maSpreadPct !== null) {
    const formatted = formatFixedDecimalDisplay(row.maSpreadPct);
    if (formatted === "—") return stateText;
    const sign = !row.maSpreadPct.startsWith("-") ? "+" : "";
    return `${stateText} (${sign}${formatted}%)`;
  }
  return stateText;
}

/**
 * Collapsible frosted-glass multi-timeframe climate & flow driver HUD mounted
 * via React Portal into the active Vela chart cell below `PaneControls`.
 * Strictly renders `DeterministicCore`'s `climateSummary` projection with zero
 * local indicator/flow math.
 */
export function MultiTfClimateHudOverlay({
  gatewayClient,
  cell,
  cellId,
  instrumentId,
  instruments,
  locale,
  theme,
  cutoffTs = null,
  pluginConfigVersion = "default",
  climateSummary,
}: MultiTfClimateHudOverlayProps) {
  const copy = locale === "zh-CN" ? HUD_COPY_ZH : HUD_COPY_EN;
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [snapshot, setSnapshot] = useState<MultiTfClimateSnapshot | null>(null);
  const [, setLayoutTick] = useState(0);
  const rafRef = useRef<number | null>(null);

  const normalizedCutoff =
    typeof cutoffTs === "number" && Number.isFinite(cutoffTs) ? cutoffTs : null;
  const effectiveCellId = cellId ?? cell?.id ?? "";
  const { peer, activeIsSpot } = useMemo(
    () => resolvePairedCounterpartInstrument(instrumentId, instruments),
    [instrumentId, instruments],
  );
  const peerInstrumentId = peer?.instrumentId ?? "none";
  const pairedSpotId = activeIsSpot ? instrumentId : peerInstrumentId;
  const peerRef = useRef(peer);
  peerRef.current = peer;

  const scheduleBumpLayout = useCallback(() => {
    if (rafRef.current !== null || typeof requestAnimationFrame !== "function") {
      if (typeof requestAnimationFrame !== "function") {
        setLayoutTick((tick) => tick + 1);
      }
      return;
    }
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      setLayoutTick((tick) => tick + 1);
    });
  }, []);

  useEffect(() => {
    if (!cell) return;
    const chart = cell.chart as ChartWithMetricsAndEvents | undefined;
    const unsubs: Array<() => void> = [];
    if (typeof chart?.on === "function") {
      for (const evt of ["viewport:changed", "pane:changed", "market:changed", "data:loaded"]) {
        unsubs.push(chart.on(evt, scheduleBumpLayout));
      }
    }
    const host = cell.host;
    let resizeObserver: ResizeObserver | null = null;
    if (host && typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(scheduleBumpLayout);
      resizeObserver.observe(host);
    }
    return () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      for (const off of unsubs) off();
      resizeObserver?.disconnect();
    };
  }, [cell, scheduleBumpLayout]);

  const hasProvidedSummary = climateSummary !== undefined;

  useEffect(() => {
    if (hasProvidedSummary) {
      setLoading(false);
      return;
    }
    if (!instrumentId) {
      setSnapshot(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    let activeRequestId = 0;
    const cacheKey = buildCacheKey(
      instrumentId,
      normalizedCutoff,
      peerInstrumentId,
      pluginConfigVersion,
    );

    const runFetch = (forceRefresh: boolean) => {
      if (cancelled) return;
      if (!forceRefresh) {
        const cached = getCacheEntry(cacheKey, normalizedCutoff, Date.now());
        if (cached) {
          setSnapshot({ ...cached, cellId: effectiveCellId });
          setLoading(false);
          return;
        }
      }

      const reqId = (activeRequestId += 1);
      if (!forceRefresh) {
        setSnapshot(null);
      }
      setLoading(true);
      const currentPeer = peerRef.current;

      const loadSummary = async () => {
        if (typeof gatewayClient.computeChartState !== "function") {
          return { summary: null as ClimateSummaryProjection | null, hasFailure: true };
        }
        try {
          const chartState = await gatewayClient.computeChartState(
            instrumentId,
            "1h",
            normalizedCutoff ?? undefined,
            200,
            undefined,
            {
              includeClimate: true,
              ...(normalizedCutoff !== null ? { strictCutoff: true } : {}),
            },
          );
          const candidate = chartState?.climateSummary;
          const summary = candidate && (normalizedCutoff === null || (candidate.cutoffTs <= normalizedCutoff &&
            candidate.rows.every(row => row.asOfTs === null || row.asOfTs <= normalizedCutoff))) ? candidate : null;
          return { summary, hasFailure: summary === null };
        } catch {
          return { summary: null as ClimateSummaryProjection | null, hasFailure: true };
        }
      };

      void loadSummary()
        .then(({ summary, hasFailure }) => {
          if (cancelled || reqId !== activeRequestId) return;
          const nextSnapshot: MultiTfClimateSnapshot = {
            cellId: effectiveCellId,
            instrumentId,
            cutoffTs: normalizedCutoff,
            pairedSpotId,
            peerInstrumentId,
            pluginConfigVersion,
            fetchedAt: Date.now(),
            hasPairedSpot: summary
              ? Boolean(summary.pairedSpotInstrumentId)
              : Boolean(activeIsSpot || currentPeer),
            rows: mapClimateSummaryRows(summary),
          };
          if (!hasFailure) {
            setCacheEntry(cacheKey, nextSnapshot);
          } else {
            climateCache.delete(cacheKey);
          }
          setSnapshot(nextSnapshot);
          setLoading(false);
        })
        .catch(() => {
          if (cancelled || reqId !== activeRequestId) return;
          climateCache.delete(cacheKey);
          setSnapshot({
            cellId: effectiveCellId,
            instrumentId,
            cutoffTs: normalizedCutoff,
            pairedSpotId,
            peerInstrumentId,
            pluginConfigVersion,
            fetchedAt: Date.now(),
            hasPairedSpot: false,
            rows: buildEmptyRows(),
          });
          setLoading(false);
        });
    };

    runFetch(false);

    let refreshTimer: ReturnType<typeof setInterval> | null = null;
    if (normalizedCutoff === null) {
      refreshTimer = setInterval(() => {
        runFetch(true);
      }, LIVE_CACHE_TTL_MS);
    }

    return () => {
      cancelled = true;
      if (refreshTimer !== null) {
        clearInterval(refreshTimer);
      }
    };
  }, [
    activeIsSpot,
    effectiveCellId,
    gatewayClient,
    hasProvidedSummary,
    instrumentId,
    normalizedCutoff,
    pairedSpotId,
    peerInstrumentId,
    pluginConfigVersion,
  ]);

  const metrics = getMetrics(cell);
  const rightAxisWidth =
    typeof metrics?.rightAxisWidth === "number" &&
    Number.isFinite(metrics.rightAxisWidth) &&
    metrics.rightAxisWidth > 0
      ? Math.round(metrics.rightAxisWidth)
      : FALLBACK_RIGHT_AXIS_WIDTH_PX;
  const topPx = (metrics?.pricePaneTop ?? 0) + HUD_TOP_CLEARANCE_PX;

  const providedSnapshot = useMemo<MultiTfClimateSnapshot | null>(() => {
    if (!hasProvidedSummary) return null;
    return {
      cellId: effectiveCellId,
      instrumentId,
      cutoffTs: normalizedCutoff,
      pairedSpotId,
      peerInstrumentId,
      pluginConfigVersion,
      fetchedAt: 0,
      hasPairedSpot: climateSummary
        ? Boolean(climateSummary.pairedSpotInstrumentId)
        : false,
      rows: mapClimateSummaryRows(climateSummary),
    };
  }, [
    climateSummary,
    effectiveCellId,
    hasProvidedSummary,
    instrumentId,
    normalizedCutoff,
    pairedSpotId,
    peerInstrumentId,
    pluginConfigVersion,
  ]);

  const links = useContext(CanvasLinks);
  const isSnapshotMatching =
    snapshot !== null &&
    snapshot.cellId === effectiveCellId &&
    snapshot.instrumentId === instrumentId &&
    snapshot.cutoffTs === normalizedCutoff &&
    snapshot.pairedSpotId === pairedSpotId &&
    snapshot.peerInstrumentId === peerInstrumentId &&
    snapshot.pluginConfigVersion === pluginConfigVersion;
  const activeSnapshot = hasProvidedSummary
    ? providedSnapshot
    : isSnapshotMatching
      ? snapshot
      : null;
  const showLoading = !hasProvidedSummary && (loading || (Boolean(instrumentId) && !activeSnapshot));

  const emptyRows = useMemo(() => buildEmptyRows(), []);
  const rows = activeSnapshot?.rows ?? emptyRows;
  const primaryTone =
    rows.find((row) => row.climate !== "unknown")?.climate ?? "unknown";

  const content = (
    <div
      className={`multi-tf-climate-hud theme-${theme}${expanded ? " is-expanded" : ""}`}
      data-testid="multi-tf-climate-hud"
      data-vela-screenshot="over"
      aria-label={copy.ariaLabel}
      style={{
        maxWidth: "min(360px, calc(100% - " + (rightAxisWidth + HUD_RIGHT_MARGIN_PX + 48) + "px))",
        top: String(topPx) + "px",
        right: `${rightAxisWidth + HUD_RIGHT_MARGIN_PX}px`,
      }}
    >
      <button
        type="button"
        className="multi-tf-hud-pill"
        data-testid="multi-tf-climate-hud-toggle"
        aria-expanded={expanded}
        title={expanded ? copy.collapseTitle : copy.expandTitle}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span
          className={`multi-tf-hud-dot ${getToneClass(primaryTone)}`}
          aria-hidden="true"
        />
        <span className="multi-tf-hud-summary">
          {rows.map((row, index) => (
            <span key={row.timeframe} className="multi-tf-hud-summary-item">
              {index > 0 && <span className="multi-tf-hud-sep">·</span>}
              <span className="multi-tf-hud-tf">{row.label}</span>{" "}
              <span className={`multi-tf-hud-climate-inline ${getToneClass(row.climate)}`}>
                {copy.climate[row.climate]}
              </span>
            </span>
          ))}
        </span>
        {showLoading && <span className="multi-tf-hud-loading" aria-hidden="true">…</span>}
        <span className="multi-tf-hud-caret" aria-hidden="true">
          {expanded ? "▴" : "▾"}
        </span>
      </button>

      {expanded && (
        <div
          className="multi-tf-hud-panel"
          data-testid="multi-tf-climate-hud-matrix"
          role="region"
          aria-label={copy.matrixTitle}
        >
          <div className="multi-tf-hud-panel-header">
            <span className="multi-tf-hud-panel-title">{copy.matrixTitle}</span>
            {normalizedCutoff !== null && (
              <span className="multi-tf-hud-replay-tag">{copy.replayTag}</span>
            )}
          </div>
          <table className="multi-tf-hud-table">
            <thead>
              <tr>
                <th>{copy.colTf}</th>
                <th>{copy.colClimate}</th>
                <th>{copy.colBftr}</th>
                <th>{copy.colVol}</th>
                <th>{copy.colDriver}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.timeframe} data-testid={`multi-tf-hud-row-${row.label}`}>
                  <td className="multi-tf-hud-cell-tf">{row.label}</td>
                  <td>
                    <span className={`multi-tf-hud-badge ${getToneClass(row.climate)}`}>
                      {copy.climate[row.climate]}
                    </span>
                  </td>
                  <td className="mono-small">{formatFixedDecimalDisplay(row.bftr)}</td>
                  <td className="multi-tf-hud-cell-vol">{formatVolDetail(row, copy)}</td>
                  <td
                    className={`multi-tf-hud-cell-driver is-${row.driver}`}
                    data-testid={`multi-tf-hud-driver-${row.label}`}
                  >
                    {copy.driver[row.driver]}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {activeSnapshot && links?.climate && links.instrumentId === instrumentId && (
            <button className="brief-review" onClick={() => links.climate?.(rows.map(row =>
              [row.label, copy.climate[row.climate], copy.driver[row.driver], "BFTR", formatFixedDecimalDisplay(row.bftr)].join(" ")
            ).join(" · "))}>⚡ {canvasCopy[locale].climate}</button>
          )}
          {!showLoading && activeSnapshot && !activeSnapshot.hasPairedSpot && (
            <div className="multi-tf-hud-note">{copy.noSpotHint}</div>
          )}
        </div>
      )}
    </div>
  );

  if (!cell) return null;
  return cell.host ? createPortal(content, cell.host) : content;
}
