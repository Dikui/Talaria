import { useEffect, useRef } from "react";
import { ChartSurfaceAdapter } from "../../chart/ChartSurfaceAdapter.js";
import { useWorkbench } from "../context/WorkbenchContext.js";

export function ChartPane() {
  const {
    instrumentId,
    timeframe,
    bars,
    seriesByPlugin,
    filteredOverlays,
    theme,
    loading,
  } = useWorkbench();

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
    });
  }, [instrumentId, timeframe, bars, seriesByPlugin, filteredOverlays, theme]);

  const latestBar = bars[bars.length - 1];

  return (
    <div className="panel-body chart-panel" data-testid="panel-chart">
      <div className="chart-subbar">
        <span className="chart-instrument-badge">
          {instrumentId} · {timeframe}
        </span>
        {latestBar ? (
          <span className="chart-ohlc-readout">
            O {latestBar.open} · H {latestBar.high} · L {latestBar.low} · C {latestBar.close}
          </span>
        ) : (
          <span className="chart-ohlc-readout">
            {loading ? "Loading market bars..." : "No bars loaded"}
          </span>
        )}
      </div>
      <div className="chart-surface-container" ref={containerRef} />
    </div>
  );
}
