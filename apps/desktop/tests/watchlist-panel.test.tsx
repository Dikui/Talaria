// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type Instrument,
  type ObservationWatchlist,
  type PositionRound,
} from "@talaria/types";
import {
  applyVersionedCandidatePool,
  applyVersionedScannerConfig,
  mergeWatchlistAlertBatches,
  mergeWatchlistAlertsList,
  mergeWatchlistsList,
  pickLatestCandidatePool,
  pickLatestScannerConfig,
  reconcileAuthoritativeWatchlistAlerts,
  reconcileAuthoritativeWatchlists,
} from "../src/renderer/App.js";
import { WatchlistPanel } from "../src/renderer/components/WatchlistPanel.js";
import {
  WorkbenchContext,
  type WorkbenchContextValue,
} from "../src/renderer/context/WorkbenchContext.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";

afterEach(() => {
  cleanup();
});

const INSTRUMENTS: readonly Instrument[] = [
  {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    venue: "binance",
    symbol: "BTC/USDT:USDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 1,
    qtyScale: 3,
    active: true,
  },
  {
    instrumentId: "BINANCE:ETH-USDT-PERP",
    venue: "binance",
    symbol: "ETH/USDT:USDT",
    baseAsset: "ETH",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.01"),
    qtyStep: assertDecimalStr("0.01"),
    priceScale: 2,
    qtyScale: 2,
    active: true,
  },
  {
    instrumentId: "BINANCE:SOL-USDT-SPOT",
    venue: "binance",
    symbol: "SOL/USDT",
    baseAsset: "SOL",
    quoteAsset: "USDT",
    contractType: "spot",
    priceTick: assertDecimalStr("0.01"),
    qtyStep: assertDecimalStr("0.1"),
    priceScale: 2,
    qtyScale: 1,
    active: true,
  },
];

const WATCHLISTS: readonly ObservationWatchlist[] = [
  {
    watchlistId: "wl-human-favorites",
    name: "我的关注",
    source: "HUMAN",
    instrumentIds: ["BINANCE:BTC-USDT-PERP", "BINANCE:SOL-USDT-SPOT"],
    createdTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
    active: true,
  },
  {
    watchlistId: "wl-ai-focus",
    name: "AI Focus",
    source: "AI",
    instrumentIds: ["BINANCE:ETH-USDT-PERP"],
    createdTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
    active: true,
  },
];

function makeContext(overrides: Partial<WorkbenchContextValue> = {}): WorkbenchContextValue {
  const locale = overrides.locale ?? "zh-CN";
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    activeInstrument: INSTRUMENTS[0]!,
    activeVenue: "binance",
    timeframe: "1h",
    venues: [],
    venueCapabilities: [],
    instruments: INSTRUMENTS,
    theme: "dark",
    locale,
    messages: getWorkbenchMessages(locale),
    wsStatus: "connected",
    systemMode: "ACTIVE",
    keepDaemonOnClose: false,
    loading: false,
    errorBanner: null,
    bars: [],
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    latestDerivatives: {},
    pinnedCollectors: ["BINANCE:BTC-USDT-PERP"],
    watchlists: WATCHLISTS,
    feedStatuses: [],
    downloadJobs: [],
    localDatasets: [],
    viewingCacheStats: null,
    overlays: [],
    filteredOverlays: [],
    activeSources: ["HUMAN", "SCRIPT", "AI"],
    activeKindGroups: ["KEY_LEVEL"],
    plugins: [],
    drafts: [],
    alerts: [],
    triggers: [],
    snapshots: [],
    audits: [],
    inspectedSnapshot: null,
    executionRounds: [
      {
        roundId: "rnd-1",
        subAccountId: "paper-default",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        direction: "long",
        mode: "paper",
        marginMode: "isolated",
        status: "ACTIVE_PROTECTED",
        source: "AI",
        entryAvgPrice: assertDecimalStr("69000"),
        plannedEntryPrice: assertDecimalStr("69000"),
        currentQty: assertDecimalStr("0.1"),
        peakQty: assertDecimalStr("0.1"),
        lastEntrySliceQty: assertDecimalStr("0.1"),
        addOnCount: 0,
        stopLossPrice: assertDecimalStr("68000"),
        initialStopLossPrice: assertDecimalStr("68000"),
        takeProfitTargets: [],
        openedTs: 1_700_000_000_000,
        leverage: 2,
        lockedMargin: assertDecimalStr("3450"),
        plannedRiskAmount: assertDecimalStr("100"),
        initialRiskAmount: assertDecimalStr("100"),
        realizedPnl: assertDecimalStr("0"),
        unrealizedPnl: assertDecimalStr("15"),
        totalFees: assertDecimalStr("1"),
        netFunding: assertDecimalStr("0"),
        liquidationPenalty: assertDecimalStr("0"),
        slippageCost: assertDecimalStr("0"),
        latencyDriftCost: assertDecimalStr("0"),
        interventionCount: 0,
        complianceStatus: "COMPLIANT",
        ledgerSeq: 1,
      } satisfies PositionRound,
    ],
    setInstrumentId: vi.fn(),
    setTimeframe: vi.fn(),
    discoverVenueInstruments: vi.fn(async () => []),
    selectInstrumentFromVenue: vi.fn(async () => {}),
    setLocale: vi.fn(),
    toggleLocale: vi.fn(),
    toggleTheme: vi.fn(),
    toggleKeepDaemonOnClose: vi.fn(async () => {}),
    toggleSourceFilter: vi.fn(),
    toggleKindGroupFilter: vi.fn(),
    togglePlugin: vi.fn(async () => {}),
    addHumanKeyLevel: vi.fn(async () => {}),
    editOverlayAsHuman: vi.fn(async () => {}),
    reviewDraft: vi.fn(async () => {}),
    createAlertRule: vi.fn(async () => {}),
    disableAlertRule: vi.fn(async () => {}),
    freezeCurrentSnapshot: vi.fn(async () => null),
    inspectSnapshot: vi.fn(async () => {}),
    clearInspectedSnapshot: vi.fn(),
    triggerLatchingStop: vi.fn(async () => ({ ok: true as const, mode: "LATCHED_STOP" as const })),
    releaseLatchingStop: vi.fn(async () => ({ ok: true as const, mode: "ANALYSIS_ONLY" as const })),
    openDownloadsModal: vi.fn(),
    enqueueDownloadJob: vi.fn(async () => ({}) as never),
    controlDownloadJob: vi.fn(async () => {}),
    refreshLocalDatasets: vi.fn(async () => {}),
    syncLocalDatasets: vi.fn(async () => ({ enqueuedCount: 0, upToDateIds: [] }) as never),
    togglePinnedCollector: vi.fn(async () => {}),
    toggleWatchInstrument: vi.fn(async () => {}),
    createHumanWatchlist: vi.fn(async () => null),
    updateHumanWatchlist: vi.fn(async () => null),
    deactivateHumanWatchlist: vi.fn(async () => {}),
    refreshAll: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("WatchlistPanel", () => {
  it("renders HUMAN watchlist rows, open position badge, search-add, pin toggle, and symbol jump", () => {
    const updateHumanWatchlist = vi.fn(async () => null);
    const togglePinnedCollector = vi.fn(async () => {});
    const toggleWatchInstrument = vi.fn(async () => {});
    const onSelectInstrument = vi.fn();

    render(
      <WorkbenchContext.Provider
        value={makeContext({
          updateHumanWatchlist,
          togglePinnedCollector,
          toggleWatchInstrument,
        })}
      >
        <WatchlistPanel onSelectInstrument={onSelectInstrument} />
      </WorkbenchContext.Provider>,
    );

    const btcRow = screen.getByTestId("watchlist-row-BINANCE:BTC-USDT-PERP");
    expect(within(btcRow).getByTestId("watchlist-open-badge-BINANCE:BTC-USDT-PERP")).toBeTruthy();
    expect(screen.getByTestId("watchlist-row-BINANCE:SOL-USDT-SPOT")).toBeTruthy();

    // Spot instrument should not show Pinned Collector button
    expect(screen.queryByTestId("watchlist-pin-btn-BINANCE:SOL-USDT-SPOT")).toBeNull();

    // Clicking current symbol watch toggle calls toggleWatchInstrument
    fireEvent.click(screen.getByTestId("watchlist-toggle-current-btn"));
    expect(toggleWatchInstrument).toHaveBeenCalledWith("BINANCE:BTC-USDT-PERP");

    // Search and add ETH perp
    fireEvent.change(screen.getByTestId("watchlist-add-search"), { target: { value: "ETH" } });
    fireEvent.click(screen.getByTestId("watchlist-add-option-BINANCE:ETH-USDT-PERP"));
    expect(updateHumanWatchlist).toHaveBeenCalledWith("wl-human-favorites", {
      addInstrumentIds: ["BINANCE:ETH-USDT-PERP"],
    });

    // Remove SOL from HUMAN list
    fireEvent.click(screen.getByTestId("watchlist-remove-btn-BINANCE:SOL-USDT-SPOT"));
    expect(updateHumanWatchlist).toHaveBeenCalledWith("wl-human-favorites", {
      removeInstrumentIds: ["BINANCE:SOL-USDT-SPOT"],
    });

    // Click BTC row to jump chart
    fireEvent.click(screen.getByTestId("watchlist-select-BINANCE:BTC-USDT-PERP"));
    expect(onSelectInstrument).toHaveBeenCalledWith("BINANCE:BTC-USDT-PERP");

    // Temp cache boundary badge is shown in My Watchlist
    expect(screen.getByTestId("watchlist-cache-boundary")).toBeTruthy();

    // Switch to Permanent Archive tab and toggle Pinned Collector via chip
    fireEvent.click(screen.getByTestId("watchlist-view-archive"));
    expect(screen.getByTestId("watchlist-archive-boundary")).toBeTruthy();
    fireEvent.click(screen.getByTestId("watchlist-unpin-chip-BINANCE:BTC-USDT-PERP"));
    expect(togglePinnedCollector).toHaveBeenCalledWith("BINANCE:BTC-USDT-PERP");
  });

  it("renders Opportunity Board with localized reason pills, inline config editor, watch without pinning, and pool alert prefill", () => {
    const toggleWatchInstrument = vi.fn(async () => {});
    const togglePinnedCollector = vi.fn(async () => {});
    const updateScannerConfig = vi.fn(async () => {});
    const refreshMarketScanner = vi.fn(async () => {});
    const openWatchlistAlertComposer = vi.fn();

    render(
      <WorkbenchContext.Provider
        value={makeContext({
          toggleWatchInstrument,
          togglePinnedCollector,
          updateScannerConfig,
          refreshMarketScanner,
          openWatchlistAlertComposer,
          scannerConfig: {
            enabled: true,
            venues: ["binance", "okx"],
            refreshIntervalMs: 300_000,
            topVolumeCount: 30,
            anomalyCount: 20,
            maxPoolSize: 50,
            minQuoteVolume24h: assertDecimalStr("5000000"),
            minAbsPriceChangePct24h: assertDecimalStr("5"),
            minAbsFundingRate: assertDecimalStr("0.0005"),
            updatedTs: 1_700_000_000_000,
          },
          candidatePool: {
            refreshedTs: 1_700_000_000_000,
            nextRefreshTs: 1_700_000_300_000,
            config: {
              enabled: true,
              venues: ["binance", "okx"],
              refreshIntervalMs: 300_000,
              topVolumeCount: 30,
              anomalyCount: 20,
              maxPoolSize: 50,
              minQuoteVolume24h: assertDecimalStr("5000000"),
              minAbsPriceChangePct24h: assertDecimalStr("5"),
              minAbsFundingRate: assertDecimalStr("0.0005"),
              updatedTs: 1_700_000_000_000,
            },
            entries: [
              {
                instrumentId: "BINANCE:ETH-USDT-PERP",
                venue: "binance",
                symbol: "ETH/USDT:USDT",
                reasons: ["top_volume", "extreme_funding"],
                rank: 1,
                score: assertDecimalStr("100"),
                snapshot: {
                  instrumentId: "BINANCE:ETH-USDT-PERP",
                  venue: "binance",
                  symbol: "ETH/USDT:USDT",
                  contractType: "perpetual",
                  lastPrice: assertDecimalStr("3500"),
                  priceChangePct24h: assertDecimalStr("8.25"),
                  quoteVolume24h: assertDecimalStr("950000000"),
                  fundingRate: assertDecimalStr("0.001"),
                  tsEvent: 1_700_000_000_000,
                  tsAvailable: 1_700_000_000_000,
                },
                enteredPoolTs: 1_700_000_000_000,
                lastSeenTs: 1_700_000_000_000,
              },
            ],
            totalUniverseCount: 180,
            addedInstrumentIds: ["BINANCE:ETH-USDT-PERP"],
            removedInstrumentIds: [],
          },
          marketTickers: [
            {
              instrumentId: "BINANCE:BTC-USDT-PERP",
              venue: "binance",
              symbol: "BTC/USDT:USDT",
              contractType: "perpetual",
              lastPrice: assertDecimalStr("95120"),
              priceChangePct24h: assertDecimalStr("4.2"),
              quoteVolume24h: assertDecimalStr("1500000000"),
              tsEvent: 1_700_000_000_000,
              tsAvailable: 1_700_000_000_000,
            },
          ],
        })}
      >
        <WatchlistPanel />
      </WorkbenchContext.Provider>,
    );

    // Live ticker displayed in My Watchlist
    expect(screen.getByTestId("watchlist-ticker-BINANCE:BTC-USDT-PERP").textContent).toContain(
      "95120",
    );

    // Open Opportunity Board
    fireEvent.click(screen.getByTestId("watchlist-view-opportunities"));
    const oppRow = screen.getByTestId("opportunity-row-BINANCE:ETH-USDT-PERP");
    expect(oppRow.textContent).toContain("成交额前列");
    expect(oppRow.textContent).toContain("极端费率");
    expect(oppRow.textContent).not.toContain("top_volume");
    expect(oppRow.textContent).not.toContain("extreme_funding");

    // Clicking "+ Watch" must NOT call togglePinnedCollector
    fireEvent.click(screen.getByTestId("opportunity-watch-btn-BINANCE:ETH-USDT-PERP"));
    expect(toggleWatchInstrument).toHaveBeenCalledWith("BINANCE:ETH-USDT-PERP");
    expect(togglePinnedCollector).not.toHaveBeenCalled();

    // Refresh pool
    fireEvent.click(screen.getByTestId("scanner-refresh-btn"));
    expect(refreshMarketScanner).toHaveBeenCalledTimes(1);

    // Attach alert to dynamic pool
    fireEvent.click(screen.getByTestId("scanner-attach-alert-btn"));
    expect(openWatchlistAlertComposer).toHaveBeenCalledWith(
      expect.objectContaining({ target: { kind: "dynamic_candidate_pool" } }),
    );

    // Expand and save scanner config
    fireEvent.click(screen.getByTestId("scanner-config-toggle"));
    fireEvent.change(screen.getByTestId("scanner-cfg-max-pool"), { target: { value: "40" } });
    fireEvent.click(screen.getByTestId("scanner-cfg-save"));
    expect(updateScannerConfig).toHaveBeenCalledWith({ maxPoolSize: 40 });
  });

  it("shows disabled and empty states on Opportunity Board cleanly", () => {
    const { rerender } = render(
      <WorkbenchContext.Provider
        value={makeContext({
          scannerConfig: {
            enabled: false,
            venues: ["binance", "okx"],
            refreshIntervalMs: 300_000,
            topVolumeCount: 30,
            anomalyCount: 20,
            maxPoolSize: 50,
            minQuoteVolume24h: assertDecimalStr("5000000"),
            minAbsPriceChangePct24h: assertDecimalStr("5"),
            minAbsFundingRate: assertDecimalStr("0.0005"),
            updatedTs: 1_700_000_000_000,
          },
        })}
      >
        <WatchlistPanel />
      </WorkbenchContext.Provider>,
    );

    fireEvent.click(screen.getByTestId("watchlist-view-opportunities"));
    expect(screen.getByTestId("scanner-disabled-empty")).toBeTruthy();

    rerender(
      <WorkbenchContext.Provider
        value={makeContext({
          scannerConfig: {
            enabled: true,
            venues: ["binance", "okx"],
            refreshIntervalMs: 300_000,
            topVolumeCount: 30,
            anomalyCount: 20,
            maxPoolSize: 50,
            minQuoteVolume24h: assertDecimalStr("5000000"),
            minAbsPriceChangePct24h: assertDecimalStr("5"),
            minAbsFundingRate: assertDecimalStr("0.0005"),
            updatedTs: 1_700_000_000_000,
          },
          candidatePool: {
            refreshedTs: 1_700_000_000_000,
            nextRefreshTs: 1_700_000_300_000,
            config: {
              enabled: true,
              venues: ["binance", "okx"],
              refreshIntervalMs: 300_000,
              topVolumeCount: 30,
              anomalyCount: 20,
              maxPoolSize: 50,
              minQuoteVolume24h: assertDecimalStr("5000000"),
              minAbsPriceChangePct24h: assertDecimalStr("5"),
              minAbsFundingRate: assertDecimalStr("0.0005"),
              updatedTs: 1_700_000_000_000,
            },
            entries: [],
            totalUniverseCount: 100,
            addedInstrumentIds: [],
            removedInstrumentIds: [],
          },
        })}
      >
        <WatchlistPanel />
      </WorkbenchContext.Provider>,
    );
    expect(screen.getByTestId("scanner-empty-pool")).toBeTruthy();
  });

  it("enforces read-only mode on AI watchlists (no remove/search inputs)", () => {
    render(
      <WorkbenchContext.Provider value={makeContext()}>
        <WatchlistPanel />
      </WorkbenchContext.Provider>,
    );

    fireEvent.click(screen.getByTestId("watchlist-source-ai"));
    expect(screen.getByTestId("watchlist-row-BINANCE:ETH-USDT-PERP")).toBeTruthy();
    expect(screen.queryByTestId("watchlist-remove-btn-BINANCE:ETH-USDT-PERP")).toBeNull();
    expect(screen.queryByTestId("watchlist-add-search")).toBeNull();
  });

  it("awaits selectInstrumentFromVenue before calling onSelectInstrument and saves dirty-only exact scanner config without falsely showing saved on error", async () => {
    const onSelectInstrument = vi.fn();
    const selectInstrumentFromVenue = vi.fn(async () => "OKX:DOGE-USDT-PERP");
    let failSave = true;
    const updateScannerConfig = vi.fn(async () => {
      if (failSave) throw new Error("save failed");
    });

    render(
      <WorkbenchContext.Provider
        value={makeContext({
          selectInstrumentFromVenue,
          updateScannerConfig,
          scannerConfig: {
            enabled: true,
            venues: ["binance", "okx"],
            refreshIntervalMs: 10_000,
            topVolumeCount: 30,
            anomalyCount: 20,
            maxPoolSize: 50,
            minQuoteVolume24h: assertDecimalStr("5000000"),
            minAbsPriceChangePct24h: assertDecimalStr("5"),
            minAbsFundingRate: assertDecimalStr("0.0005"),
            updatedTs: 1_700_000_000_000,
          },
          candidatePool: {
            refreshedTs: 1_700_000_000_000,
            nextRefreshTs: 1_700_000_010_000,
            config: {
              enabled: true,
              venues: ["binance", "okx"],
              refreshIntervalMs: 10_000,
              topVolumeCount: 30,
              anomalyCount: 20,
              maxPoolSize: 50,
              minQuoteVolume24h: assertDecimalStr("5000000"),
              minAbsPriceChangePct24h: assertDecimalStr("5"),
              minAbsFundingRate: assertDecimalStr("0.0005"),
              updatedTs: 1_700_000_000_000,
            },
            entries: [
              {
                instrumentId: "OKX:DOGE-USDT-PERP",
                venue: "okx",
                symbol: "DOGE/USDT:USDT",
                reasons: ["price_mover"],
                rank: 1,
                score: assertDecimalStr("10"),
                enteredPoolTs: 1_700_000_000_000,
                lastSeenTs: 1_700_000_000_000,
                snapshot: {
                  instrumentId: "OKX:DOGE-USDT-PERP",
                  venue: "okx",
                  symbol: "DOGE/USDT:USDT",
                  contractType: "perpetual",
                  lastPrice: assertDecimalStr("0.42"),
                  priceChangePct24h: assertDecimalStr("12"),
                  quoteVolume24h: assertDecimalStr("90000000"),
                  tsEvent: 1_700_000_000_000,
                  tsAvailable: 1_700_000_000_000,
                },
              },
            ],
            totalUniverseCount: 1,
            addedInstrumentIds: [],
            removedInstrumentIds: [],
          },
        })}
      >
        <WatchlistPanel onSelectInstrument={onSelectInstrument} />
      </WorkbenchContext.Provider>,
    );

    fireEvent.click(screen.getByTestId("watchlist-view-opportunities"));
    const dogeRow = screen.getByTestId("opportunity-row-OKX:DOGE-USDT-PERP");
    fireEvent.click(dogeRow.querySelector("button.opportunity-row-jump")!);
    await waitFor(() => expect(onSelectInstrument).toHaveBeenCalledWith("OKX:DOGE-USDT-PERP"));
    expect(selectInstrumentFromVenue).toHaveBeenCalledWith("okx", "OKX:DOGE-USDT-PERP");

    // Edit ONLY minQuoteVolume24h and minAbsFundingRate -> patch omits untouched refreshIntervalMs (10_000ms)
    fireEvent.click(screen.getByTestId("scanner-config-toggle"));
    fireEvent.change(screen.getByTestId("scanner-cfg-min-vol"), { target: { value: "12.345678" } });
    fireEvent.change(screen.getByTestId("scanner-cfg-min-funding"), {
      target: { value: "0.051234" },
    });
    fireEvent.click(screen.getByTestId("scanner-cfg-save"));
    await waitFor(() => expect(screen.getByText("save failed")).toBeTruthy());
    expect(screen.queryByText(/已保存|Saved/)).toBeNull();
    expect(updateScannerConfig).toHaveBeenCalledWith({
      minQuoteVolume24h: "12345678",
      minAbsFundingRate: "0.00051234",
    });

    failSave = false;
    fireEvent.click(screen.getByTestId("scanner-cfg-save"));
    await waitFor(() => expect(screen.getByText(/已保存|Saved/)).toBeTruthy());

    // C13: Editing another field while save is in flight preserves the new dirty edit after save resolves
    let resolveInFlight!: () => void;
    updateScannerConfig.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolveInFlight = r;
        }),
    );
    fireEvent.change(screen.getByTestId("scanner-cfg-max-pool"), { target: { value: "60" } });
    fireEvent.click(screen.getByTestId("scanner-cfg-save"));
    fireEvent.change(screen.getByTestId("scanner-cfg-top-vol"), { target: { value: "25" } });
    resolveInFlight!();
    await waitFor(() => expect(screen.queryByText(/已保存|Saved/)).toBeNull());
    fireEvent.click(screen.getByTestId("scanner-cfg-save"));
    await waitFor(() =>
      expect(updateScannerConfig).toHaveBeenLastCalledWith({ topVolumeCount: 25 }),
    );
  });

  it("prevents stale watchlist alert list responses from reverting paused or deactivated rules", () => {
    const baseRule = {
      watchlistAlertId: "wa-1",
      name: "Breakout",
      target: { kind: "dynamic_candidate_pool" as const },
      timeframe: "5m" as const,
      condition: { kind: "price_cross_above" as const, threshold: assertDecimalStr("100") },
      source: "HUMAN" as const,
      enabled: false,
      status: "paused" as const,
      perInstrumentCooldownMs: 900_000,
      batchWindowMs: 10_000,
      rateLimitWindowMs: 180_000,
      maxTriggersPerWindow: 30,
      createdTs: 1_000,
      updatedTs: 2_000,
    };
    const staleActive = { ...baseRule, enabled: true, status: "active" as const, updatedTs: 1_500 };
    const mergedPaused = mergeWatchlistAlertsList([baseRule], [staleActive], new Map());
    expect(mergedPaused).toHaveLength(1);
    expect(mergedPaused[0]!.status).toBe("paused");

    const deactVersions = new Map([["wa-1", 2_500]]);
    const mergedDeact = mergeWatchlistAlertsList([], [staleActive], deactVersions);
    expect(mergedDeact).toHaveLength(0);

    const remoteRemoved = { ...baseRule, watchlistAlertId: "wa-remote-gone", updatedTs: 1_000 };
    const reconciled = reconcileAuthoritativeWatchlistAlerts(
      [baseRule, remoteRemoved],
      [staleActive],
      new Map(),
    );
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]!.watchlistAlertId).toBe("wa-1");
    expect(reconciled[0]!.status).toBe("paused");
  });

  it("rejects stale scannerConfig and candidatePool snapshots based on timestamps", () => {
    const newerCfg = {
      enabled: true,
      venues: ["binance" as const, "okx" as const],
      refreshIntervalMs: 60_000,
      topVolumeCount: 20,
      anomalyCount: 10,
      maxPoolSize: 30,
      minQuoteVolume24h: assertDecimalStr("5000000"),
      minAbsPriceChangePct24h: assertDecimalStr("5"),
      minAbsFundingRate: assertDecimalStr("0.0005"),
      updatedTs: 5_000,
    };
    const staleCfg = { ...newerCfg, maxPoolSize: 99, updatedTs: 4_000 };
    expect(pickLatestScannerConfig(newerCfg, staleCfg)?.maxPoolSize).toBe(30);
    expect(pickLatestScannerConfig(staleCfg, newerCfg)?.maxPoolSize).toBe(30);

    const newerPool = {
      refreshedTs: 10_000,
      nextRefreshTs: 70_000,
      config: newerCfg,
      entries: [],
      addedInstrumentIds: [],
      removedInstrumentIds: [],
      totalUniverseCount: 1,
    };
    const stalePool = { ...newerPool, refreshedTs: 9_000, totalUniverseCount: 5 };
    const tieStaleCfgPool = { ...newerPool, config: staleCfg, totalUniverseCount: 8 };
    expect(pickLatestCandidatePool(newerPool, stalePool)?.totalUniverseCount).toBe(1);
    expect(pickLatestCandidatePool(newerPool, tieStaleCfgPool)?.totalUniverseCount).toBe(1);

    // Failed concurrent refresh (seq=2 never calls apply) must not drop updateScannerConfig's v2 pool (seq=1)
    let cfgState = applyVersionedScannerConfig(
      { value: staleCfg, appliedSeq: 0 },
      newerCfg,
      1,
    );
    let poolState = applyVersionedCandidatePool(
      { value: stalePool, appliedSeq: 0 },
      newerPool,
      1,
    );
    expect(cfgState.value?.updatedTs).toBe(5_000);
    expect(poolState.value?.refreshedTs).toBe(10_000);
    expect(poolState.appliedSeq).toBe(1);

    // Tie on equal server version rejects lower incomingSeq, while strictly newer version wins even with lower seq
    const tiedCfg = { ...newerCfg, maxPoolSize: 77 };
    const tiedPool = { ...newerPool, totalUniverseCount: 77 };
    cfgState = applyVersionedScannerConfig(cfgState, tiedCfg, 2);
    poolState = applyVersionedCandidatePool(poolState, tiedPool, 2);
    expect(cfgState.appliedSeq).toBe(2);
    expect(poolState.appliedSeq).toBe(2);
    const staleTieCfg = { ...newerCfg, maxPoolSize: 12 };
    const staleTiePool = { ...newerPool, totalUniverseCount: 12 };
    expect(applyVersionedScannerConfig(cfgState, staleTieCfg, 1).value?.maxPoolSize).toBe(77);
    expect(applyVersionedCandidatePool(poolState, staleTiePool, 1).value?.totalUniverseCount).toBe(77);
    const v3Cfg = { ...newerCfg, updatedTs: 6_000, maxPoolSize: 44 };
    const v3Pool = { ...newerPool, refreshedTs: 11_000, totalUniverseCount: 44 };
    expect(applyVersionedScannerConfig(cfgState, v3Cfg, 1).value?.maxPoolSize).toBe(44);
    expect(applyVersionedCandidatePool(poolState, v3Pool, 1).value?.totalUniverseCount).toBe(44);
  });

  it("prevents stale watchlist lists from resurrecting deactivated watchlists and merges alert batches by batchId", () => {
    const activeNewer: ObservationWatchlist = {
      watchlistId: "wl-1",
      name: "Newer",
      source: "HUMAN",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
      createdTs: 1_000,
      updatedTs: 3_000,
      active: true,
    };
    const staleOlder: ObservationWatchlist = { ...activeNewer, name: "Older", updatedTs: 2_000 };
    const remoteRemoved: ObservationWatchlist = { ...activeNewer, watchlistId: "wl-gone", updatedTs: 1_000 };

    const merged = mergeWatchlistsList([activeNewer], [staleOlder], new Map([["wl-deact", 2_500]]));
    expect(merged[0]!.name).toBe("Newer");

    const deactRevive: ObservationWatchlist = { ...activeNewer, watchlistId: "wl-deact", updatedTs: 2_000 };
    const reconciled = reconcileAuthoritativeWatchlists(
      [activeNewer, remoteRemoved],
      [staleOlder, deactRevive],
      new Map([["wl-deact", 2_500]]),
    );
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]!.watchlistId).toBe("wl-1");
    expect(reconciled[0]!.name).toBe("Newer");

    // Monotonic same-ms patch (updatedTs bumped by +1) resists stale pre-patch snapshot
    const patchedSameMs: ObservationWatchlist = {
      ...activeNewer,
      name: "Patched",
      instrumentIds: ["BINANCE:BTC-USDT-PERP", "OKX:SOL-USDT-PERP"],
      updatedTs: 3_001,
    };
    const mergedSameMs = mergeWatchlistsList([patchedSameMs], [activeNewer], new Map());
    expect(mergedSameMs[0]!.instrumentIds).toEqual(["BINANCE:BTC-USDT-PERP", "OKX:SOL-USDT-PERP"]);
    const reconciledSameMs = reconcileAuthoritativeWatchlists(
      [patchedSameMs],
      [activeNewer],
      new Map(),
    );
    expect(reconciledSameMs[0]!.instrumentIds).toEqual([
      "BINANCE:BTC-USDT-PERP",
      "OKX:SOL-USDT-PERP",
    ]);

    const olderBatch = {
      batchId: "b-old",
      watchlistAlertId: "wa-1",
      watchlistAlertName: "R",
      target: { kind: "dynamic_candidate_pool" as const },
      timeframe: "1m" as const,
      source: "HUMAN" as const,
      windowStartedTs: 1_000,
      windowEndedTs: 2_000,
      hits: [],
      suppressedCount: 0,
      summaryMessage: "old",
    };
    const newerSseBatch = { ...olderBatch, batchId: "b-new", windowEndedTs: 5_000, summaryMessage: "new" };
    const mergedBatches = mergeWatchlistAlertBatches([newerSseBatch], [olderBatch, newerSseBatch], 50);
    expect(mergedBatches.map((b) => b.batchId)).toEqual(["b-new", "b-old"]);
  });
});
