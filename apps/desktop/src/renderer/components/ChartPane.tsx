import { useEffect, useRef } from "react";
import type { Timeframe } from "@talaria/types";
import { ChartSurfaceAdapter } from "../../chart/ChartSurfaceAdapter.js";
import { useWorkbench } from "../context/WorkbenchContext.js";

const TIMEFRAME_GROUPS: ReadonlyArray<readonly Timeframe[]> = [
  ["1m", "3m", "5m", "15m", "30m"],
  ["1h", "2h", "4h", "6h", "8h", "12h"],
  ["1d", "3d", "1w", "1M"],
];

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
    filteredOverlays,
    theme,
    locale,
    messages: t,
    loading,
  } = useWorkbench();

  const venueDesc = venues.find((v) => v.venue === activeVenue);
  const shortVenueLabel = venueDesc
    ? locale === "zh-CN"
      ? venueDesc.shortNameZh
      : venueDesc.shortNameEn
    : locale === "zh-CN"
      ? "币安"
      : "Binance";
  const contractType =
    activeInstrument?.contractType ?? (instrumentId.endsWith("-SPOT") ? "spot" : "perpetual");
  const pairLabel = activeInstrument
    ? `${activeInstrument.baseAsset}/${activeInstrument.quoteAsset}`
    : instrumentId.replace(/-(?:PERP|SPOT)$/i, "").replace("-", "/");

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
      overlays: filteredOverlays,
      theme,
      locale,
    });
  }, [instrumentId, timeframe, bars, seriesByPlugin, filteredOverlays, theme, locale]);

  const latestBar = bars[bars.length - 1];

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
