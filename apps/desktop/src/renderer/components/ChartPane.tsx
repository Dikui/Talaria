import { useEffect, useRef, useState } from "react";
import { MAX_PINNED_COLLECTORS, type Timeframe } from "@talaria/types";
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

function formatSignedDecimal(raw: string | undefined, decimals = 4): string {
  if (!raw) return "—";
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  return `${num >= 0 ? "+" : ""}${num.toFixed(decimals)}`;
}

function formatUtcMinuteLabel(ts: number): string {
  return `${new Date(ts).toISOString().slice(5, 16).replace("T", " ")}Z`;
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
    latestOrderBook,
    recentLiquidations,
    microstructureCoverage,
    pinnedCollectors,
    togglePinnedCollector,
    feedStatuses,
    wsStatus,
    localDatasets,
    downloadJobs,
    syncLocalDatasets,
    filteredOverlays,
    theme,
    locale,
    messages: t,
    loading,
  } = useWorkbench();

  const venueDesc = venues.find((v) => v.venue === activeVenue);
  const shortVenueLabel =
    venueDesc?.shortName ?? (activeVenue === "okx" ? "OKX" : "Binance");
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
  const [pinnedListOpen, setPinnedListOpen] = useState(false);
  const [coverageOpen, setCoverageOpen] = useState(false);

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

  const isPinned = pinnedCollectors.includes(instrumentId);
  let longLiqTotal = 0;
  let shortLiqTotal = 0;
  for (const liq of recentLiquidations) {
    const notional = Number(liq.notional);
    if (!Number.isFinite(notional)) continue;
    if (liq.side === "long") longLiqTotal += notional;
    else shortLiqTotal += notional;
  }
  const recentLiqText =
    recentLiquidations.length === 0
      ? t.microNone
      : t.microLiqLongShort(
          `$${formatCompactValue(String(longLiqTotal))}`,
          `$${formatCompactValue(String(shortLiqTotal))}`,
          recentLiquidations.length,
        );

  const earliestMicroCandidates = [
    microstructureCoverage?.earliestLiquidationTs,
    microstructureCoverage?.earliestOrderBookTs,
  ].filter((v): v is number => typeof v === "number");
  const earliestMicroTs =
    earliestMicroCandidates.length > 0 ? Math.min(...earliestMicroCandidates) : undefined;
  const hasMicroHistory = earliestMicroTs !== undefined;
  const hasPartialCoverageGap =
    hasMicroHistory && bars.length > 0 && bars[0]!.tsEvent < earliestMicroTs;
  const earliestMicroLabel = hasMicroHistory ? formatUtcMinuteLabel(earliestMicroTs) : "";
  const coverageBadgeText = hasMicroHistory
    ? t.coverageCollectedBadge(earliestMicroLabel, hasPartialCoverageGap)
    : t.coverageEmptyBadge;
  const coverageTooltip = hasMicroHistory
    ? t.coverageCollectedTooltip(
        new Date(earliestMicroTs).toISOString(),
        microstructureCoverage?.liquidationNote ?? "",
        microstructureCoverage?.orderBookNote ?? "",
      )
    : microstructureCoverage
      ? `${t.coverageEmptyTooltip}\n${microstructureCoverage.liquidationNote}\n${microstructureCoverage.orderBookNote}`
      : t.coverageEmptyTooltip;

  const matchingDataset = localDatasets.find((ds) => ds.instrumentId === instrumentId);
  const tfSummary = matchingDataset?.timeframes.find((tf) => tf.timeframe === timeframe);
  const gapCount = tfSummary?.gapWindows.length ?? 0;
  const hasBarGap = gapCount > 0;
  const isIncrementalSyncing = downloadJobs.some(
    (job) =>
      job.instrumentId === instrumentId &&
      job.rangePreset === "incremental" &&
      job.timeframes.includes(timeframe) &&
      (job.state === "QUEUED" || job.state === "RUNNING"),
  );
  const showContinuityBadge = hasBarGap || isIncrementalSyncing;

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
          {showContinuityBadge && (
            <button
              type="button"
              className={`bar-continuity-badge ${isIncrementalSyncing ? "is-syncing" : "has-gap"}`}
              data-testid="bar-continuity-badge"
              disabled={isIncrementalSyncing}
              title={isIncrementalSyncing ? t.chartGapSyncingBadge : t.chartGapTooltip(gapCount)}
              onClick={() => {
                if (hasBarGap && !isIncrementalSyncing) {
                  void syncLocalDatasets?.(instrumentId).catch(() => {});
                }
              }}
            >
              {isIncrementalSyncing ? t.chartGapSyncingBadge : t.chartGapDetectedBadge}
            </button>
          )}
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
          <span className="deriv-metric">
            <span className="deriv-label">{t.microBbo}</span>
            <span className="deriv-value">
              {latestOrderBook
                ? `${latestOrderBook.bestBid} / ${latestOrderBook.bestAsk}`
                : "—"}
            </span>
          </span>
          <span className="deriv-metric">
            <span className="deriv-label">{t.microSpread}</span>
            <span className="deriv-value">
              {latestOrderBook ? `${latestOrderBook.spreadBps} bps` : "—"}
            </span>
          </span>
          <span className="deriv-metric">
            <span className="deriv-label">{t.microObi05}</span>
            <span className="deriv-value">{formatSignedDecimal(latestOrderBook?.obi05Pct)}</span>
          </span>
          <span className="deriv-metric">
            <span className="deriv-label">{t.microWalls}</span>
            <span className="deriv-value">
              {latestOrderBook
                ? `${t.microBidWallShort} ${latestOrderBook.bidWallPrice} ($${formatCompactValue(latestOrderBook.bidWallNotional)}) · ${t.microAskWallShort} ${latestOrderBook.askWallPrice} ($${formatCompactValue(latestOrderBook.askWallNotional)})`
                : "—"}
            </span>
          </span>
          <span className="deriv-metric">
            <span className="deriv-label">{t.microRecentLiqs}</span>
            <span className="deriv-value">{recentLiqText}</span>
          </span>
          <span className="deriv-actions">
            <button
              type="button"
              className={`pin-collector-btn ${isPinned ? "is-pinned" : ""}`}
              data-testid="pin-collector-btn"
              title={t.pinCollectorTitle}
              aria-pressed={isPinned}
              onClick={() => void togglePinnedCollector(instrumentId)}
            >
              {t.pinCollectorBtn(isPinned, pinnedCollectors.length, MAX_PINNED_COLLECTORS)}
            </button>
            {pinnedCollectors.length > 0 && (
              <button
                type="button"
                className="pin-list-toggle-btn"
                data-testid="pinned-list-toggle"
                title={t.pinnedListToggleTitle}
                aria-expanded={pinnedListOpen}
                onClick={() => {
                  setPinnedListOpen((v) => !v);
                  setCoverageOpen(false);
                }}
              >
                {pinnedListOpen ? "▲" : "▾"}
              </button>
            )}
            <button
              type="button"
              className={`micro-coverage-badge ${hasMicroHistory ? (hasPartialCoverageGap ? "has-gap" : "has-history") : "is-empty"}`}
              data-testid="microstructure-coverage-badge"
              title={coverageTooltip}
              aria-expanded={coverageOpen}
              onClick={() => {
                setCoverageOpen((v) => !v);
                setPinnedListOpen(false);
              }}
            >
              {coverageBadgeText}
            </button>
          </span>
        </div>
      )}
      {contractType === "perpetual" && pinnedListOpen && pinnedCollectors.length > 0 && (
        <div className="micro-popover-bar" data-testid="pinned-collectors-popover">
          <span className="micro-popover-title">{t.pinnedListHeading}:</span>
          <span className="micro-popover-chips">
            {pinnedCollectors.map((id) => (
              <span className="pinned-chip" key={id}>
                <span>{id}</span>
                <button
                  type="button"
                  className="pinned-chip-remove"
                  aria-label={t.unpinInstrumentAria(id)}
                  onClick={() => void togglePinnedCollector(id)}
                >
                  ×
                </button>
              </span>
            ))}
          </span>
        </div>
      )}
      {contractType === "perpetual" && coverageOpen && (
        <div className="micro-popover-bar micro-coverage-details" data-testid="microstructure-coverage-popover">
          {hasPartialCoverageGap && <div className="coverage-gap-warn">{t.coverageGapWarning}</div>}
          {!hasMicroHistory && <div>{t.coverageEmptyTooltip}</div>}
          {microstructureCoverage && (
            <div className="coverage-notes">
              <div>{microstructureCoverage.liquidationNote}</div>
              <div>{microstructureCoverage.orderBookNote}</div>
            </div>
          )}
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
