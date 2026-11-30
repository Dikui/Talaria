import { useEffect, useRef } from "react";
import type { Timeframe } from "@talaria/types";
import { ChartSurfaceAdapter } from "../../chart/ChartSurfaceAdapter.js";
import { useWorkbench } from "../context/WorkbenchContext.js";

const TIMEFRAME_GROUPS: ReadonlyArray<readonly Timeframe[]> = [
  ["1m", "3m", "5m", "15m", "30m"],
  ["1h", "2h", "4h", "6h", "8h", "12h"],
  ["1d", "3d", "1w", "1M"],
];

function formatFundingPct(raw: string | undefined): string {
  if (!raw) return "—";
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  const pct = num * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(4)}%`;
}

function formatBasisBps(raw: string | undefined): string {
  if (!raw) return "—";
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  const bps = num * 10_000;
  return `${bps >= 0 ? "+" : ""}${bps.toFixed(1)} bps`;
}

function formatCompactValue(raw: string | undefined): string {
  if (!raw) return "—";
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  if (Math.abs(num) >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
  if (Math.abs(num) >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (Math.abs(num) >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return num.toFixed(2);
}

export function ChartPane() {
  const {
    instrumentId,
    activeInstrument,
    activeVenue,
    venues,
    timeframe,
    setTimeframe,
    bars,
    seriesByPlugin,
    seriesMetaByPlugin,
    latestDerivatives,
    feedStatuses,
    wsStatus,
    filteredOverlays,
    theme,
    locale,
    messages: t,
    loading,
  } = useWorkbench();

  const venueDesc = venues.find((v) => v.venue === activeVenue);
  const shortVenueLabel = venueDesc?.shortName ?? (activeVenue === "okx" ? "OKX" : "Binance");
  const contractType =
    activeInstrument?.contractType ?? (instrumentId.endsWith("-SPOT") ? "spot" : "perpetual");
  const pairLabel = activeInstrument
    ? `${activeInstrument.baseAsset}/${activeInstrument.quoteAsset}`
    : instrumentId
        .replace(/^[A-Z0-9_]+:/i, "")
        .replace(/-(?:PERP|SPOT)$/i, "")
        .replace("-", "/");

  const containerRef = useRef<HTMLDivElement | null>(null);
  const adapterRef = useRef<ChartSurfaceAdapter | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const adapter = new ChartSurfaceAdapter(el, {
      instrumentId,
      timeframe,
      bars,
      seriesByPlugin,
      seriesMetaByPlugin,
      overlays: filteredOverlays,
      theme,
      locale,
    });
    adapterRef.current = adapter;

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => adapter.resize())
        : null;
    observer?.observe(el);

    return () => {
      observer?.disconnect();
      adapter.destroy();
      adapterRef.current = null;
    };
  }, []);

  useEffect(() => {
    adapterRef.current?.update({
      instrumentId,
      timeframe,
      bars,
      seriesByPlugin,
      seriesMetaByPlugin,
      overlays: filteredOverlays,
      theme,
      locale,
    });
  }, [
    instrumentId,
    timeframe,
    bars,
    seriesByPlugin,
    seriesMetaByPlugin,
    filteredOverlays,
    theme,
    locale,
  ]);

  const latestBar = bars[bars.length - 1];
  const matchedFeed =
    feedStatuses.find((s) => s.instrumentId === instrumentId && s.timeframe === timeframe) ??
    feedStatuses.find((s) => s.instrumentId === instrumentId);
  const effectiveFeedMode =
    matchedFeed?.mode ?? (wsStatus === "connected" ? "LIVE" : "OFFLINE");

  const markRec = latestDerivatives.mark_price;
  const indexRec = latestDerivatives.index_price;
  const premiumRec = latestDerivatives.premium_index;
  const fundingRec = latestDerivatives.funding_rate;
  const oiRec = latestDerivatives.open_interest;
  const oiUsdRec = latestDerivatives.open_interest_value;
  const topLsRec =
    latestDerivatives.top_long_short_position_ratio ?? latestDerivatives.global_long_short_ratio;

  return (
    <div className="panel-body chart-panel" data-testid="panel-chart">
      <div className="chart-subbar">
        <span className="chart-instrument-badge" title={instrumentId}>
          <span className="chart-venue-tag">{shortVenueLabel}</span>
          <span className={`contract-badge contract-${contractType}`}>
            {t.contractTypes[contractType]}
          </span>
          <span>
            {pairLabel} · {timeframe}
          </span>
          <span
            className={`feed-status-badge feed-${effectiveFeedMode.toLowerCase()}`}
            data-testid="feed-status-badge"
          >
            {t.feedStatus[effectiveFeedMode]}
          </span>
        </span>
        {latestBar ? (
          <span className="chart-ohlc-readout">
            {t.ohlc.open} {latestBar.open} · {t.ohlc.high} {latestBar.high} · {t.ohlc.low}{" "}
            {latestBar.low} · {t.ohlc.close} {latestBar.close}
          </span>
        ) : (
          <span className="chart-ohlc-readout">
            {loading ? t.loadingBars : t.noBars}
          </span>
        )}
      </div>
      {contractType === "perpetual" && (
        <div className="derivatives-strip" data-testid="derivatives-strip">
          <span className="deriv-metric">
            <span className="deriv-label">{t.derivMark}</span>
            <span className="deriv-value">{markRec?.value ?? "—"}</span>
          </span>
          <span className="deriv-metric">
            <span className="deriv-label">{t.derivIndex}</span>
            <span className="deriv-value">{indexRec?.value ?? "—"}</span>
          </span>
          <span className="deriv-metric">
            <span className="deriv-label">{t.derivBasis}</span>
            <span className="deriv-value">{formatBasisBps(premiumRec?.value)}</span>
          </span>
          <span className="deriv-metric">
            <span className="deriv-label">{t.derivFunding}</span>
            <span className="deriv-value">
              {formatFundingPct(fundingRec?.value)}
              {fundingRec?.fundingIntervalHours ? ` · ${fundingRec.fundingIntervalHours}h` : ""}
            </span>
          </span>
          <span className="deriv-metric">
            <span className="deriv-label">{t.derivOi}</span>
            <span className="deriv-value">
              {formatCompactValue(oiRec?.value)}
              {oiUsdRec ? ` ($${formatCompactValue(oiUsdRec.value)})` : ""}
            </span>
          </span>
          <span className="deriv-metric">
            <span className="deriv-label">{t.derivTopLs}</span>
            <span className="deriv-value">{topLsRec?.value ?? "—"}</span>
          </span>
        </div>
      )}
      <div
        className="chart-timeframe-bar"
        data-testid="chart-timeframe-bar"
        role="group"
        aria-label={t.chartTimeframesAria}
      >
        {TIMEFRAME_GROUPS.map((group, groupIndex) => (
          <span className="chart-tf-cluster" key={group[0]}>
            {groupIndex > 0 && <span className="chart-tf-divider" aria-hidden="true" />}
            {group.map((tf) => (
              <button
                key={tf}
                type="button"
                className={`chart-tf-btn ${timeframe === tf ? "is-active" : ""}`}
                aria-pressed={timeframe === tf}
                title={t.timeframeTooltip(tf)}
                onClick={() => setTimeframe(tf)}
              >
                {tf}
              </button>
            ))}
          </span>
        ))}
      </div>
      <div className="chart-surface-container" ref={containerRef} />
    </div>
  );
}
