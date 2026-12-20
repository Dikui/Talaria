// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type Instrument,
  type ObservationWatchlist,
  type PositionRound,
} from "@talaria/types";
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

    // Toggle Pinned Collector via pinned section chip or row button
    fireEvent.click(screen.getByTestId("watchlist-unpin-chip-BINANCE:BTC-USDT-PERP"));
    expect(togglePinnedCollector).toHaveBeenCalledWith("BINANCE:BTC-USDT-PERP");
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
});
