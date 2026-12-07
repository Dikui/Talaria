import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Camera, Pin, X } from "lucide-react";
import {
  MAX_PINNED_COLLECTORS,
  type BarRecord,
  type ChartOverlay,
  type ChartOverlayGeometry,
  type FeedConnectionMode,
  type Timeframe,
} from "@talaria/types";
import {
  ChartSurfaceAdapter,
  type ChartPriceScaleMode,
} from "../../chart/ChartSurfaceAdapter.js";
import type {
  CreateCanvasOverlayInput,
  DrawingBridgeCallbacks,
} from "../../chart/drawing-bridge.js";
import { type ChartPaneBinding, useWorkbench } from "../context/WorkbenchContext.js";
import {
  alignDerivativesToBar,
  buildDerivativeIndex,
  ensureSortedBars,
  expectedBarCloseTs,
  formatOpenInterestReadout,
  resolveBarLiquidations,
  resolveBarOrderBookSummary,
  resolveBasisRatioRaw,
  resolveHoveredBar,
} from "../lib/chart-telemetry.js";
import {
  formatBasisBps,
  formatCompactValue,
  formatDisplayPrice,
  formatFundingPct,
  formatRatioValue,
  formatSignedDecimal,
  formatUtcMinuteLabel,
} from "../lib/format.js";
import {
  MARKET_DATA_SUBPANE_KEYS,
  buildEffectiveChartSeries,
  isMarketDataSubpaneAvailable,
  type MarketDataSubpaneKey,
} from "../lib/market-data-subpanes.js";

const TIMEFRAME_GROUPS: ReadonlyArray<readonly Timeframe[]> = [
  ["1m", "3m", "5m", "15m", "30m"],
  ["1h", "2h", "4h", "6h", "8h", "12h"],
  ["1d", "3d", "1w", "1M"],
];

const FIXED_TIMEFRAME_MS: Readonly<Record<Exclude<Timeframe, "1M">, number>> = {
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "2h": 7_200_000,
  "4h": 14_400_000,
  "6h": 21_600_000,
  "8h": 28_800_000,
  "12h": 43_200_000,
  "1d": 86_400_000,
  "3d": 259_200_000,
  "1w": 604_800_000,
};

function countRenderedBarGaps(bars: readonly BarRecord[], timeframe: Timeframe): number {
  if (bars.length <= 1) {
    return 0;
  }
  const sorted = [...bars].sort((a, b) => a.tsEvent - b.tsEvent);
  let gaps = 0;
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const prev = sorted[i]!;
    const next = sorted[i + 1]!;
    if (next.tsEvent === prev.tsEvent) {
      continue;
    }
    const prevClose = expectedBarCloseTs(prev.tsEvent, timeframe);
    if (next.tsEvent > prevClose) {
      gaps += 1;
    }
  }
  return gaps;
}

export function countTrailingMissingClosedBars(
  latestBar: BarRecord | undefined,
  timeframe: Timeframe,
  nowTs: number,
  graceMs = 15_000,
): number {
  if (!latestBar || !Number.isFinite(nowTs)) {
    return 0;
  }
  const effectiveNow = nowTs - graceMs;
  const firstMissingOpenTs = expectedBarCloseTs(latestBar.tsEvent, timeframe);
  if (timeframe === "1M") {
    let missing = 0;
    let cursor = firstMissingOpenTs;
    while (missing < 1200) {
      const closeTs = expectedBarCloseTs(cursor, "1M");
      if (closeTs > effectiveNow) {
        break;
      }
      missing += 1;
      cursor = closeTs;
    }
    return missing;
  }
  const tfMs = FIXED_TIMEFRAME_MS[timeframe];
  if (effectiveNow < firstMissingOpenTs + tfMs) {
    return 0;
  }
  return Math.floor((effectiveNow - firstMissingOpenTs) / tfMs);
}

export interface ChartPaneProps {
  readonly pane?: ChartPaneBinding;
  readonly onRegisterResize?: (resize: () => void) => () => void;
}

export function ChartPane({ pane, onRegisterResize }: ChartPaneProps = {}) {
  const ctx = useWorkbench();
  const {
    venues,
    instruments,
    pinnedCollectors,
    togglePinnedCollector,
    feedStatuses,
    wsStatus,
    localDatasets,
    downloadJobs,
    syncLocalDatasets,
    refreshAll,
    openDownloadsModal,
    venueCapabilities,
    theme,
    locale,
    messages: t,
  } = ctx;

  const instrumentId = pane?.instrumentId ?? ctx.focusedReplay?.snapshot.instrumentId ?? ctx.instrumentId;
  const timeframe = pane?.timeframe ?? ctx.focusedReplay?.snapshot.timeframe ?? ctx.timeframe;
  const setTimeframe = pane?.onSetTimeframe ?? ctx.setTimeframe;
  const replay = pane ? (pane.replay ?? null) : (ctx.focusedReplay ?? null);
  const isReplay = replay !== null;
  const onExitReplay = pane?.onExitReplay ?? ctx.exitSnapshotReplay;
  const bars = pane?.bars ?? ctx.bars;
  const seriesByPlugin = pane?.seriesByPlugin ?? ctx.seriesByPlugin;
  const seriesMetaByPlugin = pane?.seriesMetaByPlugin ?? ctx.seriesMetaByPlugin;
  const latestDerivatives = pane?.latestDerivatives ?? ctx.latestDerivatives;
  const paneDerivatives = pane?.derivatives ?? ctx.derivatives ?? [];
  const paneOrderBookSummaries = pane?.orderBookSummaries ?? ctx.orderBookSummaries ?? [];
  const paneLiquidations = pane?.liquidations ?? ctx.liquidations ?? [];
  const filteredOverlays = pane?.filteredOverlays ?? ctx.filteredOverlays;
  const selectedOverlayIds = pane?.selectedOverlayIds ?? ctx.selectedOverlayIds;
  const loading = pane?.loading ?? ctx.loading;
  const loadingMoreHistory = pane?.loadingMoreHistory ?? ctx.loadingMoreHistory ?? false;
  const hasMoreHistory = pane?.hasMoreHistory ?? ctx.hasMoreHistory ?? true;
  const loadedMarket = pane?.loadedMarket ?? ctx.loadedMarket;
  const loadMoreHistory = pane?.onLoadMoreHistory ?? ctx.loadMoreHistory;
  const freezingSnapshot = pane?.freezingSnapshot ?? ctx.freezingSnapshot ?? false;
  const onFreezeSnapshot = pane?.onFreezeSnapshot ?? ctx.freezeCurrentSnapshot;
  const onRefreshPane = pane?.onRefreshPane ?? refreshAll;
  const isFocused = pane?.isFocused ?? true;
  const isMultiPane = pane?.isMultiPane ?? false;
  const isFocusedInstrument = !isReplay && instrumentId === ctx.instrumentId;
  const latestOrderBook = isFocusedInstrument ? ctx.latestOrderBook : null;
  const recentLiquidations = isFocusedInstrument ? ctx.recentLiquidations : [];
  const microstructureCoverage = isFocusedInstrument ? ctx.microstructureCoverage : null;
  const paneInstrument = instruments.find((i) => i.instrumentId === instrumentId) ?? null;

  const surfaceInstrumentId = loadedMarket?.instrumentId ?? instrumentId;
  const surfaceTimeframe = loadedMarket?.timeframe ?? timeframe;

  const contractType =
    paneInstrument?.contractType ?? (instrumentId.endsWith("-SPOT") ? "spot" : "perpetual");
  const priceScale = paneInstrument?.priceScale;
  const paneVenue =
    paneInstrument?.venue ??
    (instrumentId.includes(":") ? instrumentId.split(":")[0]!.toLowerCase() : "binance");
  const paneVenueShortLabel =
    venues.find((v) => v.venue === paneVenue)?.shortName ??
    (paneVenue === "okx" ? "OKX" : "Binance");
  const panePairLabel = paneInstrument
    ? `${paneInstrument.baseAsset}/${paneInstrument.quoteAsset}`
    : instrumentId
        .replace(/^[A-Z0-9_]+:/i, "")
        .replace(/-(?:PERP|SPOT)$/i, "")
        .replace("-", "/");
  const headerPrice = formatDisplayPrice(
    latestDerivatives.mark_price?.value ?? bars[bars.length - 1]?.close,
    priceScale,
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const adapterRef = useRef<ChartSurfaceAdapter | null>(null);
  const paneId = pane?.paneId ?? "mobile-chart";
  const latestMarketRef = useRef({
    instrumentId: surfaceInstrumentId,
    timeframe: surfaceTimeframe,
  });
  latestMarketRef.current = {
    instrumentId: surfaceInstrumentId,
    timeframe: surfaceTimeframe,
  };
  const handleNeedOlderBarsRef = useRef<(oldestTs: number) => void>(() => {});
  handleNeedOlderBarsRef.current = (oldestTs: number) => {
    if (!loading && !isReplay) {
      void loadMoreHistory?.(oldestTs);
    }
  };
  const onNeedOlderBars = useCallback((oldestTs: number) => {
    handleNeedOlderBarsRef.current(oldestTs);
  }, []);

  const createOverlayRef = useRef(pane?.onCreateCanvasOverlay);
  createOverlayRef.current = pane?.onCreateCanvasOverlay;
  const editOverlayRef = useRef(pane?.onEditOverlayGeometry);
  editOverlayRef.current = pane?.onEditOverlayGeometry;
  const deactivateOverlayRef = useRef(pane?.onDeactivateCanvasOverlay);
  deactivateOverlayRef.current = pane?.onDeactivateCanvasOverlay;
  const restoreOverlayRef = useRef(pane?.onRestoreCanvasOverlay);
  restoreOverlayRef.current = pane?.onRestoreCanvasOverlay;
  const protectedDeleteBlockedRef = useRef(pane?.onProtectedDeleteBlocked);
  protectedDeleteBlockedRef.current = pane?.onProtectedDeleteBlocked;
  const selectionChangedRef = useRef(pane?.onSelectionChanged);
  selectionChangedRef.current = pane?.onSelectionChanged;
  const drawingCallbacks = useMemo<DrawingBridgeCallbacks>(
    () => ({
      onCreateOverlay: (input: CreateCanvasOverlayInput) =>
        createOverlayRef.current?.(input),
      onEditOverlayGeometry: (
        overlayId: string,
        geometry: ChartOverlayGeometry,
        title?: string,
      ) => editOverlayRef.current?.(overlayId, geometry, title),
      onDeactivateOverlay: (overlayId: string) =>
        deactivateOverlayRef.current?.(overlayId),
      onRestoreOverlay: (overlay: ChartOverlay) =>
        restoreOverlayRef.current?.(overlay),
      onProtectedDeleteBlocked: (overlay: ChartOverlay) =>
        protectedDeleteBlockedRef.current?.(overlay),
      onSelectionChanged: (overlayIds: readonly string[]) => {
        if (selectionChangedRef.current) {
          selectionChangedRef.current(overlayIds);
        } else {
          ctx.selectOverlay?.(overlayIds[0] ?? null);
        }
      },
    }),
    [ctx.selectOverlay],
  );

  const [localPriceScaleMode, setLocalPriceScaleMode] = useState<ChartPriceScaleMode>("linear");
  const priceScaleMode: ChartPriceScaleMode = pane?.priceScaleMode ?? localPriceScaleMode;
  const setPriceScaleMode = useCallback(
    (nextMode: ChartPriceScaleMode) => {
      if (pane?.onSetPriceScaleMode) {
        pane.onSetPriceScaleMode(nextMode);
      } else {
        setLocalPriceScaleMode(nextMode);
      }
    },
    [pane],
  );
  const setPriceScaleModeRef = useRef(setPriceScaleMode);
  setPriceScaleModeRef.current = setPriceScaleMode;

  const [localShowVolume, setLocalShowVolume] = useState<boolean>(true);
  const showVolume: boolean = pane?.showVolume ?? localShowVolume;
  const setShowVolume = useCallback(
    (visible: boolean) => {
      if (pane?.onSetShowVolume) {
        pane.onSetShowVolume(visible);
      } else {
        setLocalShowVolume(visible);
      }
    },
    [pane],
  );
  const setShowVolumeRef = useRef(setShowVolume);
  setShowVolumeRef.current = setShowVolume;

  const [pinnedListOpen, setPinnedListOpen] = useState(false);
  const [coverageOpen, setCoverageOpen] = useState(false);
  const [marketDataOpen, setMarketDataOpen] = useState(false);
  const [localMarketDataSubpanes, setLocalMarketDataSubpanes] = useState<
    readonly MarketDataSubpaneKey[]
  >([]);
  const marketDataSubpanes = pane?.marketDataSubpanes ?? localMarketDataSubpanes;
  const toggleMarketDataSubpane = useCallback(
    (key: MarketDataSubpaneKey) => {
      if (pane?.onToggleMarketDataSubpane) {
        pane.onToggleMarketDataSubpane(key);
      } else {
        setLocalMarketDataSubpanes((prev) =>
          prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
        );
      }
    },
    [pane],
  );
  const clearMarketDataSubpanes = useCallback(() => {
    if (pane?.onClearMarketDataSubpanes) {
      pane.onClearMarketDataSubpanes();
    } else {
      setLocalMarketDataSubpanes([]);
    }
  }, [pane]);
  const activeApplicableMarketDataCount = useMemo(
    () =>
      marketDataSubpanes.filter((key) => isMarketDataSubpaneAvailable(key, contractType)).length,
    [contractType, marketDataSubpanes],
  );
  const effectiveSeries = useMemo(
    () =>
      buildEffectiveChartSeries({
        bars,
        timeframe: surfaceTimeframe,
        contractType,
        pluginSeriesByPlugin: seriesByPlugin,
        pluginSeriesMetaByPlugin: seriesMetaByPlugin,
        enabledSubpanes: marketDataSubpanes,
        derivatives: paneDerivatives,
        liquidations: paneLiquidations,
        orderBookSummaries: paneOrderBookSummaries,
      }),
    [
      bars,
      surfaceTimeframe,
      contractType,
      seriesByPlugin,
      seriesMetaByPlugin,
      marketDataSubpanes,
      paneDerivatives,
      paneLiquidations,
      paneOrderBookSummaries,
    ],
  );
  const [localCrosshairTime, setLocalCrosshairTime] = useState<number | null>(null);
  const [externalCrosshairTime, setExternalCrosshairTime] = useState<number | null>(null);
  const activeCrosshairTime = localCrosshairTime ?? externalCrosshairTime;
  const [nowTs, setNowTs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNowTs(Date.now());
    }, 10_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const adapter = new ChartSurfaceAdapter(el, {
      instrumentId: surfaceInstrumentId,
      timeframe: surfaceTimeframe,
      bars,
      seriesByPlugin: effectiveSeries.seriesByPlugin,
      seriesMetaByPlugin: effectiveSeries.seriesMetaByPlugin,
      overlays: filteredOverlays,
      selectedOverlayIds,
      theme,
      priceScaleMode,
      showVolume,
      locale,
      priceTick: paneInstrument?.priceTick,
      priceScale: paneInstrument?.priceScale,
      drawingCallbacks,
      onNeedOlderBars,
      readOnly: isReplay,
    });
    adapterRef.current = adapter;

    const unsubLocalCrosshair = adapter.onCrosshairMove((event) => {
      setLocalCrosshairTime((prev) => (prev === event.time ? prev : event.time));
    });
    const unsubPriceScaleMode = adapter.onPriceScaleModeChanged((nextMode) => {
      setPriceScaleModeRef.current(nextMode);
    });
    const unsubShowVolume = adapter.onShowVolumeChanged((visible) => {
      setShowVolumeRef.current(visible);
    });

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => adapter.resize())
        : null;
    observer?.observe(el);

    return () => {
      unsubLocalCrosshair();
      unsubPriceScaleMode();
      unsubShowVolume();
      observer?.disconnect();
      adapter.destroy();
      adapterRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!onRegisterResize) return;
    return onRegisterResize(() => {
      adapterRef.current?.resize();
    });
  }, [onRegisterResize]);

  const registerDrawingBridge = pane?.onRegisterDrawingBridge;
  useEffect(() => {
    const adapter = adapterRef.current;
    if (!adapter || !registerDrawingBridge) return;
    return registerDrawingBridge(adapter.getDrawingBridge(), () => adapter.focusChart());
  }, [registerDrawingBridge]);

  useEffect(() => {
    const adapter = adapterRef.current;
    const syncHub = ctx.chartSyncHub;
    if (!adapter || !syncHub || isReplay) return;

    const unregTarget = syncHub.registerTarget({
      paneId,
      getInstrumentId: () => latestMarketRef.current.instrumentId,
      getTimeframe: () => latestMarketRef.current.timeframe,
      setExternalCrosshair: (time, price) => {
        adapter.setExternalCrosshair(time, price);
        setExternalCrosshairTime((prev) => (prev === time ? prev : time));
      },
      getVisibleRange: () => adapter.getVisibleRange(),
      setVisibleRange: (range) => adapter.setVisibleRange(range),
      setExternalGhost: (doc) => adapter.setExternalGhost(doc),
    });
    const unsubCrosshair = adapter.onCrosshairMove((event) => {
      syncHub.handleCrosshairMove(paneId, event);
    });
    const unsubViewport = adapter.onViewportChanged((range) => {
      syncHub.handleViewportChanged(paneId, range);
    });
    const unsubLoaded = adapter.onMarketLoaded(() => {
      syncHub.handleTargetLoaded(paneId);
    });
    const unsubDraft = adapter.onDrawingDraft((doc) => {
      syncHub.handleDrawingDraft(paneId, doc);
    });

    return () => {
      setExternalCrosshairTime(null);
      unsubCrosshair();
      unsubViewport();
      unsubLoaded();
      unsubDraft();
      unregTarget();
    };
  }, [ctx.chartSyncHub, isReplay, paneId]);

  useEffect(() => {
    setLocalCrosshairTime(null);
    setExternalCrosshairTime(null);
  }, [surfaceInstrumentId, surfaceTimeframe, replay?.snapshot.snapshotId]);

  useEffect(() => {
    adapterRef.current?.update({
      instrumentId: surfaceInstrumentId,
      timeframe: surfaceTimeframe,
      bars,
      seriesByPlugin: effectiveSeries.seriesByPlugin,
      seriesMetaByPlugin: effectiveSeries.seriesMetaByPlugin,
      overlays: filteredOverlays,
      selectedOverlayIds,
      theme,
      priceScaleMode,
      showVolume,
      locale,
      priceTick: paneInstrument?.priceTick,
      priceScale: paneInstrument?.priceScale,
      drawingCallbacks,
      onNeedOlderBars,
      readOnly: isReplay,
    });
  }, [
    surfaceInstrumentId,
    surfaceTimeframe,
    bars,
    effectiveSeries,
    filteredOverlays,
    selectedOverlayIds,
    theme,
    priceScaleMode,
    showVolume,
    locale,
    paneInstrument?.priceTick,
    paneInstrument?.priceScale,
    drawingCallbacks,
    onNeedOlderBars,
    isReplay,
  ]);

  const lastFocusedReplayKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isReplay || !replay) {
      lastFocusedReplayKeyRef.current = null;
      return;
    }
    const adapter = adapterRef.current;
    if (!adapter || bars.length === 0) return;
    const replayKey = `${paneId}:${replay.snapshot.snapshotId}:${replay.markerTs ?? "none"}`;
    if (lastFocusedReplayKeyRef.current === replayKey) return;
    lastFocusedReplayKeyRef.current = replayKey;

    const sortedBars = [...bars].sort((a, b) => a.tsEvent - b.tsEvent);
    const targetTs = replay.markerTs ?? sortedBars[sortedBars.length - 1]!.tsEvent;
    const tfMs =
      surfaceTimeframe === "1M" ? 30 * 86_400_000 : FIXED_TIMEFRAME_MS[surfaceTimeframe];
    const span = tfMs * 60;
    const earliestTs = sortedBars[0]!.tsEvent;
    const latestTs = sortedBars[sortedBars.length - 1]!.tsEvent;
    let from = targetTs - Math.round(span * 0.65);
    let to = targetTs + Math.round(span * 0.35);
    if (from < earliestTs - tfMs * 2) {
      from = earliestTs - tfMs * 2;
      to = Math.max(to, from + span);
    }
    if (to < targetTs + tfMs * 2) {
      to = targetTs + tfMs * 2;
    }
    if (to > latestTs + tfMs * 6) {
      to = latestTs + tfMs * 6;
    }
    adapter.setVisibleRange({ from, to });
  }, [bars, isReplay, paneId, replay, surfaceTimeframe]);

  const sortedBars = useMemo(() => ensureSortedBars(bars), [bars]);
  const latestBar = sortedBars[sortedBars.length - 1];
  const hoveredBar = useMemo(
    () => resolveHoveredBar(sortedBars, activeCrosshairTime, surfaceTimeframe),
    [sortedBars, activeCrosshairTime, surfaceTimeframe],
  );
  const displayBar = hoveredBar ?? latestBar;
  const isHistoricalHover =
    hoveredBar !== null && latestBar !== undefined && hoveredBar.tsEvent !== latestBar.tsEvent;

  const matchedBarFeed = feedStatuses.find(
    (s) =>
      s.kind === "bars" &&
      s.instrumentId === instrumentId &&
      s.timeframe === timeframe,
  );
  const anyDemoFeed = feedStatuses.some((s) => s.mode === "DEMO");
  const effectiveFeedMode: FeedConnectionMode =
    matchedBarFeed?.mode ??
    (anyDemoFeed ? "DEMO" : wsStatus === "connected" ? "LIVE" : "OFFLINE");

  const derivativeIndex = useMemo(
    () => buildDerivativeIndex(paneDerivatives),
    [paneDerivatives],
  );
  const activeDerivatives = useMemo(
    () =>
      isHistoricalHover && hoveredBar
        ? alignDerivativesToBar(derivativeIndex, hoveredBar, surfaceTimeframe)
        : latestDerivatives,
    [derivativeIndex, hoveredBar, isHistoricalHover, latestDerivatives, surfaceTimeframe],
  );

  const markRec = activeDerivatives.mark_price;
  const indexRec = activeDerivatives.index_price;
  const fundingRec = activeDerivatives.funding_rate;
  const oiRec = activeDerivatives.open_interest;
  const oiUsdRec = activeDerivatives.open_interest_value;
  const topLsRec =
    activeDerivatives.top_long_short_position_ratio ?? activeDerivatives.global_long_short_ratio;
  const basisRaw = resolveBasisRatioRaw(activeDerivatives);
  const oiReadout = formatOpenInterestReadout(oiRec, oiUsdRec);
  const fundingIntervalHours = fundingRec
    ? (fundingRec.fundingIntervalHours ??
      paneInstrument?.fundingIntervalHours ??
      latestDerivatives.funding_rate?.fundingIntervalHours)
    : undefined;

  const displayOrderBook = useMemo(() => {
    if (isHistoricalHover && hoveredBar) {
      return resolveBarOrderBookSummary(paneOrderBookSummaries, hoveredBar, surfaceTimeframe);
    }
    if (isReplay && latestBar) {
      return resolveBarOrderBookSummary(paneOrderBookSummaries, latestBar, surfaceTimeframe);
    }
    return latestOrderBook;
  }, [
    hoveredBar,
    isHistoricalHover,
    isReplay,
    latestBar,
    latestOrderBook,
    paneOrderBookSummaries,
    surfaceTimeframe,
  ]);

  const displayLiquidations = useMemo(() => {
    if (isHistoricalHover && hoveredBar) {
      return resolveBarLiquidations(paneLiquidations, hoveredBar, surfaceTimeframe);
    }
    if (isReplay && latestBar) {
      return resolveBarLiquidations(paneLiquidations, latestBar, surfaceTimeframe);
    }
    return recentLiquidations;
  }, [
    hoveredBar,
    isHistoricalHover,
    isReplay,
    latestBar,
    paneLiquidations,
    recentLiquidations,
    surfaceTimeframe,
  ]);

  const isPinned = pinnedCollectors.includes(instrumentId);
  let longLiqTotal = 0;
  let shortLiqTotal = 0;
  for (const liq of displayLiquidations) {
    const notional = Number(liq.notional);
    if (!Number.isFinite(notional)) continue;
    if (liq.side === "long") longLiqTotal += notional;
    else shortLiqTotal += notional;
  }
  const recentLiqText =
    displayLiquidations.length === 0
      ? t.microNone
      : t.microLiqLongShort(
          `$${formatCompactValue(String(longLiqTotal))}`,
          `$${formatCompactValue(String(shortLiqTotal))}`,
          displayLiquidations.length,
        );


  const matchingDataset = localDatasets.find((ds) => ds.instrumentId === instrumentId);
  const tfSummary = matchingDataset?.timeframes.find((tf) => tf.timeframe === timeframe);
  const archivedGapCount = tfSummary?.gapWindows.length ?? 0;
  const renderedGapCount =
    !loading && surfaceInstrumentId === instrumentId && surfaceTimeframe === timeframe
      ? countRenderedBarGaps(bars, surfaceTimeframe)
      : 0;
  const gapCount = matchingDataset && tfSummary ? archivedGapCount : renderedGapCount;
  const hasBarGap = gapCount > 0;
  const isIncrementalSyncing = downloadJobs.some(
    (job) =>
      job.instrumentId === instrumentId &&
      job.rangePreset === "incremental" &&
      job.timeframes.includes(timeframe) &&
      (job.state === "QUEUED" || job.state === "RUNNING"),
  );
  const showContinuityBadge = hasBarGap || isIncrementalSyncing;
  const missingClosedTailBars =
    !loading &&
    effectiveFeedMode !== "DEMO" &&
    surfaceInstrumentId === instrumentId &&
    surfaceTimeframe === timeframe
      ? countTrailingMissingClosedBars(latestBar, surfaceTimeframe, nowTs)
      : 0;
  const showStaleTailBadge = missingClosedTailBars >= 1 && latestBar !== undefined;

  const derivCoverages = matchingDataset?.derivativeCoverages ?? [];
  const availableDerivCoverages = derivCoverages.filter(
    (c) => c.availability === "AVAILABLE" && c.earliestTs !== undefined && c.latestTs !== undefined,
  );
  const coveredDerivCount = availableDerivCoverages.length;
  const totalDerivCount = derivCoverages.length;
  let earliestDerivTs: number | undefined;
  let latestDerivTs: number | undefined;
  if (availableDerivCoverages.length > 0) {
    earliestDerivTs = Math.min(...availableDerivCoverages.map((c) => c.earliestTs!));
    latestDerivTs = Math.max(...availableDerivCoverages.map((c) => c.latestTs!));
  } else if (
    matchingDataset?.hasDerivatives &&
    matchingDataset.earliestDerivativeTs !== undefined &&
    matchingDataset.latestDerivativeTs !== undefined
  ) {
    earliestDerivTs = matchingDataset.earliestDerivativeTs;
    latestDerivTs = matchingDataset.latestDerivativeTs;
  }

  const SevenDaysMs = 7 * 86_400_000;
  const hasDerivativesGap =
    contractType === "perpetual" &&
    bars.length > 0 &&
    ((earliestDerivTs !== undefined && bars[0]!.tsEvent < earliestDerivTs) ||
      (!matchingDataset && bars[bars.length - 1]!.tsEvent - bars[0]!.tsEvent > SevenDaysMs));

  const instrumentVenue =
    paneInstrument?.venue ??
    (instrumentId.includes(":") ? instrumentId.split(":")[0]!.toLowerCase() : undefined);
  const venueCap = venueCapabilities.find((v) => v.venue === instrumentVenue) ?? null;
  const downloadableDerivs = venueCap?.derivatives.filter((d) => d.downloadable) ?? [];
  const derivWindowSummary = (() => {
    if (!venueCap || downloadableDerivs.length === 0) {
      return t.coverageDerivativesGenericWindow;
    }
    const earliestHistList = downloadableDerivs
      .map((d) => d.earliestHistoryTs)
      .filter((v): v is number => typeof v === "number");
    const boundedDays = downloadableDerivs
      .map((d) => d.maxLookbackDays)
      .filter((v): v is number => typeof v === "number");
    const detail =
      earliestHistList.length > 0
        ? `${formatUtcMinuteLabel(Math.min(...earliestHistList))}~`
        : boundedDays.length > 0
          ? `${Math.max(...boundedDays)}d`
          : t.coverageDerivativesGenericWindow;
    return t.coverageDerivativesVenueWindow(venueCap.displayName, detail);
  })();

  const barsRangeText =
    bars.length > 0
      ? t.coverageBarsRangeText(
          formatUtcMinuteLabel(bars[0]!.tsEvent),
          formatUtcMinuteLabel(bars[bars.length - 1]!.tsEvent),
          bars.length,
        )
      : t.coverageBarsEmpty;

  const derivativesCoverageText =
    earliestDerivTs !== undefined && latestDerivTs !== undefined
      ? totalDerivCount > 0
        ? t.coverageDerivativesArchivedText(
            formatUtcMinuteLabel(earliestDerivTs),
            formatUtcMinuteLabel(latestDerivTs),
            coveredDerivCount,
            totalDerivCount,
          )
        : t.coverageDerivativesArchivedLegacyText(
            formatUtcMinuteLabel(earliestDerivTs),
            formatUtcMinuteLabel(latestDerivTs),
          )
      : t.coverageDerivativesViewingCacheText(derivWindowSummary);

  const isLatestBarUp =
    latestBar !== undefined && Number(latestBar.close) >= Number(latestBar.open);
  const isDisplayBarUp =
    displayBar !== undefined && Number(displayBar.close) >= Number(displayBar.open);

  const takerFlowMetric = (() => {
    if (!displayBar || displayBar.takerBuyVolume === undefined) {
      return null;
    }
    const buyVol = Number(displayBar.takerBuyVolume);
    const totalVol = Number(displayBar.volume);
    if (!Number.isFinite(buyVol) || !Number.isFinite(totalVol)) {
      return null;
    }
    const sellVol = Math.max(0, totalVol - buyVol);
    return {
      buyText: formatCompactValue(String(buyVol)),
      sellText: formatCompactValue(String(sellVol)),
      isBuyDominant: buyVol >= sellVol,
    };
  })();

  const orderBookMetrics = (
    <>
      <span className="deriv-metric">
        <span className="deriv-label">{t.microBbo}</span>
        <span className="deriv-value">
          {displayOrderBook
            ? `${formatDisplayPrice(displayOrderBook.bestBid, priceScale)} / ${formatDisplayPrice(displayOrderBook.bestAsk, priceScale)}`
            : "—"}
        </span>
      </span>
      <span className="deriv-metric">
        <span className="deriv-label">{t.microSpread}</span>
        <span className="deriv-value">
          {displayOrderBook ? `${displayOrderBook.spreadBps} bps` : "—"}
        </span>
      </span>
      <span className="deriv-metric">
        <span className="deriv-label">{t.microObi05}</span>
        <span className="deriv-value">{formatSignedDecimal(displayOrderBook?.obi05Pct)}</span>
      </span>
      <span className="deriv-metric">
        <span className="deriv-label">{t.microWalls}</span>
        <span className="deriv-value">
          {displayOrderBook
            ? `${t.microBidWallShort} ${formatDisplayPrice(displayOrderBook.bidWallPrice, priceScale)} ($${formatCompactValue(displayOrderBook.bidWallNotional)}) · ${t.microAskWallShort} ${formatDisplayPrice(displayOrderBook.askWallPrice, priceScale)} ($${formatCompactValue(displayOrderBook.askWallNotional)})`
            : "—"}
        </span>
      </span>
    </>
  );

  return (
    <div
      className={`panel-body chart-panel${isMultiPane ? " is-multi-pane" : ""}${isMultiPane && isFocused ? " is-focused" : ""}`}
      data-testid={isMultiPane && pane ? `panel-chart-${pane.paneId}` : "panel-chart"}
    >
      {isMultiPane && pane && (
        <div
          className="chart-pane-header"
          data-testid={`chart-pane-header-${pane.paneId}`}
        >
          <div className="pane-header-left">
            <span
              className={`pane-focus-dot ${isFocused ? "is-focused" : ""}`}
              aria-hidden="true"
            />
            {isFocused && (
              <span className="pane-focus-badge">{t.paneFocusedBadge}</span>
            )}
            <button
              type="button"
              className="pane-symbol-trigger"
              data-testid={`pane-symbol-btn-${pane.paneId}`}
              aria-label={t.paneSwitchSymbolAria}
              data-tooltip={isReplay ? t.snapshotReplayReadonlyTooltip : instrumentId}
              data-tooltip-placement="bottom"
              disabled={isReplay}
              onClick={(e) => {
                e.stopPropagation();
                if (!isReplay) pane.onOpenSymbolPicker();
              }}
            >
              <span className="pane-symbol-venue">{paneVenueShortLabel}</span>
              <span className="pane-symbol-pair">{panePairLabel}</span>
              <span className={`trigger-contract-tag contract-${contractType}`}>
                {t.contractTypes[contractType]}
              </span>
              <span className="picker-trigger-caret" aria-hidden="true">▾</span>
            </button>
          </div>
          <div className="pane-header-right">
            {headerPrice !== "—" && (
              <span className={`pane-header-price ${isLatestBarUp ? "is-up" : "is-down"}`}>
                {headerPrice}
              </span>
            )}
            {showStaleTailBadge && latestBar && (
              <button
                type="button"
                className="bar-stale-badge"
                data-testid={`bar-stale-badge-${pane.paneId}`}
                data-tooltip={t.chartStaleBarsTooltip(
                  formatUtcMinuteLabel(latestBar.tsEvent),
                  missingClosedTailBars,
                )}
                data-tooltip-placement="bottom"
                onClick={(e) => {
                  e.stopPropagation();
                  void onRefreshPane().catch(() => {});
                }}
              >
                {t.chartStaleBarsBadge(missingClosedTailBars)}
              </button>
            )}
            <span
              className={`feed-status-badge ${isReplay ? "feed-replay" : `feed-${effectiveFeedMode.toLowerCase()}`}`}
              data-testid={`feed-status-badge-${pane.paneId}`}
              data-tooltip={t.feedStatusTooltip(effectiveFeedMode, matchedBarFeed?.message)}
              data-tooltip-placement="bottom"
            >
              {isReplay ? t.snapshotReplayReadonlyBadge : t.feedStatus[effectiveFeedMode]}
            </span>
            {pane.onClosePane && (
              <button
                type="button"
                className="pane-close-btn"
                data-testid={`pane-close-btn-${pane.paneId}`}
                aria-label={t.paneCloseAria}
                data-tooltip={t.paneCloseAria}
                data-tooltip-placement="bottom"
                onClick={(e) => {
                  e.stopPropagation();
                  pane.onClosePane?.();
                }}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      {replay && (
        <div
          className={`snapshot-replay-banner${replay.parameterSource === "CURRENT_CONFIG_FALLBACK" ? " is-fallback" : ""}`}
          data-testid="snapshot-replay-banner"
          role="status"
        >
          <div className="snapshot-replay-info">
            <span className="snapshot-replay-badge">{t.snapshotReplayReadonlyBadge}</span>
            <span className="mono-small snapshot-replay-id" data-testid="snapshot-replay-id">
              {replay.snapshot.snapshotId}
            </span>
            <span className="snapshot-replay-meta">
              {t.snapshotReplayCutoffLabel}: {new Date(replay.snapshot.cutoffTs).toISOString()}
            </span>
            <span className="snapshot-replay-meta">
              {t.snapshotReplayReasonLabel}: {t.localizeSnapshotReason(replay.snapshot.reason)}
            </span>
            <span
              className={`snapshot-replay-param-badge ${
                replay.parameterSource === "CURRENT_CONFIG_FALLBACK" ? "is-fallback" : "is-recorded"
              }`}
              data-testid="snapshot-replay-param-source"
            >
              {replay.parameterSource === "CURRENT_CONFIG_FALLBACK"
                ? t.snapshotReplayParamFallback
                : t.snapshotReplayParamRecorded}
            </span>
            {replay.pluginWarnings && replay.pluginWarnings.length > 0 && (
              <span
                className="snapshot-replay-warn-badge"
                data-testid="snapshot-replay-warnings"
                data-tooltip={replay.pluginWarnings.join("\n")}
                data-tooltip-placement="bottom"
              >
                {t.snapshotReplayPluginWarnings(replay.pluginWarnings.length)}
              </span>
            )}
          </div>
          <button
            type="button"
            className="btn-secondary btn-xs snapshot-replay-exit-btn"
            data-testid="snapshot-replay-exit-btn"
            onClick={() => onExitReplay?.()}
          >
            {t.snapshotReplayExitBtn}
          </button>
        </div>
      )}

      <div className="chart-toolbar">
        <div className="chart-toolbar-left">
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
                    disabled={isReplay}
                    data-tooltip={isReplay ? t.snapshotReplayReadonlyTooltip : t.timeframeTooltip(tf)}
                    data-tooltip-placement="bottom"
                    onClick={() => {
                      if (!isReplay) setTimeframe(tf);
                    }}
                  >
                    {tf}
                  </button>
                ))}
              </span>
            ))}
          </div>
          <button
            type="button"
            className={`chart-scale-btn ${priceScaleMode === "log" ? "is-active" : ""}`}
            data-testid="price-scale-mode-btn"
            data-scale-mode={priceScaleMode}
            aria-pressed={priceScaleMode === "log"}
            aria-label={priceScaleMode === "log" ? t.priceScaleLogAria : t.priceScaleLinearAria}
            data-tooltip={
              priceScaleMode === "log"
                ? t.priceScaleSwitchToLinearTooltip
                : t.priceScaleSwitchToLogTooltip
            }
            data-tooltip-placement="bottom"
            onClick={() => setPriceScaleMode(priceScaleMode === "log" ? "linear" : "log")}
          >
            {t.priceScaleLogBtn}
          </button>
          <button
            type="button"
            className={`chart-scale-btn ${showVolume ? "is-active" : ""}`}
            data-testid="chart-volume-toggle-btn"
            data-volume-visible={showVolume ? "true" : "false"}
            aria-pressed={showVolume}
            aria-label={showVolume ? t.chartVolumeOnAria : t.chartVolumeOffAria}
            data-tooltip={showVolume ? t.chartVolumeHideTooltip : t.chartVolumeShowTooltip}
            data-tooltip-placement="bottom"
            onClick={() => setShowVolume(!showVolume)}
          >
            {t.chartVolumeBtn}
          </button>
          <button
            type="button"
            className={`chart-scale-btn ${marketDataOpen || activeApplicableMarketDataCount > 0 ? "is-active" : ""}`}
            data-testid="market-data-toggle-btn"
            aria-expanded={marketDataOpen}
            data-tooltip={t.marketDataBtnTooltip}
            data-tooltip-placement="bottom"
            onClick={() => {
              setMarketDataOpen((v) => !v);
              setCoverageOpen(false);
              setPinnedListOpen(false);
            }}
          >
            {t.marketDataBtn(activeApplicableMarketDataCount)}
          </button>
          <button
            type="button"
            className="chart-history-btn"
            data-testid="load-more-history-btn"
            disabled={isReplay || loading || loadingMoreHistory || !hasMoreHistory || bars.length === 0}
            data-tooltip={
              isReplay
                ? t.snapshotReplayReadonlyTooltip
                : !hasMoreHistory
                  ? t.historyEarliestTitle
                  : loadingMoreHistory
                    ? t.loadingMoreHistoryBtn
                    : t.loadMoreHistoryTitle
            }
            data-tooltip-placement="bottom"
            onClick={() => {
              if (!isReplay) void loadMoreHistory?.();
            }}
          >
            {loadingMoreHistory
              ? t.loadingMoreHistoryBtn
              : !hasMoreHistory
                ? t.historyEarliestBtn
                : t.loadMoreHistoryBtn}
          </button>
          {onFreezeSnapshot && (
            <button
              type="button"
              className="chart-snapshot-btn"
              data-testid="freeze-snapshot-btn"
              disabled={isReplay || loading || freezingSnapshot || bars.length === 0}
              data-tooltip={isReplay ? t.snapshotReplayReadonlyTooltip : t.freezeSnapshotTooltip}
              data-tooltip-placement="bottom"
              onClick={() => {
                if (!isReplay) void onFreezeSnapshot();
              }}
            >
              <Camera size={12} aria-hidden="true" />
              <span>{freezingSnapshot ? t.freezingSnapshotBtn : t.freezeSnapshotBtn}</span>
            </button>
          )}
          {loading && bars.length > 0 && (
            <span className="chart-loading-badge" data-testid="chart-loading-badge">
              {t.switchingTimeframeBadge}
            </span>
          )}
        </div>

        <div className="chart-toolbar-right">
          {showContinuityBadge && (
            <button
              type="button"
              className={`bar-continuity-badge ${isIncrementalSyncing ? "is-syncing" : "has-gap"}`}
              data-testid="bar-continuity-badge"
              disabled={isReplay || isIncrementalSyncing}
              data-tooltip={
                isIncrementalSyncing
                  ? t.chartGapSyncingBadge
                  : matchingDataset
                    ? t.chartGapTooltip(gapCount)
                    : t.chartViewingGapTooltip(gapCount)
              }
              data-tooltip-placement="bottom"
              onClick={() => {
                if (!hasBarGap || isIncrementalSyncing) {
                  return;
                }
                if (matchingDataset) {
                  void syncLocalDatasets?.(instrumentId).catch(() => {});
                } else {
                  void onRefreshPane().catch(() => {});
                }
              }}
            >
              {isIncrementalSyncing
                ? t.chartGapSyncingBadge
                : matchingDataset
                  ? t.chartGapDetectedBadge
                  : t.chartViewingGapDetectedBadge}
            </button>
          )}
          <button
            type="button"
            className={`storage-tier-badge ${matchingDataset ? "is-archived" : "is-viewing-cache"}`}
            data-testid="storage-tier-badge"
            data-tooltip={matchingDataset ? t.storageTierArchivedTooltip : t.storageTierViewingCacheTooltip}
            data-tooltip-placement="bottom"
            onClick={() => openDownloadsModal(paneInstrument ?? undefined)}
          >
            {matchingDataset ? t.storageTierArchivedBadge : t.storageTierViewingCacheBadge}
          </button>
          {!isMultiPane && showStaleTailBadge && latestBar && (
            <button
              type="button"
              className="bar-stale-badge"
              data-testid="bar-stale-badge"
              data-tooltip={t.chartStaleBarsTooltip(
                formatUtcMinuteLabel(latestBar.tsEvent),
                missingClosedTailBars,
              )}
              data-tooltip-placement="bottom"
              onClick={() => void onRefreshPane().catch(() => {})}
            >
              {t.chartStaleBarsBadge(missingClosedTailBars)}
            </button>
          )}
          {!isMultiPane && (
            <span
              className={`feed-status-badge ${isReplay ? "feed-replay" : `feed-${effectiveFeedMode.toLowerCase()}`}`}
              data-testid="feed-status-badge"
              data-tooltip={t.feedStatusTooltip(effectiveFeedMode, matchedBarFeed?.message)}
              data-tooltip-placement="bottom"
            >
              {isReplay ? t.snapshotReplayReadonlyBadge : t.feedStatus[effectiveFeedMode]}
            </span>
          )}
          {(!isMultiPane || isFocused) && contractType !== "perpetual" && (
            <button
              type="button"
              className="micro-coverage-badge has-history"
              data-testid="spot-coverage-badge"
              data-tooltip={t.coverageSpotBadgeTooltip}
              data-tooltip-placement="bottom"
              aria-expanded={coverageOpen}
              onClick={() => {
                setCoverageOpen((v) => !v);
                setPinnedListOpen(false);
                setMarketDataOpen(false);
              }}
            >
              {t.coverageSpotBadge(bars.length)}
            </button>
          )}
          {(!isMultiPane || isFocused) && contractType === "perpetual" && (
            <span className="deriv-actions">
              <button
                type="button"
                className={`pin-collector-btn ${isPinned ? "is-pinned" : ""}`}
                data-testid="pin-collector-btn"
                data-tooltip={t.pinCollectorTitle}
                data-tooltip-placement="bottom"
                aria-pressed={isPinned}
                disabled={isReplay}
                onClick={() => {
                  if (!isReplay) void togglePinnedCollector(instrumentId);
                }}
              >
                <Pin size={11} aria-hidden="true" />
                <span>{t.pinCollectorBtn(isPinned, pinnedCollectors.length, MAX_PINNED_COLLECTORS)}</span>
              </button>
              {pinnedCollectors.length > 0 && (
                <button
                  type="button"
                  className="pin-list-toggle-btn"
                  data-testid="pinned-list-toggle"
                  data-tooltip={t.pinnedListToggleTitle}
                  data-tooltip-placement="bottom"
                  aria-expanded={pinnedListOpen}
                  onClick={() => {
                    setPinnedListOpen((v) => !v);
                    setCoverageOpen(false);
                    setMarketDataOpen(false);
                  }}
                >
                  {pinnedListOpen ? "▲" : "▾"}
                </button>
              )}
              <button
                type="button"
                className="micro-coverage-badge has-history"
                data-testid="microstructure-coverage-badge"
                data-tooltip={t.coveragePerpBadgeTooltip}
                data-tooltip-placement="bottom"
                aria-expanded={coverageOpen}
                onClick={() => {
                  setCoverageOpen((v) => !v);
                  setPinnedListOpen(false);
                  setMarketDataOpen(false);
                }}
              >
                {t.coveragePerpBadge(bars.length)}
              </button>
            </span>
          )}
        </div>
      </div>

      <div
        className="chart-telemetry-bar"
        data-hover-ts={hoveredBar ? String(hoveredBar.tsEvent) : undefined}
      >
        {displayBar ? (
          <span
            className={`chart-ohlc-readout ${isDisplayBarUp ? "is-up" : "is-down"}`}
            data-testid="chart-ohlc-readout"
          >
            <span>
              {t.ohlc.open} {formatDisplayPrice(displayBar.open, priceScale)}
            </span>
            <span>
              {t.ohlc.high} {formatDisplayPrice(displayBar.high, priceScale)}
            </span>
            <span>
              {t.ohlc.low} {formatDisplayPrice(displayBar.low, priceScale)}
            </span>
            <span>
              {t.ohlc.close} {formatDisplayPrice(displayBar.close, priceScale)}
            </span>
          </span>
        ) : (
          <span className="chart-ohlc-readout" data-testid="chart-ohlc-readout">
            {loading ? t.loadingBars : t.noBars}
          </span>
        )}

        {takerFlowMetric && (
          <span
            className={`deriv-metric ${takerFlowMetric.isBuyDominant ? "is-up" : "is-down"}`}
            data-testid="live-taker-flow"
          >
            <span className="deriv-label">{t.microTakerFlow}</span>
            <span className="deriv-value">
              {takerFlowMetric.buyText} / {takerFlowMetric.sellText}
            </span>
          </span>
        )}

        {contractType === "perpetual" && (
          <div className="derivatives-strip" data-testid="derivatives-strip">
            <span className="deriv-metric">
              <span className="deriv-label">{t.derivMark}</span>
              <span className="deriv-value">
                {formatDisplayPrice(markRec?.value, priceScale)}
              </span>
            </span>
            <span className="deriv-metric">
              <span className="deriv-label">{t.derivIndex}</span>
              <span className="deriv-value">
                {formatDisplayPrice(indexRec?.value, priceScale)}
              </span>
            </span>
            <span className="deriv-metric">
              <span className="deriv-label">{t.derivBasis}</span>
              <span className="deriv-value">{formatBasisBps(basisRaw)}</span>
            </span>
            <span className="deriv-metric">
              <span className="deriv-label">{t.derivFunding}</span>
              <span className="deriv-value">
                {formatFundingPct(fundingRec?.value)}
                {fundingIntervalHours ? `·${fundingIntervalHours}h` : ""}
              </span>
            </span>
            <span className="deriv-metric">
              <span className="deriv-label">{t.derivOi}</span>
              <span className="deriv-value">{oiReadout}</span>
            </span>
            <span className="deriv-metric">
              <span className="deriv-label">{t.derivTopLs}</span>
              <span className="deriv-value">{formatRatioValue(topLsRec?.value)}</span>
            </span>
            {orderBookMetrics}
            <span className="deriv-metric">
              <span className="deriv-label">{t.microRecentLiqs}</span>
              <span className="deriv-value">{recentLiqText}</span>
            </span>
          </div>
        )}

        {contractType === "spot" && (
          <div className="derivatives-strip" data-testid="spot-orderbook-strip">
            {orderBookMetrics}
          </div>
        )}
      </div>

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
                  data-tooltip={t.unpinInstrumentAria(id)}
                  data-tooltip-placement="top"
                  onClick={() => void togglePinnedCollector(id)}
                >
                  ×
                </button>
              </span>
            ))}
          </span>
        </div>
      )}
      {coverageOpen && (
        <div className="micro-popover-bar micro-coverage-details" data-testid="microstructure-coverage-popover">
          <div className="coverage-row" data-testid="coverage-bars-range">
            <span className="coverage-row-label">{t.coverageBarsTitle}:</span>
            <span>{barsRangeText}</span>
          </div>
          {contractType === "perpetual" && (
            <>
              <div className="coverage-row" data-testid="coverage-derivatives-range">
                <span className="coverage-row-label">{t.coverageDerivativesTitle}:</span>
                <span>{derivativesCoverageText}</span>
              </div>
              {hasDerivativesGap && (
                <div className="coverage-gap-warn" data-testid="coverage-derivatives-gap-note">
                  {t.coverageDerivativesGapNote}
                </div>
              )}
              <div className="coverage-row coverage-micro-section">
                <span className="coverage-row-label">{t.coverageMicroTitle}:</span>
                <div className="coverage-notes">
                  <div>{t.coverageMicroLiveOnlyNote}</div>
                  {microstructureCoverage && (
                    <>
                      <div>{microstructureCoverage.liquidationNote}</div>
                      <div>{microstructureCoverage.orderBookNote}</div>
                    </>
                  )}
                </div>
              </div>
            </>
          )}
          {contractType === "spot" && (
            <div className="coverage-row coverage-micro-section" data-testid="coverage-spot-micro-section">
              <span className="coverage-row-label">{t.coverageMicroTitle}:</span>
              <div className="coverage-notes">
                <div>{t.coverageMicroLiveOnlyNote}</div>
                {microstructureCoverage && <div>{microstructureCoverage.orderBookNote}</div>}
              </div>
            </div>
          )}
          <div className="coverage-actions">
            <button
              type="button"
              className="coverage-download-btn"
              data-testid="coverage-download-history-btn"
              onClick={() => openDownloadsModal(paneInstrument ?? undefined)}
            >
              {t.coverageDownloadHistoryBtn}
            </button>
          </div>
        </div>
      )}

      {marketDataOpen && (
        <div className="micro-popover-bar market-data-popover" data-testid="market-data-popover">
          <span className="micro-popover-title">{t.marketDataPopoverTitle}:</span>
          <span className="micro-popover-chips">
            {MARKET_DATA_SUBPANE_KEYS.map((key) => {
              const available = isMarketDataSubpaneAvailable(key, contractType);
              const active = available && marketDataSubpanes.includes(key);
              return (
                <button
                  key={key}
                  type="button"
                  className={`market-data-chip ${active ? "is-active" : ""}`}
                  data-testid={`market-data-chip-${key}`}
                  aria-pressed={active}
                  disabled={!available}
                  data-tooltip={
                    available ? t.marketDataOptionTooltips[key] : t.marketDataPerpOnlyTooltip
                  }
                  data-tooltip-placement="top"
                  onClick={() => {
                    if (available) toggleMarketDataSubpane(key);
                  }}
                >
                  {t.marketDataOptions[key]}
                </button>
              );
            })}
          </span>
          {activeApplicableMarketDataCount > 0 && (
            <button
              type="button"
              className="market-data-clear-btn"
              data-testid="market-data-clear-btn"
              onClick={() => clearMarketDataSubpanes()}
            >
              {t.marketDataClearBtn}
            </button>
          )}
        </div>
      )}

      <div className="chart-surface-container" ref={containerRef} />
    </div>
  );
}
