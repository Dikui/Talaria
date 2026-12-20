// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type ObservationWatchlist,
  type WakeupEvent,
  type WatchlistAlertBatchEvent,
  type WatchlistAlertRule,
} from "@talaria/types";
import { AlertsAuditPanel } from "../src/renderer/components/AlertsAuditPanel.js";
import {
  WakeupCollabBar,
  buildWakeupClipboardPacket,
} from "../src/renderer/components/WakeupCollabBar.js";
import {
  WorkbenchContext,
  type WorkbenchContextValue,
} from "../src/renderer/context/WorkbenchContext.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";

afterEach(() => {
  cleanup();
});

const WATCHLISTS: readonly ObservationWatchlist[] = [
  {
    watchlistId: "wl-main",
    name: "Core Perps",
    source: "HUMAN",
    instrumentIds: ["BINANCE:BTC-USDT-PERP", "OKX:SOL-USDT-PERP"],
    active: true,
    createdTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
  },
];

const RULES: readonly WatchlistAlertRule[] = [
  {
    watchlistAlertId: "walert-human-1",
    name: "Breakout Pool",
    target: { kind: "dynamic_candidate_pool" },
    timeframe: "15m",
    condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
    source: "HUMAN",
    status: "active",
    enabled: true,
    perInstrumentCooldownMs: 900_000,
    batchWindowMs: 10_000,
    rateLimitWindowMs: 180_000,
    maxTriggersPerWindow: 30,
    createdTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
  },
  {
    watchlistAlertId: "walert-ai-1",
    name: "AI Momentum",
    target: { kind: "watchlist", watchlistId: "wl-main" },
    timeframe: "1h",
    condition: { kind: "price_cross_below", threshold: assertDecimalStr("80") },
    source: "AI",
    status: "active",
    enabled: true,
    perInstrumentCooldownMs: 900_000,
    batchWindowMs: 10_000,
    rateLimitWindowMs: 180_000,
    maxTriggersPerWindow: 30,
    createdTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
  },
];

const BATCHES: readonly WatchlistAlertBatchEvent[] = [
  {
    batchId: "wbatch-1",
    watchlistAlertId: "walert-human-1",
    watchlistAlertName: "Breakout Pool",
    target: { kind: "dynamic_candidate_pool" },
    timeframe: "15m",
    source: "HUMAN",
    windowStartedTs: 1_700_000_000_000,
    windowEndedTs: 1_700_000_010_000,
    suppressedCount: 2,
    summaryMessage: "Breakout Pool matched 2 instruments",
    hits: [
      {
        triggerId: "wtrig-1",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        snapshotId: "snap-btc-batch",
        triggerPrice: assertDecimalStr("95100"),
        tsTriggered: 1_700_000_001_000,
        message: "Price crossed above 100",
      },
      {
        triggerId: "wtrig-2",
        instrumentId: "OKX:SOL-USDT-PERP",
        snapshotId: "snap-sol-batch",
        triggerPrice: assertDecimalStr("210"),
        tsTriggered: 1_700_000_005_000,
        message: "Price crossed above 100",
      },
    ],
  },
];

function makeContext(overrides: Partial<WorkbenchContextValue> = {}): WorkbenchContextValue {
  const locale = overrides.locale ?? "zh-CN";
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    activeInstrument: null,
    activeVenue: "binance",
    timeframe: "15m",
    venues: [],
    venueCapabilities: [],
    instruments: [],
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
    pinnedCollectors: [],
    watchlists: WATCHLISTS,
    watchlistAlerts: RULES,
    watchlistAlertBatches: BATCHES,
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
    audits: [],
    inspectedSnapshot: null,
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
    inspectSnapshot: vi.fn(async () => {}),
    clearInspectedSnapshot: vi.fn(),
    triggerLatchingStop: vi.fn(async () => {}),
    releaseLatchingStop: vi.fn(async () => {}),
    openDownloadsModal: vi.fn(),
    enqueueDownloadJob: vi.fn(async () => ({}) as never),
    controlDownloadJob: vi.fn(async () => {}),
    refreshLocalDatasets: vi.fn(async () => {}),
    syncLocalDatasets: vi.fn(async () => ({}) as never),
    togglePinnedCollector: vi.fn(async () => {}),
    refreshAll: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("Watchlist Alerts & Batch Wakeup UI", () => {
  it("supports prefill auto-switch, creating Watchlist Alert rules, source isolation, and lifecycle actions", async () => {
    const createWatchlistAlertRule = vi.fn(async () => {});
    const pauseWatchlistAlertRule = vi.fn(async () => {});
    const deactivateWatchlistAlertRule = vi.fn(async () => {});
    const clearWatchlistAlertPrefill = vi.fn();

    render(
      <WorkbenchContext.Provider
        value={makeContext({
          watchlistAlertPrefill: {
            target: { kind: "watchlist", watchlistId: "wl-main" },
            suggestedName: "Prefilled List Watch",
            nonce: 1,
          },
          createWatchlistAlertRule,
          pauseWatchlistAlertRule,
          deactivateWatchlistAlertRule,
          clearWatchlistAlertPrefill,
        })}
      >
        <AlertsAuditPanel section="alerts" />
      </WorkbenchContext.Provider>,
    );

    // Prefill automatically switched to watchlist tab
    expect(screen.getByTestId("watchlist-alerts-section")).toBeTruthy();
    expect(screen.getByTestId("watchlist-alert-prefill-badge")).toBeTruthy();

    fireEvent.change(screen.getByTestId("watchlist-alert-threshold"), {
      target: { value: "120" },
    });
    fireEvent.change(screen.getByTestId("watchlist-alert-cooldown"), {
      target: { value: "20" },
    });
    fireEvent.change(screen.getByTestId("watchlist-alert-batch-sec"), {
      target: { value: "12" },
    });
    fireEvent.change(screen.getByTestId("watchlist-alert-rate-max"), {
      target: { value: "15" },
    });
    fireEvent.click(screen.getByTestId("watchlist-alert-submit"));

    expect(createWatchlistAlertRule).toHaveBeenCalledWith({
      name: "Prefilled List Watch",
      target: { kind: "watchlist", watchlistId: "wl-main" },
      timeframe: "15m",
      condition: { kind: "price_cross_above", threshold: "120" },
      perInstrumentCooldownMs: 1_200_000,
      batchWindowMs: 12_000,
      rateLimitWindowMs: 180_000,
      maxTriggersPerWindow: 15,
    });
    await waitFor(() => expect(clearWatchlistAlertPrefill).toHaveBeenCalledTimes(1));

    // HUMAN rule shows pause/disable buttons; AI rule is read-only
    fireEvent.click(screen.getByTestId("pause-walert-walert-human-1"));
    expect(pauseWatchlistAlertRule).toHaveBeenCalledWith("walert-human-1");
    fireEvent.click(screen.getByTestId("disable-walert-walert-human-1"));
    expect(deactivateWatchlistAlertRule).toHaveBeenCalledWith("walert-human-1");

    expect(screen.queryByTestId("pause-walert-walert-ai-1")).toBeNull();
    expect(screen.getByTestId("walert-scope-hint-walert-ai-1")).toBeTruthy();
  });

  it("renders multi-hit batch trigger cards with per-symbol snapshot replay buttons", () => {
    const inspectSnapshot = vi.fn(async () => {});
    render(
      <WorkbenchContext.Provider value={makeContext({ inspectSnapshot })}>
        <AlertsAuditPanel section="triggers" />
      </WorkbenchContext.Provider>,
    );

    const card = screen.getByTestId("watchlist-batch-card-wbatch-1");
    expect(card.textContent).toContain("批量命中 2 币");
    expect(card.textContent).toContain("已抑制 2 次");

    fireEvent.click(screen.getByTestId("watchlist-batch-replay-snap-sol-batch"));
    expect(inspectSnapshot).toHaveBeenCalledWith(
      "snap-sol-batch",
      expect.objectContaining({ triggerPrice: "210" }),
    );
  });

  it("renders batch wakeup hits in WakeupCollabBar and includes them in clipboard packet", () => {
    const onInspectSnapshot = vi.fn(async () => {});
    const batchWakeup: WakeupEvent = {
      wakeupId: "wk-batch-1",
      source: "SCRIPT",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      snapshotId: "snap-btc-batch",
      cutoffTs: 1_700_000_010_000,
      analysisMode: "LIVE",
      anchor: {
        kind: "single_bar",
        startTs: 1_700_000_001_000,
        endTs: 1_700_000_001_000,
        barCount: 1,
        price: assertDecimalStr("95100"),
        label: "Breakout Pool matched 2 instruments",
      },
      status: "WAITING_AGENT",
      watchlistAlertId: "walert-human-1",
      batchId: "wbatch-1",
      suppressedCount: 2,
      batchHits: [
        {
          triggerId: "wtrig-1",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          snapshotId: "snap-btc-batch",
          triggerPrice: assertDecimalStr("95100"),
          tsTriggered: 1_700_000_001_000,
          message: "Price crossed above 100",
        },
        {
          triggerId: "wtrig-2",
          instrumentId: "OKX:SOL-USDT-PERP",
          snapshotId: "snap-sol-batch",
          triggerPrice: assertDecimalStr("210"),
          tsTriggered: 1_700_000_005_000,
          message: "Price crossed above 100",
        },
      ],
      createdTs: 1_700_000_010_000,
      updatedTs: 1_700_000_010_000,
    };

    render(
      <WakeupCollabBar
        locale="zh-CN"
        theme="dark"
        instrumentId="BINANCE:BTC-USDT-PERP"
        timeframe="15m"
        latestBarTs={1_700_000_010_000}
        selection={null}
        pickMode="off"
        onPickModeChange={() => {}}
        onClearSelection={() => {}}
        gatewayClient={{} as TalariaGatewayClient}
        wakeupFocus={{ status: "WAITING_AGENT", activeWakeup: batchWakeup, waitingCount: 1 }}
        recentWakeups={[batchWakeup]}
        onInspectSnapshot={onInspectSnapshot}
      />,
    );

    expect(screen.getByTestId("wakeup-focus-batch-badge").textContent).toContain("2");
    fireEvent.click(screen.getByTestId("wakeup-history-toggle"));
    fireEvent.click(screen.getByTestId("wakeup-batch-hit-snap-sol-batch"));
    expect(onInspectSnapshot).toHaveBeenCalledWith("snap-sol-batch");

    const zhPacket = buildWakeupClipboardPacket(batchWakeup, "zh-CN");
    expect(zhPacket).toContain("批量命中 (2)");
    expect(zhPacket).toContain("snap-sol-batch");
    const enPacket = buildWakeupClipboardPacket(batchWakeup, "en");
    expect(enPacket).toContain("Batch Hits (2)");
    expect(enPacket).toContain("snap-btc-batch");
  });

  it("preserves draft on failed watchlist alert save and switches back to single tab on indicatorAlertPrefill", async () => {
    const createWatchlistAlertRule = vi.fn(async () => {
      throw new Error("create rejected");
    });
    const clearWatchlistAlertPrefill = vi.fn();
    const { rerender } = render(
      <WorkbenchContext.Provider
        value={makeContext({
          watchlistAlertPrefill: {
            target: { kind: "watchlist", watchlistId: "wl-main" },
            suggestedName: "Keep Draft",
            nonce: 1,
          },
          createWatchlistAlertRule,
          clearWatchlistAlertPrefill,
        })}
      >
        <AlertsAuditPanel section="alerts" />
      </WorkbenchContext.Provider>,
    );

    fireEvent.change(screen.getByTestId("watchlist-alert-threshold"), {
      target: { value: "250" },
    });
    fireEvent.click(screen.getByTestId("watchlist-alert-submit"));
    await waitFor(() => expect(screen.getByText("create rejected")).toBeTruthy());
    expect((screen.getByTestId("watchlist-alert-name") as HTMLInputElement).value).toBe(
      "Keep Draft",
    );
    expect((screen.getByTestId("watchlist-alert-threshold") as HTMLInputElement).value).toBe(
      "250",
    );
    expect(clearWatchlistAlertPrefill).not.toHaveBeenCalled();

    rerender(
      <WorkbenchContext.Provider
        value={makeContext({
          indicatorAlertPrefill: {
            pluginId: "rsi",
            seriesKey: "rsi",
            op: "cross_above",
            params: { period: 14 },
            nonce: 2,
          },
          clearWatchlistAlertPrefill,
        })}
      >
        <AlertsAuditPanel section="alerts" />
      </WorkbenchContext.Provider>,
    );
    await waitFor(() => expect(screen.queryByTestId("watchlist-alerts-section")).toBeNull());
    expect(clearWatchlistAlertPrefill).toHaveBeenCalledTimes(1);
  });
});
