// @vitest-environment jsdom
/**
 * Component and adapter tests for ChartSurfaceAdapter and Talaria Workbench UI.
 * Provenance: Ticket 06, docs/architecture.md §4.4, THIRD_PARTY_NOTICES.md.
 * Scale: medium | Kind: spec
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  TIMEFRAMES,
  assertDecimalStr,
  type AlertRule,
  type AlertTriggerEvent,
  type AuditRecord,
  type BarRecord,
  type ChartOverlay,
  type CoreEvent,
  type CoreIndicatorPoint,
  type DerivativeKind,
  type DerivativeRecord,
  type DownloadJob,
  type EvidenceSnapshot,
  type FeedStreamStatus,
  type Instrument,
  type LiquidationRecord,
  type LocalDatasetSummary,
  type MicrostructureCoverageNotice,
  type OrderBookSummaryRecord,
  type PointInTimeView,
  type ProposalDraft,
  type SnapshotReplayPayload,
  type SystemTradingMode,
  type VenueDataCapability,
  type VenueDescriptor,
  type ViewingCacheStats,
} from "@talaria/types";
import { ChartSurfaceAdapter } from "../src/chart/ChartSurfaceAdapter.js";
import { App } from "../src/renderer/App.js";
import { WORKBENCH_LAYOUT_STORAGE_KEY } from "../src/renderer/components/ChartWorkspace.js";
import {
  GatewayHttpError,
  type ChartStateResponse,
  type PluginDescriptor,
  type TalariaGatewayClient,
} from "../src/renderer/lib/gateway-client.js";
import { localizePluginDisplayName } from "../src/renderer/lib/i18n.js";

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

function makeSampleBars(instrumentId = "BINANCE:BTC-USDT-PERP"): BarRecord[] {
  const baseTs = 1_700_000_000_000;
  return [0, 1, 2, 3, 4].map((i) => ({
    instrumentId,
    timeframe: "1m",
    tsEvent: baseTs + i * 60_000,
    tsAvailable: baseTs + (i + 1) * 60_000,
    open: assertDecimalStr(String(50000 + i * 10)),
    high: assertDecimalStr(String(50025 + i * 10)),
    low: assertDecimalStr(String(49985 + i * 10)),
    close: assertDecimalStr(String(50015 + i * 10)),
    volume: assertDecimalStr("10.0"),
    quoteVolume: assertDecimalStr("500150"),
    takerBuyVolume: assertDecimalStr("5.8"),
    isClosed: true,
  }));
}

function makeSampleOverlays(bars: readonly BarRecord[]): ChartOverlay[] {
  const baseTs = bars[0]!.tsEvent;
  const instId = bars[0]!.instrumentId;
  return [
    {
      overlayId: "ov-key-1",
      instrumentId: instId,
      timeframe: "1m",
      kind: "key_level",
      source: "HUMAN",
      title: "Human Support 50000",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50000.0"),
        startTs: baseTs,
      },
      lineage: [],
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    },
    {
      overlayId: "ov-zone-1",
      instrumentId: instId,
      timeframe: "1m",
      kind: "zone",
      source: "DETERMINISTIC",
      title: "Bullish FVG",
      geometry: {
        kind: "zone",
        lowerPrice: assertDecimalStr("49990.0"),
        upperPrice: assertDecimalStr("50010.0"),
        startTs: bars[1]!.tsEvent,
        endTs: bars[3]!.tsEvent,
      },
      lineage: [],
      pluginId: "structure.fvg",
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    },
    {
      overlayId: "ov-trend-1",
      instrumentId: instId,
      timeframe: "1m",
      kind: "trendline",
      source: "AGENT",
      title: "Agent Ascending Trendline",
      geometry: {
        kind: "trendline",
        start: { ts: baseTs, price: assertDecimalStr("49995.0") },
        end: { ts: bars[4]!.tsEvent, price: assertDecimalStr("50035.0") },
        extendRight: true,
      },
      lineage: [],
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    },
  ];
}

function makeFakeGatewayClient(overrides?: {
  mode?: SystemTradingMode;
  drafts?: ProposalDraft[];
  alerts?: AlertRule[];
  triggers?: AlertTriggerEvent[];
  plugins?: PluginDescriptor[];
  emptyMicrostructureFor?: readonly string[];
  localDatasets?: LocalDatasetSummary[];
  viewingCacheStats?: ViewingCacheStats;
  snapshots?: EvidenceSnapshot[];
}) {
  const bars = makeSampleBars();
  let overlays = makeSampleOverlays(bars);
  let pinnedCollectors: string[] = [];
  const latestOrderBookByInstrument: Record<string, OrderBookSummaryRecord | null> = {
    "BINANCE:BTC-USDT-PERP": {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      tsEvent: 1_700_000_240_000,
      tsAvailable: 1_700_000_240_100,
      bestBid: assertDecimalStr("50050.0"),
      bestAsk: assertDecimalStr("50052.0"),
      spreadBps: assertDecimalStr("0.40"),
      bidDepth05Pct: assertDecimalStr("1200000"),
      askDepth05Pct: assertDecimalStr("950000"),
      obi05Pct: assertDecimalStr("0.1163"),
      bidDepth20Pct: assertDecimalStr("4500000"),
      askDepth20Pct: assertDecimalStr("4100000"),
      obi20Pct: assertDecimalStr("0.0465"),
      wallBandPct: assertDecimalStr("0.05"),
      bidWallPrice: assertDecimalStr("49950.0"),
      bidWallNotional: assertDecimalStr("860000"),
      askWallPrice: assertDecimalStr("50340.0"),
      askWallNotional: assertDecimalStr("790000"),
    },
    "OKX:BTC-USDT-PERP": {
      instrumentId: "OKX:BTC-USDT-PERP",
      tsEvent: 1_700_000_240_000,
      tsAvailable: 1_700_000_240_100,
      bestBid: assertDecimalStr("50050.0"),
      bestAsk: assertDecimalStr("50052.0"),
      spreadBps: assertDecimalStr("0.40"),
      bidDepth05Pct: assertDecimalStr("1200000"),
      askDepth05Pct: assertDecimalStr("950000"),
      obi05Pct: assertDecimalStr("0.1163"),
      bidDepth20Pct: assertDecimalStr("4500000"),
      askDepth20Pct: assertDecimalStr("4100000"),
      obi20Pct: assertDecimalStr("0.0465"),
      wallBandPct: assertDecimalStr("0.05"),
      bidWallPrice: assertDecimalStr("49950.0"),
      bidWallNotional: assertDecimalStr("860000"),
      askWallPrice: assertDecimalStr("50340.0"),
      askWallNotional: assertDecimalStr("790000"),
    },
  };
  const recentLiquidationsByInstrument: Record<string, LiquidationRecord[]> = {
    "BINANCE:BTC-USDT-PERP": [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        tsEvent: 1_700_000_210_000,
        tsAvailable: 1_700_000_210_200,
        side: "long",
        price: assertDecimalStr("49980.0"),
        qty: assertDecimalStr("4.400"),
        notional: assertDecimalStr("219912"),
        source: "ws",
        eventId: "wb-liq-1",
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        tsEvent: 1_700_000_230_000,
        tsAvailable: 1_700_000_230_200,
        side: "short",
        price: assertDecimalStr("50120.0"),
        qty: assertDecimalStr("2.500"),
        notional: assertDecimalStr("125300"),
        source: "ws",
        eventId: "wb-liq-2",
      },
    ],
  };
  let mode: SystemTradingMode = overrides?.mode ?? "ANALYSIS_ONLY";
  let drafts: ProposalDraft[] = overrides?.drafts ?? [
    {
      draftId: "draft-long-1",
      source: "AGENT",
      principal: "EXTERNAL_AGENT",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      snapshotId: "snap-1234",
      kind: "chart_overlay",
      title:
        "ExtremelyLongAgentProposalTitleWithoutSpacesToVerifyOverflowWrapAnywhereWorksProperlyInNarrowDockviewCards",
      rationale:
        "Multi-sentence agent rationale referencing historical sweep and liquidity absorption across closed bars.",
      evidenceRefs: ["bar:1700000180000", "scan:ema-retest"],
      payload: {
        kind: "key_level",
        price: assertDecimalStr("50120.0"),
        startTs: bars[0]!.tsEvent,
      },
      status: "PENDING_REVIEW",
      createdTs: 1_700_000_240_000,
    },
  ];
  let alerts: AlertRule[] = overrides?.alerts ?? [
    {
      alertId: "alert-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      name: "Breakout above 50100",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("50100.0") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    },
  ];
  const triggers: AlertTriggerEvent[] = overrides?.triggers ?? [
    {
      triggerId: "trig-1",
      alertId: "alert-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      snapshotId: "snap-1234",
      triggerPrice: assertDecimalStr("50105.0"),
      tsTriggered: 1_700_000_240_000,
      message: "Crossed above 50100.0",
    },
  ];
  let plugins: PluginDescriptor[] = overrides?.plugins ?? [
    {
      manifest: {
        id: "structure.swing-key-level",
        version: "0.1.0",
        kind: "structure",
        displayName: "Swing Key Levels",
        paramsSchema: {
          confirmBars: {
            type: "integer",
            label: "Confirmation Bars",
            defaultValue: 3,
            min: 1,
            max: 50,
          },
        },
      },
      config: {
        pluginId: "structure.swing-key-level",
        enabled: true,
        params: { confirmBars: 3 },
        updatedTs: 1_700_000_000_000,
      },
    },
    {
      manifest: {
        id: "indicator.orderflow-cvd",
        version: "0.1.0",
        kind: "indicator",
        displayName: "Taker Volume & CVD",
        paramsSchema: {},
        seriesSchema: {
          delta: { label: "Delta", pane: "subpane", style: "histogram" },
          cvd: { label: "CVD", pane: "subpane", style: "line" },
        },
      },
      config: {
        pluginId: "indicator.orderflow-cvd",
        enabled: true,
        params: {},
        updatedTs: 1_700_000_000_000,
      },
    },
  ];
  const venues: VenueDescriptor[] = [
    {
      venue: "binance",
      displayName: "Binance",
      shortName: "Binance",
      category: "crypto",
      supportedContractTypes: ["perpetual", "spot"],
      status: "ACTIVE",
    },
    {
      venue: "okx",
      displayName: "OKX",
      shortName: "OKX",
      category: "crypto",
      supportedContractTypes: ["perpetual", "spot"],
      status: "ACTIVE",
    },
    {
      venue: "bybit",
      displayName: "Bybit",
      shortName: "Bybit",
      category: "crypto",
      supportedContractTypes: ["perpetual", "spot"],
      status: "RESERVED",
    },
  ];
  const venueCapabilities: VenueDataCapability[] = [
    {
      venue: "binance",
      displayName: "Binance",
      status: "ACTIVE",
      supportedContractTypes: ["perpetual", "spot"],
      bars: {
        supportedTimeframes: [...TIMEFRAMES],
        earliestPerpHistoryTs: Date.UTC(2019, 8, 1),
        earliestSpotHistoryTs: Date.UTC(2017, 7, 1),
        supportsTakerBuyInBars: true,
        note: "Binance multi-year klines",
      },
      derivatives: [
        {
          kind: "funding_rate",
          downloadable: true,
          tier: "FULL_HISTORY",
          granularities: [{ granularity: "settlement", earliestHistoryTs: Date.UTC(2019, 8, 1) }],
          earliestHistoryTs: Date.UTC(2019, 8, 1),
          summaryNote: "Per-settlement funding",
        },
        {
          kind: "mark_price",
          downloadable: true,
          tier: "FULL_HISTORY",
          granularities: ["1m", "5m", "15m", "1h", "1w", "1M"].map((granularity) => ({
            granularity,
            earliestHistoryTs: Date.UTC(2019, 8, 1),
          })),
          earliestHistoryTs: Date.UTC(2019, 8, 1),
          summaryNote: "Mark price klines",
        },
        {
          kind: "open_interest",
          downloadable: true,
          tier: "FULL_HISTORY",
          granularities: [
            { granularity: "5m", earliestHistoryTs: Date.UTC(2020, 8, 1) },
            { granularity: "15m", maxLookbackDays: 30 },
            { granularity: "1h", maxLookbackDays: 30 },
            { granularity: "1d", maxLookbackDays: 30 },
          ],
          earliestHistoryTs: Date.UTC(2020, 8, 1),
          summaryNote: "5m OI since 2020-09-01; 15m..1d 30d",
        },
      ],
      microstructure: [
        {
          kind: "liquidations",
          realtimeOnly: true,
          includedInHistoricalDownload: false,
          persistedForEvidenceSnapshot: true,
          note: "Realtime only",
        },
        {
          kind: "orderbook_summary",
          realtimeOnly: true,
          includedInHistoricalDownload: false,
          persistedForEvidenceSnapshot: true,
          note: "Realtime 1m snapshots only",
        },
      ],
      summaryNote: "Binance capability",
    },
    {
      venue: "okx",
      displayName: "OKX",
      status: "ACTIVE",
      supportedContractTypes: ["perpetual", "spot"],
      bars: {
        supportedTimeframes: TIMEFRAMES.filter((tf) => tf !== "8h"),
        earliestPerpHistoryTs: Date.UTC(2019, 8, 1),
        earliestSpotHistoryTs: Date.UTC(2018, 0, 1),
        supportsTakerBuyInBars: false,
        note: "OKX multi-year klines",
      },
      derivatives: [
        {
          kind: "funding_rate",
          downloadable: true,
          tier: "FULL_HISTORY",
          granularities: [{ granularity: "settlement", earliestHistoryTs: Date.UTC(2019, 8, 1) }],
          earliestHistoryTs: Date.UTC(2019, 8, 1),
          summaryNote: "Funding",
        },
        {
          kind: "open_interest",
          downloadable: true,
          tier: "BOUNDED_LOOKBACK",
          granularities: [
            { granularity: "5m", maxLookbackDays: 5, maxPoints: 1_440 },
            { granularity: "15m", maxLookbackDays: 15, maxPoints: 1_440 },
            { granularity: "1h", maxLookbackDays: 60, maxPoints: 1_440 },
            { granularity: "4h", maxLookbackDays: 240, maxPoints: 1_440 },
            { granularity: "1d", maxLookbackDays: 1_440, maxPoints: 1_440 },
          ],
          maxLookbackDays: 1_440,
          summaryNote: "1,440 pt cap",
        },
        {
          kind: "taker_buy_volume",
          downloadable: true,
          tier: "BOUNDED_LOOKBACK",
          granularities: [
            { granularity: "5m", maxLookbackDays: 5, maxPoints: 1_440 },
            { granularity: "15m", maxLookbackDays: 15, maxPoints: 1_440 },
            { granularity: "1h", maxLookbackDays: 60, maxPoints: 1_440 },
            { granularity: "4h", maxLookbackDays: 240, maxPoints: 1_440 },
            { granularity: "1d", maxLookbackDays: 1_440, maxPoints: 1_440 },
          ],
          maxLookbackDays: 1_440,
          summaryNote: "5m..1d (1,440 pt cap)",
        },
      ],
      microstructure: [
        {
          kind: "liquidations",
          realtimeOnly: true,
          includedInHistoricalDownload: false,
          persistedForEvidenceSnapshot: true,
          note: "Realtime only",
        },
        {
          kind: "orderbook_summary",
          realtimeOnly: true,
          includedInHistoricalDownload: false,
          persistedForEvidenceSnapshot: true,
          note: "Realtime 1m snapshots only",
        },
      ],
      summaryNote: "OKX capability",
    },
  ];
  let instruments: Instrument[] = [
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
      instrumentId: "OKX:BTC-USDT-PERP",
      venue: "okx",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      fundingIntervalHours: 4,
      active: true,
    },
    {
      instrumentId: "OKX:ETH-USDT-PERP",
      venue: "okx",
      symbol: "ETH/USDT:USDT",
      baseAsset: "ETH",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.01"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 2,
      qtyScale: 3,
      active: true,
    },
  ];
  const discoverableMarkets: Instrument[] = [
    ...instruments,
    {
      instrumentId: "OKX:SOL-USDT-PERP",
      venue: "okx",
      symbol: "SOL/USDT:USDT",
      baseAsset: "SOL",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.01"),
      qtyStep: assertDecimalStr("0.01"),
      priceScale: 2,
      qtyScale: 2,
      active: true,
    },
    {
      instrumentId: "OKX:SOL-USDT-SPOT",
      venue: "okx",
      symbol: "SOL/USDT",
      baseAsset: "SOL",
      quoteAsset: "USDT",
      contractType: "spot",
      priceTick: assertDecimalStr("0.01"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 2,
      qtyScale: 3,
      active: true,
    },
    {
      instrumentId: "BINANCE:SOL-USDT-PERP",
      venue: "binance",
      symbol: "SOL/USDT:USDT",
      baseAsset: "SOL",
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
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 2,
      qtyScale: 3,
      active: true,
    },
  ];
  const audits: AuditRecord[] = [
    {
      requestId: "req-1",
      tsUtc: 1_700_000_240_000,
      principal: "EXTERNAL_AGENT",
      actorId: "agent-1",
      action: "draft.submit",
      resource: "draft:submit:OKX:BTC-USDT-PERP:chart_overlay",
      snapshotId: "snap-1234",
      decision: "ALLOW",
      reason: "Submitted chart_overlay draft",
    },
  ];

  const seriesByPlugin: Record<string, CoreIndicatorPoint[]> = {
    "indicator.orderflow-cvd": bars.map((bar, idx) => ({
      tsEvent: bar.tsEvent,
      values: {
        delta: assertDecimalStr(idx % 2 === 0 ? "1.6" : "-0.8"),
        cvd: assertDecimalStr(String(1.6 * (idx + 1))),
      },
    })),
  };

  const latestDerivatives: Record<string, Partial<Record<DerivativeKind, DerivativeRecord>>> = {
    "BINANCE:BTC-USDT-PERP": {
      mark_price: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "mark_price",
        tsEvent: 1_700_000_240_000,
        tsAvailable: 1_700_000_240_000,
        value: assertDecimalStr("50055.2"),
      },
      index_price: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "index_price",
        tsEvent: 1_700_000_240_000,
        tsAvailable: 1_700_000_240_000,
        value: assertDecimalStr("50042.0"),
      },
      premium_index: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "premium_index",
        tsEvent: 1_700_000_240_000,
        tsAvailable: 1_700_000_240_000,
        value: assertDecimalStr("0.00026"),
      },
      funding_rate: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "funding_rate",
        tsEvent: 1_700_000_240_000,
        tsAvailable: 1_700_000_240_000,
        value: assertDecimalStr("0.00015"),
        fundingIntervalHours: 8,
      },
      open_interest: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "open_interest",
        tsEvent: 1_700_000_240_000,
        tsAvailable: 1_700_000_240_000,
        value: assertDecimalStr("14250"),
      },
      open_interest_value: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "open_interest_value",
        tsEvent: 1_700_000_240_000,
        tsAvailable: 1_700_000_240_000,
        value: assertDecimalStr("713286600"),
      },
      top_long_short_position_ratio: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "top_long_short_position_ratio",
        tsEvent: 1_700_000_240_000,
        tsAvailable: 1_700_000_240_000,
        value: assertDecimalStr("1.28"),
      },
    },
  };
  const feedStatuses: FeedStreamStatus[] = [
    {
      streamKey: "bars:BINANCE:BTC-USDT-PERP:1m",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      kind: "bars",
      mode: "LIVE",
      reconnectAttempt: 0,
      gapCount: 0,
      updatedTs: 1_700_000_240_000,
    },
  ];
  let downloadJobs: DownloadJob[] = [];
  let localDatasets: LocalDatasetSummary[] = overrides?.localDatasets ?? [];
  let viewingCacheStats: ViewingCacheStats = overrides?.viewingCacheStats ?? {
    instrumentIds: [],
    instrumentCount: 0,
    barCount: 0,
    derivativeCount: 0,
    liquidationCount: 0,
    orderBookSummaryCount: 0,
    totalRowCount: 0,
    bytesOnDisk: 4096,
    maxRetentionDays: 7,
    maxBarsPerInstrument: 1000,
  };
  const listeners = new Set<(event: CoreEvent) => void>();
  let snapshots: EvidenceSnapshot[] = [...(overrides?.snapshots ?? [])];

  const calls = {
    setPluginConfig: vi.fn(),
    upsertOverlay: vi.fn(),
    editOverlayAsHuman: vi.fn(),
    reviewDraft: vi.fn(),
    upsertAlertRule: vi.fn(),
    releaseLatchingStop: vi.fn(),
    triggerLatchingStop: vi.fn(),
    freezeSnapshot: vi.fn(),
    listSnapshots: vi.fn(),
    getSnapshot: vi.fn(),
    replaySnapshot: vi.fn(),
    selectVenueInstrument: vi.fn(),
    setFocusedStreams: vi.fn(),
    enqueueDownloadJob: vi.fn(),
    controlDownloadJob: vi.fn(),
    listLocalDatasets: vi.fn(),
    syncLocalDatasets: vi.fn(),
    getViewingCacheStats: vi.fn(),
    clearViewingCache: vi.fn(),
    deleteArchivedDataset: vi.fn(),
    setPinnedCollectors: vi.fn(),
    discoverVenueInstruments: vi.fn(),
  };

  const client: TalariaGatewayClient = {
    getConnectionInfo: () => ({
      baseUrl: "http://127.0.0.1:4999",
      wsUrl: "ws://127.0.0.1:4999/ws/events",
      humanToken: "h-tok",
    }),
    listVenues: async () => venues,
    listVenueCapabilities: async () => venueCapabilities,
    discoverVenueInstruments: async (venue, options) => {
      calls.discoverVenueInstruments(venue, options);
      const q = options?.search?.trim().toLowerCase();
      return discoverableMarkets.filter((m) => {
        if (m.venue !== venue) return false;
        if (options?.contractType && m.contractType !== options.contractType) return false;
        if (!q) return true;
        return (
          m.instrumentId.toLowerCase().includes(q) ||
          m.symbol.toLowerCase().includes(q) ||
          m.baseAsset.toLowerCase().includes(q)
        );
      });
    },
    selectVenueInstrument: async (venue, instrumentId) => {
      calls.selectVenueInstrument(venue, instrumentId);
      const found = discoverableMarkets.find(
        (m) => m.venue === venue && m.instrumentId === instrumentId,
      )!;
      if (!instruments.some((i) => i.instrumentId === found.instrumentId)) {
        instruments = [...instruments, found];
      }
      return found;
    },
    listInstruments: async () => instruments,
    queryBars: async (instrumentId, timeframe) => ({
      instrument: instruments.find((i) => i.instrumentId === instrumentId) ?? instruments[0]!,
      timeframe,
      cutoffTs: bars[bars.length - 1]!.tsAvailable,
      bars,
      derivatives: [],
    }),
    computeChartState: async (instrumentId, timeframe): Promise<ChartStateResponse> => ({
      instrumentId,
      timeframe,
      cutoffTs: bars[bars.length - 1]!.tsAvailable,
      seriesByPlugin,
      seriesMetaByPlugin: {
        "indicator.orderflow-cvd": {
          delta: { label: "Delta", pane: "subpane", style: "histogram" },
          cvd: { label: "CVD", pane: "subpane", style: "line" },
        },
      },
      overlays: overlays.filter((o) => o.active),
      signals: [],
      activePlugins: plugins,
    }),
    listPlugins: async () => plugins,
    setPluginConfig: async (pluginId, input) => {
      calls.setPluginConfig(pluginId, input);
      const next = {
        pluginId,
        enabled: input.enabled,
        params: input.params,
        updatedTs: Date.now(),
      };
      plugins = plugins.map((p) => (p.manifest.id === pluginId ? { ...p, config: next } : p));
      return next;
    },
    listOverlays: async (_instrumentId, _timeframe, filter) =>
      overlays.filter((o) => {
        if (!filter?.includeInactive && !o.active) return false;
        if (filter?.outputSources && !filter.outputSources.includes(o.source)) return false;
        if (filter?.kinds && !filter.kinds.includes(o.kind)) return false;
        return true;
      }),
    upsertOverlay: async (overlay) => {
      calls.upsertOverlay(overlay);
      overlays = [...overlays, overlay];
      return overlay;
    },
    editOverlayAsHuman: async (overlayId, patch) => {
      calls.editOverlayAsHuman(overlayId, patch);
      const existing = overlays.find((o) => o.overlayId === overlayId)!;
      const nextOverlay: ChartOverlay = {
        ...existing,
        overlayId: `ov-human-${overlayId}`,
        source: "HUMAN",
        title: patch.title ?? existing.title,
        geometry: patch.geometry ?? existing.geometry,
        lineage: [
          ...existing.lineage,
          {
            parentOverlayId: existing.overlayId,
            rootOverlayId: existing.lineage[0]?.rootOverlayId ?? existing.overlayId,
            previousSource: existing.source,
            editedBy: "human",
            editedTs: 1_700_000_300_000,
          },
        ],
        updatedTs: 1_700_000_300_000,
        active: true,
      };
      overlays = overlays.map((o) =>
        o.overlayId === overlayId ? { ...o, active: false } : o,
      );
      overlays = [...overlays, nextOverlay];
      return nextOverlay;
    },
    listDrafts: async (_instrumentId, status) =>
      status ? drafts.filter((d) => d.status === status) : drafts,
    reviewDraft: async (draftId, decision) => {
      calls.reviewDraft(draftId, decision);
      const target = drafts.find((d) => d.draftId === draftId)!;
      const updated = { ...target, status: decision };
      drafts = drafts.map((d) => (d.draftId === draftId ? updated : d));
      if (decision === "APPROVED" && target.kind === "chart_overlay") {
        const promoted: ChartOverlay = {
          overlayId: `ov-${target.draftId}`,
          instrumentId: target.instrumentId,
          timeframe: "1m",
          kind: "key_level",
          source: target.source,
          title: target.title,
          geometry: target.payload as ChartOverlay["geometry"],
          lineage: [
            {
              parentOverlayId: target.draftId,
              rootOverlayId: target.draftId,
              previousSource: target.source,
              editedBy: "human",
              editedTs: 1_700_000_300_000,
            },
          ],
          snapshotId: target.snapshotId,
          createdTs: 1_700_000_300_000,
          updatedTs: 1_700_000_300_000,
          active: true,
        };
        overlays = [...overlays, promoted];
        return { draft: updated, promotedOverlay: promoted };
      }
      return { draft: updated };
    },
    listAlertRules: async () => alerts,
    upsertAlertRule: async (rule) => {
      calls.upsertAlertRule(rule);
      alerts = [...alerts, rule];
      return rule;
    },
    disableAlertRule: async (alertId) => {
      alerts = alerts.map((a) => (a.alertId === alertId ? { ...a, enabled: false } : a));
      return {
        deleted: true,
        alert: alerts.find((a) => a.alertId === alertId)!,
      };
    },
    listAlertTriggers: async () => triggers,
    freezeSnapshot: async (input) => {
      calls.freezeSnapshot(input);
      const created: EvidenceSnapshot = {
        snapshotId: `snap-manual-${snapshots.length + 1}`,
        instrumentId: input.instrumentId,
        timeframe: input.timeframe,
        cutoffTs: input.cutoffTs ?? bars[bars.length - 1]!.tsAvailable,
        reason: input.reason ?? "MANUAL_VIEW",
        sha256: "b".repeat(64),
        createdTs: input.cutoffTs ?? 1_700_000_250_000,
        barCount: bars.length,
        derivativeCount: 1,
        liquidationCount: 2,
        orderBookSummaryCount: 1,
        pluginContext: [],
      };
      snapshots = [created, ...snapshots];
      return created;
    },
    listSnapshots: async (filter) => {
      calls.listSnapshots(filter);
      return snapshots
        .filter((s) => {
          if (filter?.instrumentId && s.instrumentId !== filter.instrumentId) return false;
          if (filter?.timeframe && s.timeframe !== filter.timeframe) return false;
          if (filter?.reason && s.reason !== filter.reason) return false;
          return true;
        })
        .slice(0, filter?.limit ?? 50);
    },
    getSnapshot: async (snapshotId): Promise<EvidenceSnapshot | null> => {
      calls.getSnapshot(snapshotId);
      return {
        snapshotId,
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: bars[bars.length - 1]!.tsAvailable,
        reason: "ALERT_TRIGGER",
        sha256: "a".repeat(64),
        createdTs: 1_700_000_240_000,
        barCount: 5,
        derivativeCount: 0,
      };
    },
    replaySnapshot: async (snapshotId): Promise<SnapshotReplayPayload> => {
      calls.replaySnapshot(snapshotId);
      return {
        snapshot: {
          snapshotId,
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          cutoffTs: bars[bars.length - 1]!.tsAvailable,
          reason: "ALERT_TRIGGER",
          sha256: "a".repeat(64),
          createdTs: 1_700_000_240_000,
          barCount: bars.length,
          derivativeCount: 0,
          pluginContext: [],
        },
        parameterSource: "SNAPSHOT_CONTEXT",
        bars,
        derivatives: [],
        liquidations: [],
        orderBookSummaries: [],
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [],
        signals: [],
      };
    },
    listAuditRecords: async () => audits,
    getSystemState: async () => ({ mode, tsUtc: 1_700_000_240_000 }),
    triggerLatchingStop: async (reason) => {
      calls.triggerLatchingStop(reason);
      mode = "LATCHED_STOP";
      return { mode };
    },
    releaseLatchingStop: async () => {
      calls.releaseLatchingStop();
      mode = "ANALYSIS_ONLY";
      return { mode };
    },
    getLatestDerivatives: async (instrumentId) => latestDerivatives[instrumentId] ?? {},
    getFeedStatuses: async () => feedStatuses,
    setFocusedStreams: async (targets) => {
      calls.setFocusedStreams(targets);
      return { targets };
    },
    listDownloadJobs: async () => downloadJobs,
    enqueueDownloadJob: async (input) => {
      calls.enqueueDownloadJob(input);
      const job: DownloadJob = {
        jobId: `dl-${downloadJobs.length + 1}`,
        venue: input.instrumentId.startsWith("BINANCE:") ? "binance" : "okx",
        instrumentId: input.instrumentId,
        timeframes: input.timeframes ?? ["1m"],
        rangePreset: input.rangePreset ?? "30d",
        includeDerivatives: input.includeDerivatives ?? true,
        startTs: 1_697_408_240_000,
        endTs: 1_700_000_240_000,
        state: "RUNNING",
        progressPct: 25,
        currentStep: "Downloading 1m bars",
        barsDownloaded: 120,
        derivativesDownloaded: 15,
        coverage: {
          earliestBarTs: 1_700_000_000_000,
          latestBarTs: 1_700_007_200_000,
          bytesOnDisk: 12_288,
        },
        createdTs: 1_700_000_240_000,
        updatedTs: 1_700_000_245_000,
      };
      downloadJobs = [job, ...downloadJobs];
      return job;
    },
    controlDownloadJob: async (jobId, action) => {
      calls.controlDownloadJob(jobId, action);
      const existing = downloadJobs.find((j) => j.jobId === jobId)!;
      const nextState =
        action === "pause" ? "PAUSED" : action === "resume" ? "RUNNING" : "CANCELLED";
      const updated: DownloadJob = { ...existing, state: nextState };
      downloadJobs = downloadJobs.map((j) => (j.jobId === jobId ? updated : j));
      return updated;
    },
    listLocalDatasets: async () => {
      calls.listLocalDatasets();
      return localDatasets;
    },
    syncLocalDatasets: async (input) => {
      calls.syncLocalDatasets(input ?? {});
      const targets = input?.instrumentId
        ? localDatasets.filter((ds) => ds.instrumentId === input.instrumentId)
        : localDatasets;
      const enqueuedJobs: DownloadJob[] = [];
      const skippedUpToDate: string[] = [];
      for (const ds of targets) {
        if (ds.hasGaps) {
          const job: DownloadJob = {
            jobId: `sync-${downloadJobs.length + enqueuedJobs.length + 1}`,
            venue: ds.venue,
            instrumentId: ds.instrumentId,
            timeframes: ds.timeframes.map((tf) => tf.timeframe),
            includeDerivatives: ds.hasDerivatives,
            rangePreset: "incremental",
            startTs: ds.timeframes[0]?.earliestBarTs ?? 1_700_000_000_000,
            endTs: 1_700_000_240_000,
            state: "RUNNING",
            progressPct: 10,
            currentStep: "Syncing bar gaps",
            barsDownloaded: 0,
            derivativesDownloaded: 0,
            coverage: {
              bytesOnDisk: ds.bytesOnDisk,
            },
            createdTs: 1_700_000_240_000,
            updatedTs: 1_700_000_240_000,
          };
          enqueuedJobs.push(job);
        } else {
          skippedUpToDate.push(ds.instrumentId);
        }
      }
      if (enqueuedJobs.length > 0) {
        downloadJobs = [...enqueuedJobs, ...downloadJobs];
      }
      return { enqueuedJobs, skippedUpToDate };
    },
    getViewingCacheStats: async () => {
      calls.getViewingCacheStats();
      return viewingCacheStats;
    },
    clearViewingCache: async (instId) => {
      calls.clearViewingCache(instId);
      const clearedInstrumentIds = instId
        ? viewingCacheStats.instrumentIds.filter((id) => id === instId)
        : [...viewingCacheStats.instrumentIds];
      const clearedRowCount = viewingCacheStats.totalRowCount;
      viewingCacheStats = {
        ...viewingCacheStats,
        instrumentIds: [],
        instrumentCount: 0,
        barCount: 0,
        derivativeCount: 0,
        liquidationCount: 0,
        orderBookSummaryCount: 0,
        totalRowCount: 0,
        bytesOnDisk: 4096,
      };
      return {
        clearedInstrumentIds,
        clearedRowCount,
        remainingStats: viewingCacheStats,
      };
    },
    deleteArchivedDataset: async (instId) => {
      calls.deleteArchivedDataset(instId);
      const target = localDatasets.find((d) => d.instrumentId === instId);
      localDatasets = localDatasets.filter((d) => d.instrumentId !== instId);
      return {
        instrumentId: instId,
        deletedColdPartitions: target ? 1 : 0,
        deletedColdFiles: target ? 1 : 0,
        deletedHotRows: 0,
        freedBytesOnDisk: target?.bytesOnDisk ?? 0,
        removed: Boolean(target),
      };
    },
    getMicrostructureState: async (instId) => {
      if (overrides?.emptyMicrostructureFor?.includes(instId)) {
        return {
          instrumentId: instId,
          latestOrderBook: null,
          recentLiquidations: [],
          coverage: {
            instrumentId: instId,
            venue: instId.startsWith("BINANCE:") ? "binance" : "okx",
            liquidationNote: "Binance WS forceOrder (exchange-throttled); archived from local collection start.",
            orderBookNote: "Binance L2 depth summary; archived from local collection start.",
          } satisfies MicrostructureCoverageNotice,
        };
      }
      const latestOrderBook = latestOrderBookByInstrument[instId] ?? null;
      const recentLiquidations = recentLiquidationsByInstrument[instId] ?? [];
      return {
        instrumentId: instId,
        latestOrderBook,
        recentLiquidations,
        coverage: {
          instrumentId: instId,
          venue: instId.startsWith("BINANCE:") ? "binance" : "okx",
          ...(recentLiquidations.length > 0
            ? {
                earliestLiquidationTs: recentLiquidations[0]!.tsEvent,
                latestLiquidationTs: recentLiquidations[recentLiquidations.length - 1]!.tsEvent,
              }
            : {}),
          ...(latestOrderBook
            ? {
                earliestOrderBookTs: latestOrderBook.tsEvent,
                latestOrderBookTs: latestOrderBook.tsEvent,
              }
            : {}),
          liquidationNote: instId.startsWith("BINANCE:")
            ? "Binance WS forceOrder (exchange-throttled); archived from local collection start."
            : "OKX WS liquidation-orders + recent REST backfill; archived from local collection start.",
          orderBookNote: instId.startsWith("BINANCE:")
            ? "Binance L2 depth summary; 1s live stream, persisted at 1m UTC buckets from local collection start."
            : "OKX L2 books depth summary; 1s live stream, persisted at 1m UTC buckets from local collection start.",
        },
      };
    },
    listPinnedCollectors: async () => ({ instrumentIds: pinnedCollectors }),
    setPinnedCollectors: async (instrumentIds) => {
      calls.setPinnedCollectors(instrumentIds);
      pinnedCollectors = [...instrumentIds];
      return { instrumentIds: pinnedCollectors };
    },
    subscribeEvents: (onEvent, onStatus) => {
      listeners.add(onEvent);
      onStatus?.("connected");
      return () => {
        listeners.delete(onEvent);
      };
    },
  };

  return {
    client,
    calls,
    setLocalDatasets: (next: LocalDatasetSummary[]) => {
      localDatasets = next;
    },
    emitEvent: (event: CoreEvent) => {
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
}

describe("ChartSurfaceAdapter", () => {
  it("falls back gracefully in JSDOM, renders core-computed series and overlays without frontend compute, and shows Vela attribution", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const bars = makeSampleBars();
    const seriesByPlugin: Record<string, CoreIndicatorPoint[]> = {
      "indicator.orderflow-cvd": bars.map((bar, idx) => ({
        tsEvent: bar.tsEvent,
        values: { cvd: assertDecimalStr(String(10 + idx * 8)) },
      })),
    };
    const overlays = makeSampleOverlays(bars);

    const adapter = new ChartSurfaceAdapter(container, {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin,
      overlays,
      theme: "dark",
    });

    expect(adapter.getMode()).toBe("fallback");
    const attrLink = container.querySelector('a[href="https://velacharts.dev"]');
    expect(attrLink).not.toBeNull();
    expect(attrLink?.textContent).toContain("Vela");

    const snapshot = adapter.getRenderedSnapshot();
    expect(snapshot.barCount).toBe(5);
    expect(snapshot.seriesKeys).toEqual(["indicator.orderflow-cvd:cvd"]);
    expect(snapshot.overlayIds).toEqual(["ov-key-1", "ov-zone-1", "ov-trend-1"]);
    expect(container.textContent).toContain("Human Support 50000");
    expect(container.textContent).toContain("Bullish FVG");

    adapter.update({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin,
      overlays: overlays.slice(0, 1),
      theme: "light",
    });
    expect(container.querySelector('[data-theme="light"]')).not.toBeNull();
    expect(adapter.getRenderedSnapshot().overlayIds).toEqual(["ov-key-1"]);

    adapter.destroy();
    container.remove();
  });

  it("isolates subpane series (CVD / perp-derivatives) into independent SVG strips below price pane", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const bars = makeSampleBars("OKX:BTC-USDT-PERP");
    const adapter = new ChartSurfaceAdapter(container, {
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin: {
        "structure.swing-key-level": bars.map((b, i) => ({
          tsEvent: b.tsEvent,
          values: { level: assertDecimalStr(String(50005 + i * 8)) },
        })),
        "indicator.orderflow-cvd": bars.map((b, i) => ({
          tsEvent: b.tsEvent,
          values: {
            delta: assertDecimalStr(i % 2 === 0 ? "5.2" : "-3.1"),
            cvd: assertDecimalStr(String(12 + i * 4)),
          },
        })),
      },
      seriesMetaByPlugin: {
        "structure.swing-key-level": { level: { label: "Level", pane: "price", style: "line" } },
        "indicator.orderflow-cvd": {
          delta: { label: "Delta", pane: "subpane", style: "histogram" },
          cvd: { label: "CVD", pane: "subpane", style: "line" },
        },
      },
      overlays: [],
      theme: "dark",
      locale: "zh-CN",
    });

    const priceSvg = container.querySelector('[data-testid="chart-price-svg"]');
    expect(priceSvg).not.toBeNull();
    expect(priceSvg!.querySelector('[data-series="structure.swing-key-level:level"]')).not.toBeNull();
    expect(priceSvg!.querySelector('[data-series="indicator.orderflow-cvd:cvd"]')).toBeNull();

    const cvdSubpane = container.querySelector('[data-testid="chart-subpane-indicator.orderflow-cvd"]');
    expect(cvdSubpane).not.toBeNull();
    expect(cvdSubpane!.querySelector('[data-series="indicator.orderflow-cvd:cvd"]')).not.toBeNull();
    expect(cvdSubpane!.querySelectorAll('[data-series="indicator.orderflow-cvd:delta"]').length).toBe(5);

    adapter.destroy();
    container.remove();
  });

  it("renders orderbook-liquidity and liquidation-flow sub-panes plus zone/annotation main-chart linkage in fallback SVG", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const bars = makeSampleBars("OKX:BTC-USDT-PERP");
    const adapter = new ChartSurfaceAdapter(container, {
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin: {
        "indicator.orderbook-liquidity": bars.map((b, i) => ({
          tsEvent: b.tsEvent,
          values: {
            obi05: assertDecimalStr(i % 2 === 0 ? "0.12" : "-0.08"),
            spreadBps: assertDecimalStr("0.45"),
          },
        })),
        "indicator.liquidation-flow": bars.map((b, i) => ({
          tsEvent: b.tsEvent,
          values: {
            longLiqNotional: assertDecimalStr(i === 2 ? "220000" : "0"),
            shortLiqNotional: assertDecimalStr(i === 4 ? "180000" : "0"),
          },
        })),
      },
      overlays: [
        {
          overlayId: "ov-wall-1",
          instrumentId: "OKX:BTC-USDT-PERP",
          timeframe: "1m",
          kind: "zone",
          source: "DETERMINISTIC",
          title: "Bid Wall $860K (5m)",
          geometry: {
            kind: "zone",
            lowerPrice: assertDecimalStr("49940.0"),
            upperPrice: assertDecimalStr("49960.0"),
            startTs: bars[0]!.tsEvent,
          },
          lineage: [],
          pluginId: "indicator.orderbook-liquidity",
          createdTs: bars[0]!.tsEvent,
          updatedTs: bars[0]!.tsEvent,
          active: true,
        },
        {
          overlayId: "ov-liq-1",
          instrumentId: "OKX:BTC-USDT-PERP",
          timeframe: "1m",
          kind: "annotation",
          source: "DETERMINISTIC",
          title: "Liq LONG $220K",
          geometry: {
            kind: "annotation",
            anchor: { ts: bars[2]!.tsEvent, price: assertDecimalStr("49990.0") },
            text: "Liq LONG $220K",
          },
          lineage: [],
          pluginId: "indicator.liquidation-flow",
          createdTs: bars[2]!.tsEvent,
          updatedTs: bars[2]!.tsEvent,
          active: true,
        },
      ],
      theme: "dark",
      locale: "zh-CN",
    });

    try {
      const priceSvg = container.querySelector('[data-testid="chart-price-svg"]');
      expect(priceSvg).not.toBeNull();
      expect(priceSvg!.querySelector('[data-overlay-id="ov-liq-1"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="chart-subpane-indicator.orderbook-liquidity"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="chart-subpane-indicator.liquidation-flow"]')).not.toBeNull();
    } finally {
      adapter.destroy();
      container.remove();
    }
  });
});

describe("Workbench UI", () => {
  it("renders main chart only by default on desktop, supports single-home perimeter drawers, theme toggle, Vela attribution, and overlay lineage edit-as-human", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("chart-timeframe-bar")).toBeTruthy();
      expect(screen.getByTestId("workbench-right-rail")).toBeTruthy();
    });

    // Default desktop state: only main chart is expanded; dockable side & bottom panels are collapsed
    expect(screen.queryByTestId("docked-side-panel-overlays")).toBeNull();
    expect(screen.queryByTestId("docked-side-panel-plugins")).toBeNull();
    expect(screen.queryByTestId("bottom-console-drawer")).toBeNull();
    expect(screen.queryByTestId("workbench-left-rail")).toBeNull();
    expect(screen.getByTestId("bottom-console-bar")).toBeTruthy();

    // Visible Vela attribution
    const velaLink = document.querySelector('a[href="https://velacharts.dev"]');
    expect(velaLink).not.toBeNull();

    // Theme toggle switches dark <-> light
    const themeBtn = screen.getByRole("button", { name: /light mode|dark mode/i });
    fireEvent.click(themeBtn);
    await waitFor(() => {
      expect(document.querySelector('[data-workbench-theme="light"]')).not.toBeNull();
    });

    // Open Overlays dockable panel via right rail and edit non-HUMAN overlay as Human
    fireEvent.click(screen.getByTestId("right-rail-overlays"));
    await waitFor(() => {
      expect(screen.getByTestId("docked-side-panel-overlays")).toBeTruthy();
    });

    const editButtons = screen.getAllByRole("button", { name: /edit as human/i });
    fireEvent.click(editButtons[0]!);
    await waitFor(() => {
      expect(calls.editOverlayAsHuman).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/lineage:/i)).toBeTruthy();
    });

    // Filter out DETERMINISTIC overlays and verify Bullish FVG is hidden
    const detChip = screen.getByRole("button", { name: "DETERMINISTIC" });
    fireEvent.click(detChip);
    await waitFor(() => {
      expect(screen.queryByText("Bullish FVG")).toBeNull();
    });

    // Add a HUMAN horizontal key level
    fireEvent.change(screen.getByLabelText("Key level title"), {
      target: { value: "Manual Pivot" },
    });
    fireEvent.change(screen.getByLabelText("Key level price"), {
      target: { value: "50222.0" },
    });
    fireEvent.click(screen.getByRole("button", { name: /add human level/i }));
    await waitFor(() => {
      expect(calls.upsertOverlay).toHaveBeenCalledTimes(1);
    });

    // Switch to Plugins drawer via right rail: params are collapsed by default until gear/sliders icon is clicked
    fireEvent.click(screen.getByTestId("right-rail-plugins"));
    await waitFor(() => {
      expect(
        screen.getByRole("checkbox", { name: /toggle structure\.swing-key-level/i }),
      ).toBeTruthy();
    });
    expect(screen.queryByLabelText("structure.swing-key-level confirmBars")).toBeNull();
    fireEvent.click(screen.getByTestId("plugin-params-btn-structure.swing-key-level"));
    expect(screen.getByLabelText("structure.swing-key-level confirmBars")).toBeTruthy();

    // Plugin toggle triggers core update
    const pluginSwitch = screen.getByRole("checkbox", {
      name: /toggle structure\.swing-key-level/i,
    });
    fireEvent.click(pluginSwitch);
    await waitFor(() => {
      expect(calls.setPluginConfig).toHaveBeenCalledWith("structure.swing-key-level", {
        enabled: false,
        params: { confirmBars: 3 },
      });
    });

    // Open Bottom Console Alerts tab, create a new price alert, then disable all active alerts
    fireEvent.click(screen.getByTestId("bottom-tab-alerts"));
    await waitFor(() => {
      expect(screen.getByTestId("bottom-console-drawer")).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText("Alert name"), {
      target: { value: "Upper Target" },
    });
    fireEvent.change(screen.getByLabelText("Alert target"), {
      target: { value: "50500.0" },
    });
    fireEvent.click(screen.getByRole("button", { name: /create alert/i }));
    await waitFor(() => {
      expect(calls.upsertAlertRule).toHaveBeenCalledTimes(1);
    });

    const disableButtons = screen.getAllByRole("button", { name: /^disable$/i });
    for (const btn of disableButtons) {
      fireEvent.click(btn);
    }
    await waitFor(() => {
      expect(screen.getByText(/no active alerts configured/i)).toBeTruthy();
    });

    // Close docked side panels and bottom console back to full-screen main chart
    fireEvent.click(screen.getByTestId("side-close-btn-overlays"));
    fireEvent.click(screen.getByTestId("side-close-btn-plugins"));
    fireEvent.click(screen.getByTestId("toggle-bottom-console"));
    await waitFor(() => {
      expect(screen.queryByTestId("docked-side-panel-overlays")).toBeNull();
      expect(screen.queryByTestId("docked-side-panel-plugins")).toBeNull();
      expect(screen.queryByTestId("bottom-console-drawer")).toBeNull();
    });
  });

  it("handles Proposal Draft Inbox confirm/discard and empty states", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("right-rail-drafts")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("right-rail-drafts"));

    await waitFor(() => {
      expect(
        screen.getByText(/ExtremelyLongAgentProposalTitleWithoutSpacesToVerifyOverflowWrapAnywhereWorksProperlyInNarrowDockviewCards/),
      ).toBeTruthy();
    });

    const approveBtn = screen.getByRole("button", { name: /confirm & promote/i });
    fireEvent.click(approveBtn);

    await waitFor(() => {
      expect(calls.reviewDraft).toHaveBeenCalledWith("draft-long-1", "APPROVED");
      expect(screen.getByText(/no pending proposal drafts/i)).toBeTruthy();
    });
  });

  it("renders prominent Latching Stop banner with HUMAN-only Unlock System and snapshot inspection", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls } = makeFakeGatewayClient({
      mode: "LATCHED_STOP",
      drafts: [],
      alerts: [],
    });

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /unlock system/i })).toBeTruthy();
    });

    // Open Drafts & Alerts drawers to verify empty states
    fireEvent.click(screen.getByTestId("right-rail-drafts"));
    fireEvent.click(screen.getByTestId("bottom-tab-alerts"));
    await waitFor(() => {
      expect(screen.getByText(/no pending proposal drafts/i)).toBeTruthy();
      expect(screen.getByText(/no active alerts configured/i)).toBeTruthy();
    });

    // Switch bottom console to Triggers & inspect EvidenceSnapshot
    fireEvent.click(screen.getByTestId("bottom-tab-triggers"));
    const snapBtn = await screen.findByRole("button", { name: /snap-1234/i });
    fireEvent.click(snapBtn);
    await waitFor(() => {
      expect(calls.replaySnapshot).toHaveBeenCalledWith("snap-1234");
      expect(within(screen.getByTestId("snapshot-inspector")).getByText(/a{12}/i)).toBeTruthy();
      expect(within(screen.getByTestId("draft-snapshot-inspector")).getByText(/a{12}/i)).toBeTruthy();
    });

    // Unlock System releases LATCHED_STOP
    const unlockBtn = screen.getByRole("button", { name: /unlock system/i });
    fireEvent.click(unlockBtn);
    await waitFor(() => {
      expect(calls.releaseLatchingStop).toHaveBeenCalledTimes(1);
    });
  });

  it("switches to responsive mobile tab layout below 768px", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 390 });
    const { client } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByRole("tablist")).toBeTruthy();
    });

    const tablist = screen.getByRole("tablist");
    expect(within(tablist).getByRole("tab", { name: /chart/i })).toBeTruthy();
    expect(within(tablist).getByRole("tab", { name: /plugins/i })).toBeTruthy();
    expect(within(tablist).getByRole("tab", { name: /drafts/i })).toBeTruthy();
    expect(within(tablist).getByRole("tab", { name: /alerts/i })).toBeTruthy();

    fireEvent.click(within(tablist).getByRole("tab", { name: /drafts/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /confirm & promote/i })).toBeTruthy();
    });
  });

  it("defaults to zh-CN aligned with domain glossary and preserves Vela attribution", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} />);

    await waitFor(() => {
      expect(screen.getByTestId("workbench-right-rail")).toBeTruthy();
    });

    expect(document.documentElement.lang).toBe("zh-CN");
    expect(document.querySelector('[data-workbench-locale="zh-CN"]')).not.toBeNull();

    // Chinese right rail & bottom console labels
    const rightRail = screen.getByTestId("workbench-right-rail");
    expect(within(rightRail).getByText("插件")).toBeTruthy();
    expect(within(rightRail).getByText("标记")).toBeTruthy();
    expect(within(rightRail).getByText("草稿")).toBeTruthy();
    expect(within(rightRail).getByText("盘口")).toBeTruthy();

    const bottomBar = screen.getByTestId("bottom-console-bar");
    expect(bottomBar.textContent).toContain("盘面预警");
    expect(bottomBar.textContent).toContain("触发与证据快照");
    expect(bottomBar.textContent).toContain("权限与接口层审计记录");

    // Chinese ChartSurfaceAdapter attribution + preserved Vela link
    const attribution = screen.getByTestId("vela-attribution");
    expect(attribution.textContent).toContain("图表引擎：");
    const velaLink = attribution.querySelector('a[href="https://velacharts.dev"]');
    expect(velaLink?.textContent).toContain("Vela");

    // Open Plugins drawer and expand Swing Key Levels params -> verify Chinese plugin & param label
    fireEvent.click(screen.getByTestId("right-rail-plugins"));
    await waitFor(() => {
      const swingTitle = screen.getByText("波段高低关键位");
      expect(swingTitle).toBeTruthy();
      expect(swingTitle.getAttribute("title")).toBe("波段高低关键位");
      expect(screen.getByTestId("plugin-params-btn-structure.swing-key-level")).toBeTruthy();
    });
    expect(localizePluginDisplayName("zh-CN", "indicator.orderflow-cvd", "Orderflow Delta & CVD")).toBe(
      "CVD 主动买卖量与累计成交量差",
    );
    expect(
      localizePluginDisplayName("zh-CN", "indicator.perp-derivatives", "Perp Derivatives"),
    ).toBe("永续衍生品异动信号 (OI / 费率)");
    expect(localizePluginDisplayName("zh-CN", "structure.bos-choch", "BOS / CHoCH")).toBe(
      "BOS / CHoCH 结构破坏与趋势转换",
    );
    expect(
      localizePluginDisplayName("zh-CN", "structure.confluence-band", "MTF Confluence Bands"),
    ).toBe("MTF 多周期共振带");
    expect(localizePluginDisplayName("zh-CN", "signal.structure-touch", "Structure Touch & Break")).toBe(
      "结构触及与突破信号",
    );
    expect(localizePluginDisplayName("zh-CN", "signal.bos-pullback", "BOS Pullback")).toBe(
      "BOS Pullback 回踩信号",
    );
    fireEvent.click(screen.getByTestId("plugin-params-btn-structure.swing-key-level"));
    expect(screen.getByText("两侧确认 K 线数")).toBeTruthy();

    // Switch to Overlays drawer -> verify OutputSource chips
    fireEvent.click(screen.getByTestId("right-rail-overlays"));
    const pluginsPanel = screen.getByTestId("panel-plugins-overlays");
    expect(within(pluginsPanel).getByRole("button", { name: "人工" })).toBeTruthy();
    expect(within(pluginsPanel).getByRole("button", { name: "确定性插件" })).toBeTruthy();
    expect(within(pluginsPanel).getByRole("button", { name: "智能体" })).toBeTruthy();
    expect(within(pluginsPanel).getByRole("button", { name: "人机协同" })).toBeTruthy();

    // Switch to Drafts drawer -> verify Chinese Draft action
    fireEvent.click(screen.getByTestId("right-rail-drafts"));
    expect(screen.getByRole("button", { name: "确认并升格" })).toBeTruthy();

    // Bottom console Alerts & Audit labels
    fireEvent.click(screen.getByTestId("bottom-tab-alerts"));
    expect(screen.getByRole("button", { name: "新建预警" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("bottom-tab-audit"));
    expect(screen.getByText("放行")).toBeTruthy();
  });

  it("switches live between zh-CN and en across perimeter rails/drawers and persists preference", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} />);

    await waitFor(() => {
      expect(screen.getByTestId("workbench-right-rail")).toBeTruthy();
    });

    const localeToggle = screen.getByTestId("locale-toggle");
    expect(localeToggle.textContent).toBe("中文 → EN");
    expect(localeToggle.classList.contains("header-locale-btn")).toBe(true);
    const headerStatusEl = localeToggle.closest(".header-status");
    const statusButtons = headerStatusEl?.querySelectorAll("button") ?? [];
    expect(statusButtons[statusButtons.length - 1]).toBe(localeToggle);

    fireEvent.click(screen.getByTestId("right-rail-plugins"));
    await waitFor(() => {
      expect(screen.getByText("波段高低关键位")).toBeTruthy();
    });
    fireEvent.click(localeToggle);

    await waitFor(() => {
      expect(document.documentElement.lang).toBe("en");
      expect(screen.getByText("Swing Key Levels")).toBeTruthy();
    });

    expect(document.querySelector('[data-workbench-locale="en"]')).not.toBeNull();
    expect(window.localStorage.getItem("talaria.locale")).toBe("en");
    const rightRail = screen.getByTestId("workbench-right-rail");
    expect(within(rightRail).getByText("Plugins")).toBeTruthy();
    expect(within(rightRail).getByText("Overlays")).toBeTruthy();
    expect(within(rightRail).getByText("Drafts")).toBeTruthy();
    expect(within(rightRail).getByText("Depth")).toBeTruthy();
    expect(screen.getByTestId("vela-attribution").textContent).toContain("Chart engine:");

    // Switch back to zh-CN without losing open drawer/state
    fireEvent.click(screen.getByTestId("locale-toggle"));

    await waitFor(() => {
      expect(document.documentElement.lang).toBe("zh-CN");
      expect(screen.getByText("波段高低关键位")).toBeTruthy();
    });
    expect(window.localStorage.getItem("talaria.locale")).toBe("zh-CN");
    expect(screen.getByTestId("docked-side-panel-plugins")).toBeTruthy();
    expect(within(rightRail).getByText("插件")).toBeTruthy();
    expect(within(rightRail).getByText("标记")).toBeTruthy();
  });

  it("exposes all 15 K-line timeframes in a single ChartPane timeframe bar without duplicate select", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient();
    const queryBarsSpy = vi.spyOn(client, "queryBars");
    const computeStateSpy = vi.spyOn(client, "computeChartState");

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} />);

    await waitFor(() => {
      expect(screen.getByTestId("chart-timeframe-bar")).toBeTruthy();
    });

    expect(screen.queryByTestId("timeframe-select")).toBeNull();

    const chartTfBar = screen.getByTestId("chart-timeframe-bar");
    for (const tf of TIMEFRAMES) {
      expect(within(chartTfBar).getByRole("button", { name: tf })).toBeTruthy();
    }

    fireEvent.click(within(chartTfBar).getByRole("button", { name: "4h" }));
    await waitFor(() => {
      expect(queryBarsSpy).toHaveBeenCalledWith("BINANCE:BTC-USDT-PERP", "4h", expect.any(Number), 200, true);
      expect(computeStateSpy).toHaveBeenCalledWith(
        "BINANCE:BTC-USDT-PERP",
        "4h",
        expect.any(Number),
        200,
      );
      expect(within(chartTfBar).getByRole("button", { name: "4h" }).getAttribute("aria-pressed")).toBe("true");
    });

    fireEvent.click(within(chartTfBar).getByRole("button", { name: "1M" }));
    await waitFor(() => {
      expect(queryBarsSpy).toHaveBeenCalledWith("BINANCE:BTC-USDT-PERP", "1M", expect.any(Number), 200, true);
      expect(computeStateSpy).toHaveBeenCalledWith(
        "BINANCE:BTC-USDT-PERP",
        "1M",
        expect.any(Number),
        200,
      );
      expect(within(chartTfBar).getByRole("button", { name: "1M" }).getAttribute("aria-pressed")).toBe("true");
    });
  });

  it("opens Exchange & Instrument Picker, separates perp/spot, and selects OKX:SOL-USDT-SPOT", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls } = makeFakeGatewayClient();
    const queryBarsSpy = vi.spyOn(client, "queryBars");

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} />);

    await waitFor(() => {
      const triggerText = screen.getByTestId("instrument-picker-trigger").textContent ?? "";
      expect(triggerText).toContain("Binance");
      expect(triggerText).toContain("永续");
    });

    // Perpetual chart renders live derivatives strip and feed status badge
    expect(screen.getByTestId("feed-status-badge").textContent).toBe("实时流");
    const derivStrip = screen.getByTestId("derivatives-strip");
    expect(derivStrip.textContent).toContain("50055.2");
    expect(derivStrip.textContent).toContain("+0.0150%");

    fireEvent.click(screen.getByTestId("instrument-picker-trigger"));

    await waitFor(() => {
      expect(screen.getByTestId("instrument-picker-dialog")).toBeTruthy();
      expect(screen.getByTestId("venue-option-binance").textContent).toContain("Binance");
      expect(screen.getByTestId("venue-option-okx").textContent).toContain("OKX");
      expect(screen.queryByTestId("venue-option-bybit")).toBeNull();
      expect(screen.queryByTestId("reserved-venue-notice")).toBeNull();
      expect(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP")).toBeTruthy();
      expect(screen.getByTestId("market-row-BINANCE:SOL-USDT-SPOT")).toBeTruthy();
    });

    // Switch to OKX and filter to Spot only
    fireEvent.click(screen.getByTestId("venue-option-okx"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-OKX:SOL-USDT-PERP")).toBeTruthy();
      expect(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("contract-filter-spot"));
    await waitFor(() => {
      expect(screen.queryByTestId("market-row-OKX:SOL-USDT-PERP")).toBeNull();
      expect(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT"));
    await waitFor(() => {
      expect(calls.selectVenueInstrument).toHaveBeenCalledWith("okx", "OKX:SOL-USDT-SPOT");
      expect(screen.queryByTestId("instrument-picker-dialog")).toBeNull();
      expect(queryBarsSpy).toHaveBeenCalledWith("OKX:SOL-USDT-SPOT", "1h", expect.any(Number), 200, true);
      const triggerText = screen.getByTestId("instrument-picker-trigger").textContent ?? "";
      expect(triggerText).toContain("OKX");
      expect(triggerText).toContain("现货");
      expect(triggerText).toContain("SOL/USDT");
      // Spot market hides perpetual derivatives strip
      expect(screen.queryByTestId("derivatives-strip")).toBeNull();
    });
  });

  it("opens Background Downloads modal, submits a job, reflects WS progress updates, and supports pause/resume/cancel", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls, emitEvent } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} />);

    await waitFor(() => {
      expect(screen.getByTestId("open-downloads-btn")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("open-downloads-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("data-downloads-dialog")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("download-preset-90d"));
    fireEvent.click(screen.getByTestId("submit-download-job-btn"));

    await waitFor(() => {
      expect(calls.enqueueDownloadJob).toHaveBeenCalledWith(
        expect.objectContaining({
          instrumentId: "BINANCE:BTC-USDT-PERP",
          rangePreset: "90d",
          includeDerivatives: true,
        }),
      );
      expect(screen.getByTestId("download-job-dl-1")).toBeTruthy();
    });

    // Live market.derivative & download.updated WS updates
    emitEvent({
      type: "download.updated",
      tsUtc: 1_700_000_260_000,
      job: {
        jobId: "dl-1",
        venue: "binance",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframes: ["1m", "15m", "1h"],
        rangePreset: "90d",
        includeDerivatives: true,
        startTs: 1_692_224_000_000,
        endTs: 1_700_000_240_000,
        state: "RUNNING",
        progressPct: 75,
        currentStep: "Downloading derivatives",
        barsDownloaded: 129600,
        derivativesDownloaded: 2400,
        coverage: {
          earliestBarTs: 1_692_224_000_000,
          latestBarTs: 1_700_000_240_000,
          bytesOnDisk: 2_621_440,
        },
        createdTs: 1_700_000_240_000,
        updatedTs: 1_700_000_260_000,
      },
    });

    await waitFor(() => {
      const card = screen.getByTestId("download-job-dl-1");
      expect(card.textContent).toContain("75%");
      expect(card.textContent).toContain("Downloading derivatives");
      expect(card.textContent).toContain("2.50 MB");
    });

    fireEvent.click(screen.getByTestId("pause-job-dl-1"));
    await waitFor(() => {
      expect(calls.controlDownloadJob).toHaveBeenCalledWith("dl-1", "pause");
      expect(screen.getByTestId("resume-job-dl-1")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("resume-job-dl-1"));
    await waitFor(() => {
      expect(calls.controlDownloadJob).toHaveBeenCalledWith("dl-1", "resume");
      expect(screen.getByTestId("cancel-job-dl-1")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("cancel-job-dl-1"));
    await waitFor(() => {
      expect(calls.controlDownloadJob).toHaveBeenCalledWith("dl-1", "cancel");
    });
  });

  it("displays perpetual microstructure readouts, pin collector toggle, live WS updates, coverage notices, and hides on spot", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls, emitEvent } = makeFakeGatewayClient({
      emptyMicrostructureFor: ["OKX:ETH-USDT-PERP"],
    });

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      const strip = screen.getByTestId("derivatives-strip");
      expect(strip.textContent).toContain("0.40 bps");
      expect(strip.textContent).toContain("+0.1163");
      expect(strip.textContent).toContain("49950.0");
      expect(strip.textContent).toContain("50340.0");
    });

    const pinBtn = screen.getByTestId("pin-collector-btn");
    expect(pinBtn.textContent).toContain("(0/10)");
    fireEvent.click(pinBtn);

    await waitFor(() => {
      expect(calls.setPinnedCollectors).toHaveBeenCalledWith(["BINANCE:BTC-USDT-PERP"]);
      expect(screen.getByTestId("pin-collector-btn").textContent).toContain("Pinned (1/10)");
    });

    const coverageBadge = screen.getByTestId("microstructure-coverage-badge");
    expect(coverageBadge.className).toContain("has-history");
    expect(coverageBadge.className).not.toContain("has-gap");
    expect(coverageBadge.className).not.toContain("is-empty");
    expect(coverageBadge.textContent).toContain("Coverage (");
    expect(coverageBadge.textContent).not.toContain("Collecting live");
    expect(coverageBadge.textContent).not.toContain("Partial");
    expect(coverageBadge.textContent).not.toContain("Micro From");

    // WS live microstructure + pinned updates
    emitEvent({
      type: "market.orderbook_summary",
      tsUtc: 1_700_000_250_000,
      record: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        tsEvent: 1_700_000_250_000,
        tsAvailable: 1_700_000_250_050,
        bestBid: assertDecimalStr("50060.0"),
        bestAsk: assertDecimalStr("50064.0"),
        spreadBps: assertDecimalStr("0.80"),
        bidDepth05Pct: assertDecimalStr("1300000"),
        askDepth05Pct: assertDecimalStr("900000"),
        obi05Pct: assertDecimalStr("0.1818"),
        bidDepth20Pct: assertDecimalStr("4600000"),
        askDepth20Pct: assertDecimalStr("4000000"),
        obi20Pct: assertDecimalStr("0.0698"),
        wallBandPct: assertDecimalStr("0.05"),
        bidWallPrice: assertDecimalStr("49960.0"),
        bidWallNotional: assertDecimalStr("910000"),
        askWallPrice: assertDecimalStr("50350.0"),
        askWallNotional: assertDecimalStr("830000"),
      },
    });
    emitEvent({
      type: "streams.pinned_updated",
      tsUtc: 1_700_000_251_000,
      instrumentIds: ["BINANCE:BTC-USDT-PERP", "OKX:BTC-USDT-PERP"],
    });

    await waitFor(() => {
      const strip = screen.getByTestId("derivatives-strip");
      expect(strip.textContent).toContain("50060.0 / 50064.0");
      expect(strip.textContent).toContain("0.80 bps");
      expect(strip.textContent).toContain("+0.1818");
      expect(screen.getByTestId("pin-collector-btn").textContent).toContain("Pinned (2/10)");
    });

    // Open pinned collectors list popover and unpin OKX:BTC-USDT-PERP remotely
    fireEvent.click(screen.getByTestId("pinned-list-toggle"));
    await waitFor(() => {
      const popover = screen.getByTestId("pinned-collectors-popover");
      expect(popover.textContent).toContain("OKX:BTC-USDT-PERP");
    });
    fireEvent.click(screen.getByRole("button", { name: "Unpin OKX:BTC-USDT-PERP" }));
    await waitFor(() => {
      expect(calls.setPinnedCollectors).toHaveBeenCalledWith(["BINANCE:BTC-USDT-PERP"]);
      expect(screen.getByTestId("pin-collector-btn").textContent).toContain("Pinned (1/10)");
    });

    // Click coverage badge to inspect coverage details popover
    fireEvent.click(screen.getByTestId("microstructure-coverage-badge"));
    await waitFor(() => {
      const covPopover = screen.getByTestId("microstructure-coverage-popover");
      expect(covPopover.textContent).toContain("Live viewing & Evidence Snapshot slices only");
      expect(covPopover.textContent).toContain("Binance L2 depth summary");
      expect(covPopover.textContent).not.toContain("predate local collection start");
    });

    // Switch to OKX:ETH-USDT-PERP (configured with empty microstructure coverage)
    fireEvent.click(screen.getByTestId("instrument-picker-trigger"));
    await waitFor(() => {
      expect(screen.getByTestId("venue-option-okx")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("venue-option-okx"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-OKX:ETH-USDT-PERP")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-OKX:ETH-USDT-PERP"));
    await waitFor(() => {
      const okxCoverageBadge = screen.getByTestId("microstructure-coverage-badge");
      expect(okxCoverageBadge.className).toContain("has-history");
      expect(okxCoverageBadge.className).not.toContain("has-gap");
      expect(okxCoverageBadge.className).not.toContain("is-empty");
      expect(okxCoverageBadge.textContent).toContain("Coverage (");
      expect(okxCoverageBadge.textContent).not.toContain("Collecting live");
    });

    // Switch to spot instrument -> strip, pin button, coverage badge hidden
    fireEvent.click(screen.getByTestId("instrument-picker-trigger"));
    await waitFor(() => {
      expect(screen.getByTestId("venue-option-okx")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("venue-option-okx"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT"));
    await waitFor(() => {
      expect(screen.queryByTestId("derivatives-strip")).toBeNull();
      expect(screen.queryByTestId("pin-collector-btn")).toBeNull();
      expect(screen.queryByTestId("microstructure-coverage-badge")).toBeNull();
    });
  });

  it("renders Local Datasets in DataDownloadsModal, supports Sync All & per-dataset Sync Latest, and shows incremental preset badge", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const initialDatasets: LocalDatasetSummary[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        venue: "binance",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1h",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_000_600_000,
            barCount: 8,
            gapWindows: [{ startTs: 1_700_000_180_000, endTs: 1_700_000_300_000 }],
          },
          {
            timeframe: "15m",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_001_800_000,
            barCount: 3,
            gapWindows: [],
          },
        ],
        hasDerivatives: true,
        earliestDerivativeTs: 1_700_000_000_000,
        latestDerivativeTs: 1_700_086_400_000,
        derivativeCoverages: [
          {
            kind: "funding_rate",
            earliestTs: 1_700_000_000_000,
            latestTs: 1_700_086_400_000,
            recordCount: 4,
            availability: "AVAILABLE",
            venueTier: "FULL_HISTORY",
            venueEarliestHistoryTs: Date.UTC(2019, 8, 1),
          },
          {
            kind: "open_interest",
            earliestTs: 1_700_000_000_000,
            latestTs: 1_700_086_400_000,
            recordCount: 288,
            availability: "AVAILABLE",
            venueTier: "FULL_HISTORY",
            venueEarliestHistoryTs: Date.UTC(2020, 8, 1),
          },
          {
            kind: "taker_buy_volume",
            recordCount: 0,
            availability: "MISSING",
            venueTier: "FULL_HISTORY",
            venueEarliestHistoryTs: Date.UTC(2019, 8, 1),
          },
        ],
        bytesOnDisk: 3_145_728,
        hasGaps: true,
      },
      {
        instrumentId: "OKX:ETH-USDT-PERP",
        venue: "okx",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1m",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_000_240_000,
            barCount: 5,
            gapWindows: [],
          },
        ],
        hasDerivatives: false,
        bytesOnDisk: 1_048_576,
        hasGaps: false,
      },
    ];
    const { client, calls } = makeFakeGatewayClient({ localDatasets: initialDatasets });

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      expect(screen.getByTestId("open-downloads-btn")).toBeTruthy();
      expect(screen.getByTestId("bar-continuity-badge").textContent).toBe("历史断层 · 点击续更");
    });

    // Switching to 15m (which has no gapWindows) hides the bar-continuity-badge
    const chartTfBar = screen.getByTestId("chart-timeframe-bar");
    fireEvent.click(within(chartTfBar).getByRole("button", { name: "15m" }));
    await waitFor(() => {
      expect(screen.queryByTestId("bar-continuity-badge")).toBeNull();
    });

    const listCallsBeforeModal = calls.listLocalDatasets.mock.calls.length;
    fireEvent.click(screen.getByTestId("open-downloads-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("data-downloads-dialog")).toBeTruthy();
      expect(calls.listLocalDatasets.mock.calls.length).toBeGreaterThan(listCallsBeforeModal);
    });

    const section = screen.getByTestId("local-datasets-section");
    const btcCard = within(section).getByTestId("local-dataset-BINANCE:BTC-USDT-PERP");
    expect(btcCard.textContent).toContain("3.00 MB");
    expect(btcCard.textContent).not.toContain("含衍生品");
    expect(btcCard.textContent).toContain("衍生品已覆盖 2/3 项");
    expect(within(btcCard).getByTestId("dataset-gap-badge-BINANCE:BTC-USDT-PERP").textContent).toBe("存在断层");
    fireEvent.click(within(btcCard).getByTestId("toggle-dataset-BINANCE:BTC-USDT-PERP"));
    expect(btcCard.textContent).toContain("2023-11-14 → 2023-11-15");
    expect(within(btcCard).getByTestId("dataset-deriv-BINANCE:BTC-USDT-PERP-taker_buy_volume").textContent).toContain("缺失");
    expect(
      within(btcCard).getByTestId("dataset-tf-BINANCE:BTC-USDT-PERP-1h").className,
    ).toContain("has-gap");
    expect(
      within(btcCard).getByTestId("dataset-tf-BINANCE:BTC-USDT-PERP-15m").className,
    ).not.toContain("has-gap");

    // DataDownloadsModal hides RESERVED venues, defaults to Binance, and switches cleanly to OKX capability card
    const venueSelect = screen.getByTestId("download-venue-select") as HTMLSelectElement;
    const optionValues = Array.from(venueSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(["binance", "okx"]);
    expect(venueSelect.value).toBe("binance");
    const capCard = screen.getByTestId("venue-capability-card");
    expect(capCard.textContent).toContain("Binance");
    expect(capCard.textContent).toContain("2020-09-01");
    expect(capCard.textContent).toContain("K 线自带主动买量");
    expect(within(capCard).getByTestId("venue-cap-microstructure").textContent).toContain("仅实时与证据快照");
    expect(within(capCard).getByTestId("venue-cap-gran-funding_rate").textContent).toContain("每期结算");
    expect(within(capCard).getByTestId("venue-cap-gran-open_interest").textContent).toContain("5m · 多年全量");
    expect(within(capCard).getByTestId("venue-cap-gran-open_interest").textContent).toContain("15m · 近 30 天");

    // Weekly / Monthly / 8h K-line timeframes are shown per venue capability, with dynamic derivative period sync
    expect(screen.getByTestId("download-tf-1w")).toBeTruthy();
    expect(screen.getByTestId("download-tf-1M")).toBeTruthy();
    expect(screen.getByTestId("download-tf-8h")).toBeTruthy();
    expect(screen.getByTestId("download-deriv-preset-match").className).toContain("is-active");
    expect(screen.getByTestId("download-deriv-tf-1m").className).toContain("is-active");
    expect(screen.getByTestId("download-deriv-tf-15m").className).toContain("is-active");
    expect(screen.getByTestId("download-deriv-tf-1h").className).toContain("is-active");

    fireEvent.click(screen.getByTestId("download-tf-preset-all"));
    expect(screen.getByTestId("download-tf-1w").className).toContain("is-active");
    expect(screen.getByTestId("download-tf-1M").className).toContain("is-active");
    expect(screen.getByTestId("download-deriv-tf-1w").className).toContain("is-active");
    expect(screen.getByTestId("download-deriv-tf-1M").className).toContain("is-active");

    // Archived dataset rows also display derivative granularity pills
    expect(
      within(btcCard).getByTestId("dataset-deriv-gran-BINANCE:BTC-USDT-PERP-funding_rate").textContent,
    ).toContain("每期结算");

    fireEvent.change(venueSelect, { target: { value: "okx" } });
    await waitFor(() => {
      const updatedCap = screen.getByTestId("venue-capability-card");
      expect(updatedCap.textContent).toContain("OKX");
      expect(updatedCap.textContent).toContain("1,440");
      expect(within(updatedCap).getByTestId("venue-cap-gran-funding_rate").textContent).toContain("每期结算 (4h)");
      expect(within(updatedCap).getByTestId("venue-cap-gran-open_interest").textContent).toContain("5m · 近 5 天");
      expect(within(updatedCap).getByTestId("venue-cap-gran-open_interest").textContent).toContain("1h · 近 60 天");
      expect(within(updatedCap).getByTestId("venue-cap-gran-open_interest").textContent).toContain("4h · 近 240 天");
      expect(within(updatedCap).getByTestId("venue-cap-gran-open_interest").textContent).toContain("1d · 近 1440 天");
      // OKX excludes 8h while retaining 1w and 1M
      expect(screen.queryByTestId("download-tf-8h")).toBeNull();
      expect(screen.getByTestId("download-tf-1w")).toBeTruthy();
      expect(screen.getByTestId("download-tf-1M")).toBeTruthy();
    });

    const ethCard = within(section).getByTestId("local-dataset-OKX:ETH-USDT-PERP");
    expect(ethCard.textContent).toContain("1.00 MB");
    expect(within(ethCard).queryByTestId("dataset-gap-badge-OKX:ETH-USDT-PERP")).toBeNull();

    // Per-dataset Sync Latest triggers sync for BINANCE:BTC-USDT-PERP and renders "增量续更" preset badge
    fireEvent.click(screen.getByTestId("sync-dataset-BINANCE:BTC-USDT-PERP"));
    await waitFor(() => {
      expect(calls.syncLocalDatasets).toHaveBeenCalledWith({ instrumentId: "BINANCE:BTC-USDT-PERP" });
      expect(screen.getByTestId("local-datasets-sync-feedback").textContent).toContain("1");
      const jobCard = screen.getByTestId("download-job-sync-1");
      expect(jobCard.textContent).toContain("增量续更");
    });

    // Sync All triggers sync across all local datasets and reports up-to-date datasets
    fireEvent.click(screen.getByTestId("sync-all-datasets-btn"));
    await waitFor(() => {
      expect(calls.syncLocalDatasets).toHaveBeenCalledWith({});
      const feedback = screen.getByTestId("local-datasets-sync-feedback").textContent ?? "";
      expect(feedback).toContain("OKX:ETH-USDT-PERP");
    });

    // Toggling an individual derivative period exits match mode and submits explicit derivativeGranularities
    expect(screen.getByTestId("download-deriv-tf-4h").className).toContain("is-active");
    fireEvent.click(screen.getByTestId("download-deriv-tf-4h"));
    expect(screen.getByTestId("download-deriv-preset-match").className).not.toContain("is-active");
    expect(screen.getByTestId("download-deriv-tf-4h").className).not.toContain("is-active");
    fireEvent.click(screen.getByTestId("download-deriv-tf-4h"));
    expect(screen.getByTestId("download-deriv-tf-4h").className).toContain("is-active");
    fireEvent.click(screen.getByTestId("submit-download-job-btn"));
    await waitFor(() => {
      expect(calls.enqueueDownloadJob).toHaveBeenCalledWith(
        expect.objectContaining({
          instrumentId: "OKX:BTC-USDT-PERP",
          includeDerivatives: true,
          derivativeGranularities: expect.arrayContaining(["settlement", "4h"]),
        }),
      );
    });
  });

  it("renders distinct complete, pending-sync, and gap badges across dataset cards and timeframe chips", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const datasets: LocalDatasetSummary[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        venue: "binance",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1m",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_000_600_000,
            barCount: 11,
            gapWindows: [],
            missingTailBars: 0,
          },
          {
            timeframe: "15m",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_000_000_000,
            barCount: 5,
            gapWindows: [],
            missingTailBars: 12,
          },
        ],
        hasDerivatives: true,
        bytesOnDisk: 2_097_152,
        hasGaps: false,
        hasPendingSync: true,
      },
      {
        instrumentId: "BINANCE:BTC-USDT-SPOT",
        venue: "binance",
        contractType: "spot",
        timeframes: [
          {
            timeframe: "1m",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_000_600_000,
            barCount: 11,
            gapWindows: [{ startTs: 1_700_000_180_000, endTs: 1_700_000_240_000 }],
            missingTailBars: 8,
          },
        ],
        hasDerivatives: false,
        bytesOnDisk: 1_048_576,
        hasGaps: true,
        hasPendingSync: true,
      },
      {
        instrumentId: "OKX:ETH-USDT-PERP",
        venue: "okx",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1m",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_000_600_000,
            barCount: 11,
            gapWindows: [],
            missingTailBars: 0,
          },
        ],
        hasDerivatives: false,
        bytesOnDisk: 524_288,
        hasGaps: false,
        hasPendingSync: false,
      },
    ];
    const { client } = makeFakeGatewayClient({ localDatasets: datasets });

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      expect(screen.getByTestId("open-downloads-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("open-downloads-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("data-downloads-dialog")).toBeTruthy();
    });

    const section = screen.getByTestId("local-datasets-section");

    // 1) Contiguous but trailing behind -> only "有待续更", never "数据完整" or "存在断层"
    const perpCard = within(section).getByTestId("local-dataset-BINANCE:BTC-USDT-PERP");
    expect(
      within(perpCard).getByTestId("dataset-pending-sync-badge-BINANCE:BTC-USDT-PERP").textContent,
    ).toBe("有待续更");
    expect(within(perpCard).queryByTestId("dataset-gap-badge-BINANCE:BTC-USDT-PERP")).toBeNull();
    expect(within(perpCard).queryByTestId("dataset-ok-badge-BINANCE:BTC-USDT-PERP")).toBeNull();

    // Expand to verify per-timeframe pending-sync chip vs up-to-date chip
    fireEvent.click(within(perpCard).getByTestId("toggle-dataset-BINANCE:BTC-USDT-PERP"));
    const tf1mChip = within(perpCard).getByTestId("dataset-tf-BINANCE:BTC-USDT-PERP-1m");
    const tf15mChip = within(perpCard).getByTestId("dataset-tf-BINANCE:BTC-USDT-PERP-15m");
    expect(tf1mChip.className).not.toContain("is-pending-sync");
    expect(tf1mChip.textContent).not.toContain("待续更");
    expect(tf15mChip.className).toContain("is-pending-sync");
    expect(tf15mChip.textContent).toContain("待续更");

    // 2) Both interior gap and trailing lag -> renders both "存在断层" and "有待续更"
    const spotCard = within(section).getByTestId("local-dataset-BINANCE:BTC-USDT-SPOT");
    expect(within(spotCard).getByTestId("dataset-gap-badge-BINANCE:BTC-USDT-SPOT").textContent).toBe(
      "存在断层",
    );
    expect(
      within(spotCard).getByTestId("dataset-pending-sync-badge-BINANCE:BTC-USDT-SPOT").textContent,
    ).toBe("有待续更");
    expect(within(spotCard).queryByTestId("dataset-ok-badge-BINANCE:BTC-USDT-SPOT")).toBeNull();

    // 3) Neither gap nor trailing lag -> renders "数据完整" only
    const ethCard = within(section).getByTestId("local-dataset-OKX:ETH-USDT-PERP");
    expect(within(ethCard).getByTestId("dataset-ok-badge-OKX:ETH-USDT-PERP").textContent).toBe(
      "数据完整",
    );
    expect(within(ethCard).queryByTestId("dataset-gap-badge-OKX:ETH-USDT-PERP")).toBeNull();
    expect(within(ethCard).queryByTestId("dataset-pending-sync-badge-OKX:ETH-USDT-PERP")).toBeNull();
  });

  it("supports searching, keyboard selection, and exchange sync in DataDownloadsModal instrument combobox", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      expect(screen.getByTestId("open-downloads-btn")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("open-downloads-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("data-downloads-dialog")).toBeTruthy();
    });

    const input = screen.getByTestId("download-instrument-input") as HTMLInputElement;
    await waitFor(() => {
      expect(input.value).toBe("BINANCE:BTC-USDT-PERP (永续)");
    });

    // Typing filters the dropdown listbox across symbol and contract type
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "sol" } });
    const listbox = screen.getByTestId("download-instrument-listbox");
    expect(within(listbox).getByTestId("download-instrument-option-BINANCE:SOL-USDT-PERP")).toBeTruthy();
    expect(within(listbox).getByTestId("download-instrument-option-BINANCE:SOL-USDT-SPOT")).toBeTruthy();
    expect(within(listbox).queryByTestId("download-instrument-option-BINANCE:BTC-USDT-PERP")).toBeNull();

    // Multi-token search + ArrowDown / Enter keyboard selection picks spot and unchecks derivatives
    fireEvent.change(input, { target: { value: "sol" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(screen.queryByTestId("download-instrument-listbox")).toBeNull();
    expect(input.value).toBe("BINANCE:SOL-USDT-SPOT (现货)");
    const derivCheckbox = screen.getByTestId("download-include-derivatives") as HTMLInputElement;
    expect(derivCheckbox.disabled).toBe(true);
    expect(derivCheckbox.checked).toBe(false);

    // Multi-token search + clicking a perpetual option re-enables derivatives; Escape closes dropdown without closing modal
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "sol 永续" } });
    const perpListbox = screen.getByTestId("download-instrument-listbox");
    expect(within(perpListbox).queryByTestId("download-instrument-option-BINANCE:SOL-USDT-SPOT")).toBeNull();
    fireEvent.click(screen.getByTestId("download-instrument-option-BINANCE:SOL-USDT-PERP"));
    expect(input.value).toBe("BINANCE:SOL-USDT-PERP (永续)");
    expect(derivCheckbox.disabled).toBe(false);
    expect(derivCheckbox.checked).toBe(true);

    fireEvent.focus(input);
    expect(screen.getByTestId("download-instrument-listbox")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("download-instrument-listbox")).toBeNull();
    expect(screen.getByTestId("data-downloads-dialog")).toBeTruthy();

    // Clicking the inline sync button triggers a live exchange refresh
    fireEvent.click(screen.getByTestId("download-sync-markets-btn"));
    await waitFor(() => {
      expect(calls.discoverVenueInstruments).toHaveBeenCalledWith("binance", { refresh: true });
    });
  });

  it("shows ChartPane bar-continuity-badge on gap, triggers incremental sync on click, and clears once completed", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 390 });
    const gappedDatasets: LocalDatasetSummary[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        venue: "binance",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1h",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_000_600_000,
            barCount: 8,
            gapWindows: [{ startTs: 1_700_000_180_000, endTs: 1_700_000_300_000 }],
          },
        ],
        hasDerivatives: true,
        bytesOnDisk: 524_288,
        hasGaps: true,
      },
    ];
    const { client, calls, setLocalDatasets, emitEvent } = makeFakeGatewayClient({
      localDatasets: gappedDatasets,
    });

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("bar-continuity-badge").textContent).toBe("Gap detected · Sync");
    });

    fireEvent.click(screen.getByTestId("bar-continuity-badge"));

    await waitFor(() => {
      expect(calls.syncLocalDatasets).toHaveBeenCalledWith({ instrumentId: "BINANCE:BTC-USDT-PERP" });
      const badge = screen.getByTestId("bar-continuity-badge") as HTMLButtonElement;
      expect(badge.textContent).toBe("Syncing gap...");
      expect(badge.disabled).toBe(true);
    });

    // Clear gap and emit COMPLETED download.updated -> badge disappears after dataset refresh
    setLocalDatasets([
      {
        ...gappedDatasets[0]!,
        hasGaps: false,
        timeframes: [{ ...gappedDatasets[0]!.timeframes[0]!, gapWindows: [] }],
      },
    ]);
    emitEvent({
      type: "download.updated",
      tsUtc: 1_700_000_300_000,
      job: {
        jobId: "sync-1",
        venue: "binance",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframes: ["1h"],
        includeDerivatives: true,
        rangePreset: "incremental",
        startTs: 1_700_000_000_000,
        endTs: 1_700_000_300_000,
        state: "COMPLETED",
        progressPct: 100,
        barsDownloaded: 2,
        derivativesDownloaded: 0,
        coverage: { bytesOnDisk: 524_288 },
        createdTs: 1_700_000_240_000,
        updatedTs: 1_700_000_300_000,
      },
    });

    await waitFor(() => {
      expect(screen.queryByTestId("bar-continuity-badge")).toBeNull();
    });
  });

  it("supports clearing Viewing Cache and deleting an Archived Dataset with confirmation across zh-CN & en", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const initialDatasets: LocalDatasetSummary[] = [
      {
        instrumentId: "OKX:BTC-USDT-PERP",
        venue: "okx",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1m",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_000_600_000,
            barCount: 10,
            gapWindows: [],
          },
        ],
        hasDerivatives: false,
        bytesOnDisk: 2_097_152,
        hasGaps: false,
      },
    ];
    const { client, calls } = makeFakeGatewayClient({
      localDatasets: initialDatasets,
      viewingCacheStats: {
        instrumentIds: ["BINANCE:SOL-USDT-PERP", "OKX:DOGE-USDT-PERP"],
        instrumentCount: 2,
        barCount: 240,
        derivativeCount: 18,
        liquidationCount: 4,
        orderBookSummaryCount: 2,
        totalRowCount: 264,
        bytesOnDisk: 65_536,
        maxRetentionDays: 7,
        maxBarsPerInstrument: 1000,
      },
    });

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      expect(screen.getByTestId("open-downloads-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("open-downloads-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("viewing-cache-summary").textContent).toContain("264");
    });

    // Clear Viewing Cache with confirmation bar (cancel first, then confirm)
    fireEvent.click(screen.getByTestId("clear-viewing-cache-btn"));
    expect(screen.getByTestId("viewing-cache-confirm-bar")).toBeTruthy();
    fireEvent.click(screen.getByTestId("cancel-clear-viewing-cache-btn"));
    expect(screen.queryByTestId("viewing-cache-confirm-bar")).toBeNull();
    expect(calls.clearViewingCache).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("clear-viewing-cache-btn"));
    fireEvent.click(screen.getByTestId("confirm-clear-viewing-cache-btn"));
    await waitFor(() => {
      expect(calls.clearViewingCache).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("viewing-cache-feedback").textContent).toContain("264");
      expect(screen.getByTestId("viewing-cache-empty")).toBeTruthy();
      expect((screen.getByTestId("clear-viewing-cache-btn") as HTMLButtonElement).disabled).toBe(
        true,
      );
    });

    // Delete Archived Dataset with confirmation bar
    fireEvent.click(screen.getByTestId("delete-dataset-OKX:BTC-USDT-PERP"));
    expect(screen.getByTestId("delete-dataset-confirm-OKX:BTC-USDT-PERP")).toBeTruthy();
    fireEvent.click(screen.getByTestId("cancel-delete-dataset-OKX:BTC-USDT-PERP"));
    expect(screen.queryByTestId("delete-dataset-confirm-OKX:BTC-USDT-PERP")).toBeNull();

    fireEvent.click(screen.getByTestId("delete-dataset-OKX:BTC-USDT-PERP"));
    fireEvent.click(screen.getByTestId("confirm-delete-dataset-OKX:BTC-USDT-PERP"));
    await waitFor(() => {
      expect(calls.deleteArchivedDataset).toHaveBeenCalledWith("OKX:BTC-USDT-PERP");
      expect(screen.queryByTestId("local-dataset-OKX:BTC-USDT-PERP")).toBeNull();
      expect(screen.getByTestId("local-datasets-sync-feedback").textContent).toContain("2.00 MB");
    });

    // Switch locale to English & verify empty state copy
    fireEvent.click(
      within(screen.getByTestId("data-downloads-dialog")).getByRole("button", {
        name: /关闭|Close/i,
      }),
    );
    fireEvent.click(screen.getByTestId("locale-toggle"));
    fireEvent.click(screen.getByTestId("open-downloads-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("viewing-cache-empty").textContent).toContain(
        "Viewing cache is empty",
      );
    });
  });

  it("enforces single-home controls with zero duplicate entrypoints", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("workbench-right-rail")).toBeTruthy();
    });

    // No redundant left rail, top-bar draft/alert buttons, chart toolbar drawer buttons, quick strip, or right-rail alert/trigger buttons
    expect(screen.queryByTestId("workbench-left-rail")).toBeNull();
    expect(screen.queryByTestId("header-drafts-btn")).toBeNull();
    expect(screen.queryByTestId("header-alerts-btn")).toBeNull();
    expect(screen.queryByTestId("chart-open-plugins-btn")).toBeNull();
    expect(screen.queryByTestId("chart-open-overlays-btn")).toBeNull();
    expect(screen.queryByTestId("open-orderbook-inspector-btn")).toBeNull();
    expect(screen.queryByTestId("chart-quick-strip")).toBeNull();
    expect(screen.queryByTestId("right-rail-alerts")).toBeNull();
    expect(screen.queryByTestId("right-rail-triggers")).toBeNull();

    // Right rail opens dockable side panels inside dockview (no inner tab strip)
    fireEvent.click(screen.getByTestId("right-rail-plugins"));
    await waitFor(() => {
      expect(screen.getByTestId("docked-side-panel-plugins")).toBeTruthy();
      expect(screen.queryByTestId("inspector-tab-plugins")).toBeNull();
    });

    // Open Depth inspector and confirm pin-collector-btn appears only once (in chart toolbar)
    fireEvent.click(screen.getByTestId("right-rail-orderbook"));
    await waitFor(() => {
      expect(screen.getByTestId("panel-orderbook-inspector")).toBeTruthy();
    });
    expect(screen.getAllByTestId("pin-collector-btn")).toHaveLength(1);
  });

  it("formats high-precision derivative prices by priceScale and opens PerpMicrostructurePanel from right rail", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, emitEvent } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("derivatives-strip")).toBeTruthy();
    });

    emitEvent({
      type: "market.derivative",
      tsUtc: 1_700_000_260_000,
      record: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "mark_price",
        tsEvent: 1_700_000_260_000,
        tsAvailable: 1_700_000_260_050,
        value: assertDecimalStr("43046.30621739"),
      },
    });

    await waitFor(() => {
      const strip = screen.getByTestId("derivatives-strip");
      expect(strip.textContent).toContain("43046.3");
      expect(strip.textContent).not.toContain("43046.30621739");
    });

    // Open PerpMicrostructurePanel from right edge icon rail
    fireEvent.click(screen.getByTestId("right-rail-orderbook"));
    await waitFor(() => {
      const orderbookPanel = screen.getByTestId("panel-orderbook-inspector");
      expect(orderbookPanel.textContent).toContain("43046.3");
      expect(orderbookPanel.textContent).toContain("49950.0");
      expect(orderbookPanel.textContent).toContain("50340.0");
      expect(orderbookPanel.textContent).toContain("Live viewing & Evidence Snapshot slices only");
      expect(orderbookPanel.textContent).not.toContain("Micro From");
      expect(orderbookPanel.textContent).not.toContain("Collecting live");
    });
  });

  it("keeps current chart mounted with switching badge on timeframe switch and discards out-of-order responses", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient();

    let resolveLate4h: ((view: PointInTimeView) => void) | null = null;
    const late4hBars: BarRecord[] = Array.from({ length: 4 }, (_, i) => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "4h" as const,
      tsEvent: 1_700_000_000_000 + i * 14_400_000,
      tsAvailable: 1_700_000_000_000 + (i + 1) * 14_400_000,
      open: assertDecimalStr(String(41_000 + i * 100)),
      high: assertDecimalStr(String(41_200 + i * 100)),
      low: assertDecimalStr(String(40_900 + i * 100)),
      close: assertDecimalStr(String(41_150 + i * 100)),
      volume: assertDecimalStr("25"),
      isClosed: true,
    }));
    const bars15m: BarRecord[] = Array.from({ length: 3 }, (_, i) => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m" as const,
      tsEvent: 1_700_000_000_000 + i * 900_000,
      tsAvailable: 1_700_000_000_000 + (i + 1) * 900_000,
      open: assertDecimalStr(String(42_000 + i * 50)),
      high: assertDecimalStr(String(42_100 + i * 50)),
      low: assertDecimalStr(String(41_950 + i * 50)),
      close: assertDecimalStr(String(42_080 + i * 50)),
      volume: assertDecimalStr("12"),
      isClosed: true,
    }));

    const instruments = await client.listInstruments();
    const defaultInstrument = instruments[0]!;
    const baseQueryBars = client.queryBars.bind(client);
    client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
      if (tf === "4h") {
        return new Promise<PointInTimeView>((resolve) => {
          resolveLate4h = resolve;
        });
      }
      if (tf === "15m") {
        return {
          instrument: defaultInstrument,
          timeframe: "15m",
          cutoffTs: bars15m[bars15m.length - 1]!.tsAvailable,
          bars: bars15m,
          derivatives: [],
        };
      }
      return baseQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
    };

    const { container } = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    // Initial load: 1h · 5 bars
    await waitFor(() => {
      expect(container.querySelector(".talaria-chart-meta")?.textContent).toContain("1h · 5 bars");
    });

    const tfBar = screen.getByTestId("chart-timeframe-bar");

    // Switch to 4h while request stays pending: chart stays mounted on 1h · 5 bars with loading badge
    fireEvent.click(within(tfBar).getByRole("button", { name: "4h" }));
    await waitFor(() => {
      expect(screen.getByTestId("chart-loading-badge")).toBeTruthy();
      expect(container.querySelector(".talaria-chart-meta")?.textContent).toContain("1h · 5 bars");
    });

    // Rapidly switch to 15m before 4h resolves: 15m · 3 bars should render
    fireEvent.click(within(tfBar).getByRole("button", { name: "15m" }));
    await waitFor(() => {
      expect(container.querySelector(".talaria-chart-meta")?.textContent).toContain("15m · 3 bars");
      expect(screen.queryByTestId("chart-loading-badge")).toBeNull();
    });

    // Resolve the stale 4h request late: must NOT overwrite active 15m bars!
    expect(resolveLate4h).not.toBeNull();
    resolveLate4h!({
      instrument: defaultInstrument,
      timeframe: "4h",
      cutoffTs: late4hBars[late4hBars.length - 1]!.tsAvailable,
      bars: late4hBars,
      derivatives: [],
    });

    await waitFor(() => {
      expect(container.querySelector(".talaria-chart-meta")?.textContent).toContain("15m · 3 bars");
    });
  });

  it("loads earlier historical bars via load-more-history-btn using beforeTs and stops at earliest", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient();
    const instruments = await client.listInstruments();
    const defaultInstrument = instruments[0]!;
    const baseQueryBars = client.queryBars.bind(client);
    const baseTs = 1_700_000_000_000;
    const olderBars: BarRecord[] = [-3, -2, -1].map((i) => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h" as const,
      tsEvent: baseTs + i * 60_000,
      tsAvailable: baseTs + (i + 1) * 60_000,
      open: assertDecimalStr("49950"),
      high: assertDecimalStr("49980"),
      low: assertDecimalStr("49920"),
      close: assertDecimalStr("49960"),
      volume: assertDecimalStr("8"),
      isClosed: true,
    }));

    let historyCalls = 0;
    const queryBarsSpy = vi.spyOn(client, "queryBars").mockImplementation(
      async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
        if (beforeTs !== undefined) {
          historyCalls += 1;
          return {
            instrument: defaultInstrument,
            timeframe: tf,
            cutoffTs: cutoffTs ?? Date.now(),
            bars: historyCalls === 1 ? olderBars : [],
            derivatives: [],
          };
        }
        return baseQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives);
      },
    );

    const { container } = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    await waitFor(() => {
      expect(container.querySelector(".talaria-chart-meta")?.textContent).toContain("1h · 5 bars");
    });

    const loadMoreBtn = screen.getByTestId("load-more-history-btn") as HTMLButtonElement;
    expect(loadMoreBtn.disabled).toBe(false);
    fireEvent.click(loadMoreBtn);

    await waitFor(() => {
      expect(queryBarsSpy).toHaveBeenCalledWith(
        "BINANCE:BTC-USDT-PERP",
        "1h",
        expect.any(Number),
        300,
        true,
        baseTs,
      );
      expect(container.querySelector(".talaria-chart-meta")?.textContent).toContain("1h · 8 bars");
    });

    // Click again when exchange has no older bars -> transitions to Earliest (disabled)
    fireEvent.click(screen.getByTestId("load-more-history-btn"));
    await waitFor(() => {
      const btn = screen.getByTestId("load-more-history-btn") as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      expect(btn.textContent).toBe("Earliest");
    });
  });

  it("renders new timeframe bars immediately even while computeChartState is still pending", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient();
    const instruments = await client.listInstruments();
    const defaultInstrument = instruments[0]!;
    const bars4h: BarRecord[] = Array.from({ length: 4 }, (_, i) => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "4h" as const,
      tsEvent: 1_700_000_000_000 + i * 14_400_000,
      tsAvailable: 1_700_000_000_000 + (i + 1) * 14_400_000,
      open: assertDecimalStr(String(41_000 + i * 100)),
      high: assertDecimalStr(String(41_200 + i * 100)),
      low: assertDecimalStr(String(40_900 + i * 100)),
      close: assertDecimalStr(String(41_150 + i * 100)),
      volume: assertDecimalStr("25"),
      isClosed: true,
    }));

    let resolve4hState!: (res: ChartStateResponse) => void;
    const baseQueryBars = client.queryBars.bind(client);
    const baseComputeState = client.computeChartState.bind(client);
    client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
      if (tf === "4h") {
        return {
          instrument: defaultInstrument,
          timeframe: "4h",
          cutoffTs: bars4h[bars4h.length - 1]!.tsAvailable,
          bars: bars4h,
          derivatives: [],
        };
      }
      return baseQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
    };
    client.computeChartState = async (instId, tf, cutoffTs, limitBars) => {
      if (tf === "4h") {
        return new Promise<ChartStateResponse>((resolve) => {
          resolve4hState = resolve;
        });
      }
      return baseComputeState(instId, tf, cutoffTs, limitBars);
    };

    const { container } = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    await waitFor(() => {
      expect(container.querySelector(".talaria-chart-meta")?.textContent).toContain("1h · 5 bars");
    });

    fireEvent.click(within(screen.getByTestId("chart-timeframe-bar")).getByRole("button", { name: "4h" }));

    // Bars must appear immediately even before computeChartState resolves
    await waitFor(() => {
      expect(container.querySelector(".talaria-chart-meta")?.textContent).toContain("4h · 4 bars");
      expect(screen.queryByTestId("chart-loading-badge")).toBeNull();
    });

    resolve4hState({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "4h",
      cutoffTs: Date.now(),
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [],
    });
  });

  it("merges market.bars_backfilled WS events without duplicates and refreshes chart state", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, emitEvent } = makeFakeGatewayClient();
    const computeSpy = vi.spyOn(client, "computeChartState");
    const listOverlaysSpy = vi.spyOn(client, "listOverlays");

    const { container } = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    await waitFor(() => {
      expect(container.querySelector(".talaria-chart-meta")?.textContent).toContain("1h · 5 bars");
    });

    const computeCountBefore = computeSpy.mock.calls.length;
    const overlaysCountBefore = listOverlaysSpy.mock.calls.length;
    const baseTs = 1_700_000_000_000;

    // Emit backfilled bars: 1 existing bar (updated close/revision 2) + 2 healed bars + 1 wrong-timeframe bar (ignored)
    emitEvent({
      type: "market.bars_backfilled",
      tsUtc: baseTs + 420_000,
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      reason: "gap_heal",
      bars: [
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          tsEvent: baseTs + 240_000,
          tsAvailable: baseTs + 300_000,
          open: assertDecimalStr("50040"),
          high: assertDecimalStr("50070"),
          low: assertDecimalStr("50030"),
          close: assertDecimalStr("50065"),
          volume: assertDecimalStr("22"),
          isClosed: true,
          revision: 2,
        },
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          tsEvent: baseTs + 300_000,
          tsAvailable: baseTs + 360_000,
          open: assertDecimalStr("50065"),
          high: assertDecimalStr("50090"),
          low: assertDecimalStr("50055"),
          close: assertDecimalStr("50085"),
          volume: assertDecimalStr("19"),
          isClosed: true,
          revision: 1,
        },
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          tsEvent: baseTs + 360_000,
          tsAvailable: baseTs + 420_000,
          open: assertDecimalStr("50085"),
          high: assertDecimalStr("50105"),
          low: assertDecimalStr("50080"),
          close: assertDecimalStr("50100"),
          volume: assertDecimalStr("24"),
          isClosed: true,
          revision: 1,
        },
      ],
    });

    // Different timeframe event should be ignored
    emitEvent({
      type: "market.bars_backfilled",
      tsUtc: baseTs + 420_000,
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      reason: "catchup",
      bars: [
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "15m",
          tsEvent: baseTs + 900_000,
          tsAvailable: baseTs + 1_800_000,
          open: assertDecimalStr("50100"),
          high: assertDecimalStr("50120"),
          low: assertDecimalStr("50090"),
          close: assertDecimalStr("50110"),
          volume: assertDecimalStr("40"),
          isClosed: true,
        },
      ],
    });

    await waitFor(() => {
      expect(container.querySelector(".talaria-chart-meta")?.textContent).toContain("1h · 7 bars");
      expect(screen.getByTestId("panel-chart").textContent).toContain("50100");
    });

    // Debounced computeChartState + listOverlays should fire after ~250ms
    await waitFor(() => {
      expect(computeSpy.mock.calls.length).toBeGreaterThan(computeCountBefore);
      expect(listOverlaysSpy.mock.calls.length).toBeGreaterThan(overlaysCountBefore);
    });
  });

  it("renders storage-tier-badge for Viewing Cache vs Archived Dataset across zh-CN/en and opens Downloads modal", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient({
      localDatasets: [],
    });

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      const tierBadge = screen.getByTestId("storage-tier-badge");
      expect(tierBadge.textContent).toBe("临时缓存");
      expect(tierBadge.className).toContain("is-viewing-cache");
    });

    // Switch to English -> Viewing Cache
    fireEvent.click(screen.getByTestId("locale-toggle"));
    await waitFor(() => {
      const tierBadge = screen.getByTestId("storage-tier-badge");
      expect(tierBadge.textContent).toBe("Viewing Cache");
      expect(tierBadge.className).toContain("is-viewing-cache");
    });

    // Clicking storage-tier-badge opens DataDownloadsModal
    fireEvent.click(screen.getByTestId("storage-tier-badge"));
    await waitFor(() => {
      expect(screen.getByTestId("data-downloads-dialog")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByTestId("data-downloads-dialog")).getByRole("button", { name: "Close" }));

    // Now test Archived state with localDatasets containing BINANCE:BTC-USDT-PERP
    cleanup();
    const archivedDatasets: LocalDatasetSummary[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        venue: "binance",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1m",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_000_240_000,
            barCount: 5,
            gapWindows: [],
          },
        ],
        hasDerivatives: true,
        bytesOnDisk: 128_000,
        hasGaps: false,
      },
    ];
    const archivedSetup = makeFakeGatewayClient({ localDatasets: archivedDatasets });
    render(
      <App
        gatewayClient={archivedSetup.client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
      />,
    );

    await waitFor(() => {
      const archivedBadge = screen.getByTestId("storage-tier-badge");
      expect(archivedBadge.textContent).toBe("已归档");
      expect(archivedBadge.className).toContain("is-archived");
    });

    fireEvent.click(screen.getByTestId("locale-toggle"));
    await waitFor(() => {
      const archivedBadge = screen.getByTestId("storage-tier-badge");
      expect(archivedBadge.textContent).toBe("Archived");
      expect(archivedBadge.className).toContain("is-archived");
    });

    // Switch to spot instrument -> storage-tier-badge remains visible, spot-coverage-badge shows K-line range
    fireEvent.click(screen.getByTestId("instrument-picker-trigger"));
    await waitFor(() => {
      expect(screen.getByTestId("venue-option-okx")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("venue-option-okx"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT"));
    await waitFor(() => {
      expect(screen.getByTestId("storage-tier-badge").textContent).toBe("Viewing Cache");
      expect(screen.getByTestId("spot-coverage-badge")).toBeTruthy();
      expect(screen.queryByTestId("microstructure-coverage-badge")).toBeNull();
    });

    fireEvent.click(screen.getByTestId("spot-coverage-badge"));
    await waitFor(() => {
      expect(screen.getByTestId("coverage-bars-range")).toBeTruthy();
      expect(screen.queryByTestId("coverage-derivatives-range")).toBeNull();
      expect(screen.getByTestId("coverage-download-history-btn")).toBeTruthy();
    });
  });

  it("displays multi-dimension coverage boundaries, derivative gap warning, and download CTA in coverage popover", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const barStart = 1_700_000_000_000;
    const derivStart = 1_700_000_120_000; // later than barStart -> triggers gap warning
    const derivEnd = 1_700_000_240_000;

    const archivedDatasets: LocalDatasetSummary[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        venue: "binance",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1m",
            earliestBarTs: barStart,
            latestBarTs: derivEnd,
            barCount: 5,
            gapWindows: [],
          },
        ],
        hasDerivatives: true,
        earliestDerivativeTs: derivStart,
        latestDerivativeTs: derivEnd,
        derivativeCoverages: [
          {
            kind: "funding_rate",
            earliestTs: derivStart,
            latestTs: derivEnd,
            recordCount: 3,
            availability: "AVAILABLE",
            venueTier: "FULL_HISTORY",
          },
          {
            kind: "open_interest",
            recordCount: 0,
            availability: "MISSING",
            venueTier: "FULL_HISTORY",
          },
        ],
        bytesOnDisk: 256_000,
        hasGaps: false,
      },
    ];

    const { client } = makeFakeGatewayClient({ localDatasets: archivedDatasets });
    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("microstructure-coverage-badge")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("microstructure-coverage-badge"));

    await waitFor(() => {
      expect(screen.getByTestId("microstructure-coverage-popover")).toBeTruthy();
      const barsRange = screen.getByTestId("coverage-bars-range");
      expect(barsRange.textContent).toContain("5 bars");
      const derivRange = screen.getByTestId("coverage-derivatives-range");
      expect(derivRange.textContent).toContain("1/2 kinds");
      const derivGap = screen.getByTestId("coverage-derivatives-gap-note");
      expect(derivGap.textContent).toContain("OHLCV price data");
    });

    fireEvent.click(screen.getByTestId("coverage-download-history-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("data-downloads-dialog")).toBeTruthy();
    });

    // Unarchived viewing-cache dataset spanning > 7d also shows Viewing Cache window & gap note
    cleanup();
    const unarchivedSetup = makeFakeGatewayClient({ localDatasets: [] });
    const instruments = await unarchivedSetup.client.listInstruments();
    const defaultInst = instruments[0]!;
    const oldBarStart = 1_700_000_000_000 - 10 * 86_400_000;
    const wideBars: BarRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: oldBarStart,
        tsAvailable: oldBarStart + 60_000,
        open: assertDecimalStr("48000"),
        high: assertDecimalStr("48100"),
        low: assertDecimalStr("47900"),
        close: assertDecimalStr("48050"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: 1_700_000_240_000,
        tsAvailable: 1_700_000_300_000,
        open: assertDecimalStr("50040"),
        high: assertDecimalStr("50080"),
        low: assertDecimalStr("50020"),
        close: assertDecimalStr("50060"),
        volume: assertDecimalStr("12"),
        isClosed: true,
      },
    ];
    unarchivedSetup.client.queryBars = async (_inst, tf) => ({
      instrument: defaultInst,
      timeframe: tf,
      cutoffTs: wideBars[1]!.tsAvailable,
      bars: wideBars,
      derivatives: [],
    });

    render(
      <App
        gatewayClient={unarchivedSetup.client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("microstructure-coverage-badge")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("microstructure-coverage-badge"));

    await waitFor(() => {
      expect(screen.getByTestId("coverage-derivatives-range").textContent).toContain("Viewing Cache");
      expect(screen.getByTestId("coverage-derivatives-gap-note").textContent).toContain(
        "OHLCV price data",
      );
    });
  });

  it("defers setFocusedStreams until queryBars resolves on timeframe switches and skips superseded timeframes", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls } = makeFakeGatewayClient();
    const instruments = await client.listInstruments();
    const defaultInst = instruments[0]!;
    const callOrder: string[] = [];

    let resolve2hBars!: (view: PointInTimeView) => void;
    const baseQueryBars = client.queryBars.bind(client);
    client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
      callOrder.push(`queryBars:${tf}`);
      if (tf === "2h") {
        return new Promise<PointInTimeView>((resolve) => {
          resolve2hBars = resolve;
        });
      }
      return baseQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
    };
    const baseSetFocused = client.setFocusedStreams!.bind(client);
    client.setFocusedStreams = async (targets) => {
      for (const target of targets) {
        callOrder.push(`setFocusedStreams:${target.timeframe}`);
      }
      return baseSetFocused(targets);
    };

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(calls.setFocusedStreams).toHaveBeenCalledWith([
        { instrumentId: "BINANCE:BTC-USDT-PERP", timeframe: "1h" },
      ]);
    });

    callOrder.length = 0;
    calls.setFocusedStreams.mockClear();

    const tfBar = screen.getByTestId("chart-timeframe-bar");
    fireEvent.click(within(tfBar).getByRole("button", { name: "2h" }));

    await waitFor(() => {
      expect(callOrder).toContain("queryBars:2h");
    });
    // setFocusedStreams must not fire while 2h queryBars is still pending
    expect(callOrder).not.toContain("setFocusedStreams:2h");

    // Rapidly switch to 4h before 2h queryBars resolves
    fireEvent.click(within(tfBar).getByRole("button", { name: "4h" }));

    await waitFor(() => {
      expect(callOrder).toContain("setFocusedStreams:4h");
    });

    // Resolving stale 2h queryBars must not trigger setFocusedStreams:2h
    resolve2hBars({
      instrument: defaultInst,
      timeframe: "2h",
      cutoffTs: Date.now(),
      bars: [],
      derivatives: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(callOrder).not.toContain("setFocusedStreams:2h");
    expect(callOrder.indexOf("queryBars:4h")).toBeLessThan(
      callOrder.indexOf("setFocusedStreams:4h"),
    );
  });

  it("shows ChartPane bar-continuity-badge on unarchived Viewing Cache gap and retries via refreshAll on click", async () => {
    const baseTs = 1_700_000_000_000;
    const gappedBars: BarRecord[] = [0, 1, 5, 6].map((i) => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: baseTs + i * 3_600_000,
      tsAvailable: baseTs + (i + 1) * 3_600_000,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50010"),
      low: assertDecimalStr("49990"),
      close: assertDecimalStr("50005"),
      volume: assertDecimalStr("10.0"),
      isClosed: true,
    }));

    const { client, calls } = makeFakeGatewayClient({ localDatasets: [] });
    const instruments = await client.listInstruments();
    const defaultInst = instruments[0]!;
    let healed = false;
    client.queryBars = vi.fn(async (instId, tf, cutoffTs) => {
      if (!healed) {
        return {
          instrument: defaultInst,
          timeframe: tf,
          cutoffTs,
          bars: gappedBars,
          derivatives: [],
        };
      }
      return {
        instrument: defaultInst,
        timeframe: tf,
        cutoffTs,
        bars: makeSampleBars(instId),
        derivatives: [],
      };
    });

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      expect(screen.getByTestId("bar-continuity-badge").textContent).toBe("存在断层 · 点击重试");
    });

    healed = true;
    const queryCallsBeforeClick = (client.queryBars as ReturnType<typeof vi.fn>).mock.calls.length;
    fireEvent.click(screen.getByTestId("bar-continuity-badge"));

    await waitFor(() => {
      expect((client.queryBars as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(
        queryCallsBeforeClick,
      );
      expect(screen.queryByTestId("bar-continuity-badge")).toBeNull();
    });
    expect(calls.syncLocalDatasets).not.toHaveBeenCalled();
  });

  it("defaults to single dockview panel without legacy fixed layout buttons and exposes New Chart & Reset Layout", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("workbench-chart-workspace")).toBeTruthy();
      expect(screen.getByTestId("chart-grid-cell-pane-0")).toBeTruthy();
    });

    const workspace = screen.getByTestId("workbench-chart-workspace");
    expect(workspace.getAttribute("data-pane-count")).toBe("1");
    expect(screen.getByTestId("chart-tab-pane-0")).toBeTruthy();
    expect(screen.queryByTestId("chart-grid-cell-pane-1")).toBeNull();
    expect(screen.queryByTestId("chart-pane-header-pane-0")).toBeNull();
    expect(screen.queryByTestId("pane-close-btn-pane-0")).toBeNull();
    expect(
      within(screen.getByTestId("chart-timeframe-bar"))
        .getByRole("button", { name: "1h" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(screen.getByTestId("add-chart-btn")).toBeTruthy();
    expect(screen.getByTestId("reset-layout-btn")).toBeTruthy();
    expect(screen.queryByTestId("chart-layout-switcher")).toBeNull();
    expect(screen.queryByTestId("layout-btn-single")).toBeNull();
    expect(screen.queryByTestId("layout-btn-split-v")).toBeNull();
    expect(screen.queryByTestId("layout-btn-split-h")).toBeNull();
    expect(screen.queryByTestId("layout-btn-grid-4")).toBeNull();
    expect(screen.queryByTestId("chart-link-symbol-btn")).toBeNull();
    expect(screen.getByTestId("chart-link-menu-btn")).toBeTruthy();
    expect(screen.getByTestId("vela-attribution").querySelector("a")?.getAttribute("href")).toBe(
      "https://velacharts.dev",
    );
  });

  it("opens new chart panels via New Chart picker, tracks focus, and subscribes all open streams", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls } = makeFakeGatewayClient();
    const queryBarsSpy = vi.spyOn(client, "queryBars");

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(calls.setFocusedStreams).toHaveBeenCalledWith([
        { instrumentId: "BINANCE:BTC-USDT-PERP", timeframe: "1h" },
      ]);
    });

    calls.setFocusedStreams.mockClear();
    fireEvent.click(screen.getByTestId("add-chart-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP"));

    await waitFor(() => {
      expect(screen.getByTestId("workbench-chart-workspace").getAttribute("data-pane-count")).toBe(
        "2",
      );
      expect(screen.getByTestId("chart-pane-header-pane-0")).toBeTruthy();
      expect(screen.getByTestId("chart-pane-header-pane-1")).toBeTruthy();
      expect(screen.getByTestId("chart-grid-cell-pane-1").getAttribute("data-pane-focused")).toBe(
        "true",
      );
      expect(queryBarsSpy).toHaveBeenCalledWith(
        "BINANCE:SOL-USDT-PERP",
        "1h",
        expect.any(Number),
        200,
        true,
      );
      expect(calls.setFocusedStreams).toHaveBeenLastCalledWith([
        { instrumentId: "BINANCE:BTC-USDT-PERP", timeframe: "1h" },
        { instrumentId: "BINANCE:SOL-USDT-PERP", timeframe: "1h" },
      ]);
    });

    // Both panels show visible Vela attribution links
    expect(screen.getAllByTestId("vela-attribution")).toHaveLength(2);
    for (const attr of screen.getAllByTestId("vela-attribution")) {
      expect(attr.querySelector("a")?.textContent).toBe("Vela");
    }
  });

  it("supports click-to-focus perimeter sync, independent per-pane timeframe & symbol switching, and maximize/restore", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls } = makeFakeGatewayClient();
    const queryBarsSpy = vi.spyOn(client, "queryBars");

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("add-chart-btn")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("add-chart-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP"));

    await waitFor(() => {
      expect(screen.getByTestId("chart-grid-cell-pane-1").getAttribute("data-pane-focused")).toBe(
        "true",
      );
    });

    const queryCountBeforeFocus = queryBarsSpy.mock.calls.length;
    fireEvent.mouseDown(screen.getByTestId("chart-grid-cell-pane-0"));
    await waitFor(() => {
      expect(screen.getByTestId("chart-grid-cell-pane-0").getAttribute("data-pane-focused")).toBe(
        "true",
      );
      expect(screen.getByTestId("chart-grid-cell-pane-1").getAttribute("data-pane-focused")).toBe(
        "false",
      );
    });
    expect(queryBarsSpy.mock.calls.length).toBe(queryCountBeforeFocus);

    // Change timeframe on pane-1 only; pane-0 stays at 1h
    const pane1El = screen.getByTestId("chart-grid-cell-pane-1");
    const pane0El = screen.getByTestId("chart-grid-cell-pane-0");
    fireEvent.click(within(pane1El).getByRole("button", { name: "30m" }));

    await waitFor(() => {
      expect(
        within(pane1El).getByRole("button", { name: "30m" }).getAttribute("aria-pressed"),
      ).toBe("true");
      expect(
        within(pane0El).getByRole("button", { name: "1h" }).getAttribute("aria-pressed"),
      ).toBe("true");
      expect(calls.setFocusedStreams).toHaveBeenLastCalledWith([
        { instrumentId: "BINANCE:BTC-USDT-PERP", timeframe: "1h" },
        { instrumentId: "BINANCE:SOL-USDT-PERP", timeframe: "30m" },
      ]);
    });

    // Switch symbol on pane-1 only via pane header symbol trigger
    fireEvent.click(screen.getByTestId("pane-symbol-btn-pane-1"));
    await waitFor(() => {
      expect(screen.getByTestId("venue-option-okx")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("venue-option-okx"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT"));

    await waitFor(() => {
      expect(screen.getByTestId("pane-symbol-btn-pane-1").textContent).toContain("OKX");
      expect(screen.getByTestId("pane-symbol-btn-pane-0").textContent).toContain("BTC/USDT");
      expect(screen.getByTestId("workbench-statusbar").textContent).toContain("OKX:SOL-USDT-SPOT");
    });

    // Maximize & restore button on group header
    const maxButtons = document.querySelectorAll<HTMLButtonElement>(
      '[data-testid^="pane-maximize-btn-"]',
    );
    expect(maxButtons.length).toBeGreaterThanOrEqual(2);
    const firstMaxBtn = maxButtons[0]!;
    expect(firstMaxBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(firstMaxBtn);
    await waitFor(() => {
      expect(firstMaxBtn.getAttribute("aria-pressed")).toBe("true");
    });
    fireEvent.click(firstMaxBtn);
    await waitFor(() => {
      expect(firstMaxBtn.getAttribute("aria-pressed")).toBe("false");
    });
  });

  it("syncs symbols across all dockview panes while preserving per-pane timeframes when link-symbol is enabled", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("add-chart-btn")).toBeTruthy();
    });

    // Add second pane with SOL/USDT and set its timeframe to 15m
    fireEvent.click(screen.getByTestId("add-chart-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP"));
    await waitFor(() => {
      expect(screen.getByTestId("chart-link-menu-btn")).toBeTruthy();
      expect(screen.getByTestId("chart-grid-cell-pane-1")).toBeTruthy();
    });

    fireEvent.click(
      within(screen.getByTestId("chart-grid-cell-pane-1")).getByRole("button", { name: "15m" }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("pane-symbol-btn-pane-1").textContent).toContain("SOL/USDT");
      expect(screen.getByTestId("pane-symbol-btn-pane-0").textContent).toContain("BTC/USDT");
    });

    // Open linkage menu and enable symbol link while pane-1 (SOL/USDT) is focused -> pane-0 syncs to SOL/USDT, keeping 1h/15m
    fireEvent.click(screen.getByTestId("chart-link-menu-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("link-toggle-symbol")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("link-toggle-symbol"));
    await waitFor(() => {
      expect((screen.getByTestId("link-toggle-symbol") as HTMLInputElement).checked).toBe(true);
      expect(screen.getByTestId("pane-symbol-btn-pane-0").textContent).toContain("SOL/USDT");
      expect(screen.getByTestId("pane-symbol-btn-pane-1").textContent).toContain("SOL/USDT");
      expect(calls.setFocusedStreams).toHaveBeenLastCalledWith([
        { instrumentId: "BINANCE:SOL-USDT-PERP", timeframe: "1h" },
        { instrumentId: "BINANCE:SOL-USDT-PERP", timeframe: "15m" },
      ]);
    });

    // Switching symbol in pane-0 while linked updates both panes together
    fireEvent.click(screen.getByTestId("pane-symbol-btn-pane-0"));
    await waitFor(() => {
      expect(screen.getByTestId("venue-option-okx")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("venue-option-okx"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT"));

    await waitFor(() => {
      expect(screen.getByTestId("pane-symbol-btn-pane-0").textContent).toContain("OKX");
      expect(screen.getByTestId("pane-symbol-btn-pane-1").textContent).toContain("OKX");
      expect(calls.setFocusedStreams).toHaveBeenLastCalledWith([
        { instrumentId: "OKX:SOL-USDT-SPOT", timeframe: "1h" },
        { instrumentId: "OKX:SOL-USDT-SPOT", timeframe: "15m" },
      ]);
    });
  });

  it("exposes 5 independent linkage switches, syncs timeframes when enabled, persists with layout, and resets on Reset Layout", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls } = makeFakeGatewayClient();

    const firstRender = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("add-chart-btn")).toBeTruthy();
    });

    // Add second pane with SOL/USDT
    fireEvent.click(screen.getByTestId("add-chart-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP"));
    await waitFor(() => {
      expect(screen.getByTestId("chart-grid-cell-pane-1")).toBeTruthy();
    });

    // Open linkage menu -> verify 5 switches and defaults
    fireEvent.click(screen.getByTestId("chart-link-menu-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("chart-link-menu-popover")).toBeTruthy();
    });

    const symbolChk = screen.getByTestId("link-toggle-symbol") as HTMLInputElement;
    const tfChk = screen.getByTestId("link-toggle-timeframe") as HTMLInputElement;
    const crosshairChk = screen.getByTestId("link-toggle-crosshair") as HTMLInputElement;
    const viewportChk = screen.getByTestId("link-toggle-viewport") as HTMLInputElement;
    const drawingsChk = screen.getByTestId("link-toggle-drawings") as HTMLInputElement;

    expect(symbolChk.checked).toBe(false);
    expect(tfChk.checked).toBe(false);
    expect(crosshairChk.checked).toBe(false);
    expect(viewportChk.checked).toBe(false);
    expect(drawingsChk.checked).toBe(false);

    // Toggle timeframe, viewport, and drawings independently
    fireEvent.click(tfChk);
    fireEvent.click(viewportChk);
    fireEvent.click(drawingsChk);

    await waitFor(() => {
      expect((screen.getByTestId("link-toggle-timeframe") as HTMLInputElement).checked).toBe(true);
      expect((screen.getByTestId("link-toggle-viewport") as HTMLInputElement).checked).toBe(true);
      expect((screen.getByTestId("link-toggle-drawings") as HTMLInputElement).checked).toBe(true);
    });

    // Switching timeframe on pane-0 syncs pane-1 to 4h while keeping distinct symbols
    fireEvent.click(
      within(screen.getByTestId("chart-grid-cell-pane-0")).getByRole("button", { name: "4h" }),
    );
    await waitFor(() => {
      expect(
        within(screen.getByTestId("chart-grid-cell-pane-0"))
          .getByRole("button", { name: "4h" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
      expect(
        within(screen.getByTestId("chart-grid-cell-pane-1"))
          .getByRole("button", { name: "4h" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
      expect(calls.setFocusedStreams).toHaveBeenLastCalledWith([
        { instrumentId: "BINANCE:BTC-USDT-PERP", timeframe: "4h" },
        { instrumentId: "BINANCE:SOL-USDT-PERP", timeframe: "4h" },
      ]);
    });

    // Remount restores all 5 linkage switch states alongside the layout
    firstRender.unmount();
    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);
    await waitFor(() => {
      expect(screen.getByTestId("chart-link-menu-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("chart-link-menu-btn"));
    await waitFor(() => {
      expect((screen.getByTestId("link-toggle-symbol") as HTMLInputElement).checked).toBe(false);
      expect((screen.getByTestId("link-toggle-timeframe") as HTMLInputElement).checked).toBe(true);
      expect((screen.getByTestId("link-toggle-crosshair") as HTMLInputElement).checked).toBe(false);
      expect((screen.getByTestId("link-toggle-viewport") as HTMLInputElement).checked).toBe(true);
      expect((screen.getByTestId("link-toggle-drawings") as HTMLInputElement).checked).toBe(true);
    });

    // Reset Layout restores default linkage settings
    fireEvent.click(screen.getByTestId("reset-layout-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("workbench-chart-workspace").getAttribute("data-pane-count")).toBe(
        "1",
      );
    });
    fireEvent.click(screen.getByTestId("chart-link-menu-btn"));
    await waitFor(() => {
      expect((screen.getByTestId("link-toggle-symbol") as HTMLInputElement).checked).toBe(false);
      expect((screen.getByTestId("link-toggle-timeframe") as HTMLInputElement).checked).toBe(false);
      expect((screen.getByTestId("link-toggle-crosshair") as HTMLInputElement).checked).toBe(false);
      expect((screen.getByTestId("link-toggle-viewport") as HTMLInputElement).checked).toBe(false);
      expect((screen.getByTestId("link-toggle-drawings") as HTMLInputElement).checked).toBe(false);
    });
  });

  it("closes dockview panels via tab close button, moves focus to adjacent panel, and shrinks focused streams", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("add-chart-btn")).toBeTruthy();
    });

    // Open pane-1 (SOL) and pane-2 (OKX BTC)
    fireEvent.click(screen.getByTestId("add-chart-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP"));
    await waitFor(() => {
      expect(screen.getByTestId("chart-grid-cell-pane-1")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("add-chart-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("venue-option-okx")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("venue-option-okx"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-OKX:BTC-USDT-PERP")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-OKX:BTC-USDT-PERP"));

    await waitFor(() => {
      expect(screen.getByTestId("workbench-chart-workspace").getAttribute("data-pane-count")).toBe(
        "3",
      );
      expect(calls.setFocusedStreams).toHaveBeenLastCalledWith([
        { instrumentId: "BINANCE:BTC-USDT-PERP", timeframe: "1h" },
        { instrumentId: "BINANCE:SOL-USDT-PERP", timeframe: "1h" },
        { instrumentId: "OKX:BTC-USDT-PERP", timeframe: "1h" },
      ]);
    });

    // Focus pane-0 and close it -> focus falls to adjacent pane and focused streams shrink
    fireEvent.mouseDown(screen.getByTestId("chart-grid-cell-pane-0"));
    await waitFor(() => {
      expect(screen.getByTestId("chart-grid-cell-pane-0").getAttribute("data-pane-focused")).toBe(
        "true",
      );
    });

    fireEvent.click(screen.getByTestId("pane-close-btn-pane-0"));
    await waitFor(() => {
      expect(screen.queryByTestId("chart-grid-cell-pane-0")).toBeNull();
      expect(screen.getByTestId("chart-grid-cell-pane-1")).toBeTruthy();
      expect(screen.getByTestId("chart-grid-cell-pane-2")).toBeTruthy();
      expect(calls.setFocusedStreams).toHaveBeenLastCalledWith([
        { instrumentId: "BINANCE:SOL-USDT-PERP", timeframe: "1h" },
        { instrumentId: "OKX:BTC-USDT-PERP", timeframe: "1h" },
      ]);
    });

    // Close pane-1 -> collapses to single pane-2 without close button
    fireEvent.click(screen.getByTestId("pane-close-btn-pane-1"));
    await waitFor(() => {
      expect(screen.getByTestId("workbench-chart-workspace").getAttribute("data-pane-count")).toBe(
        "1",
      );
      expect(screen.getByTestId("chart-grid-cell-pane-2")).toBeTruthy();
      expect(screen.queryByTestId("pane-close-btn-pane-2")).toBeNull();
      expect(calls.setFocusedStreams).toHaveBeenLastCalledWith([
        { instrumentId: "OKX:BTC-USDT-PERP", timeframe: "1h" },
      ]);
    });
  });

  it("persists dockview layout to localStorage, restores on remount, resets via Reset Layout, and recovers from corrupted storage", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient();

    const firstRender = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("add-chart-btn")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("add-chart-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP"));
    await waitFor(() => {
      expect(screen.getByTestId("chart-grid-cell-pane-1")).toBeTruthy();
    });

    fireEvent.click(
      within(screen.getByTestId("chart-grid-cell-pane-1")).getByRole("button", { name: "15m" }),
    );
    await waitFor(() => {
      expect(
        within(screen.getByTestId("chart-grid-cell-pane-1"))
          .getByRole("button", { name: "15m" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
      expect(window.localStorage.getItem(WORKBENCH_LAYOUT_STORAGE_KEY)).toBeTruthy();
    });

    // Remount restores previous 2-panel layout with symbols and timeframes
    firstRender.unmount();
    const secondRender = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("workbench-chart-workspace").getAttribute("data-pane-count")).toBe(
        "2",
      );
      expect(screen.getByTestId("pane-symbol-btn-pane-1").textContent).toContain("SOL/USDT");
      expect(
        within(screen.getByTestId("chart-grid-cell-pane-1"))
          .getByRole("button", { name: "15m" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
    });

    // Reset Layout restores default single BTC 1h chart
    fireEvent.click(screen.getByTestId("reset-layout-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("workbench-chart-workspace").getAttribute("data-pane-count")).toBe(
        "1",
      );
      expect(screen.getByTestId("chart-grid-cell-pane-0")).toBeTruthy();
      expect(screen.queryByTestId("chart-grid-cell-pane-1")).toBeNull();
    });

    // Corrupted localStorage falls back cleanly without crashing or error banner
    secondRender.unmount();
    window.localStorage.setItem(WORKBENCH_LAYOUT_STORAGE_KEY, "{broken-json");
    const thirdRender = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("workbench-chart-workspace").getAttribute("data-pane-count")).toBe(
        "1",
      );
      expect(screen.getByTestId("chart-grid-cell-pane-0")).toBeTruthy();
    });
    expect(document.querySelector(".error-banner")).toBeNull();

    // Valid JSON but broken dockview structure also recovers cleanly
    thirdRender.unmount();
    window.localStorage.setItem(
      WORKBENCH_LAYOUT_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        panes: [{ id: "pane-0", instrumentId: "BINANCE:BTC-USDT-PERP", timeframe: "1h" }],
        focusedPaneId: "pane-0",
        dockview: { grid: { root: "bad" }, panels: { "pane-0": {} } },
      }),
    );
    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("workbench-chart-workspace").getAttribute("data-pane-count")).toBe(
        "1",
      );
      expect(screen.getByTestId("chart-grid-cell-pane-0")).toBeTruthy();
    });
    expect(document.querySelector(".error-banner")).toBeNull();
  });

  it("opens, activates, closes, reopens, follows focused chart, and persists dockable side panels", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient();

    const firstRender = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("workbench-chart-workspace")).toBeTruthy();
    });

    // Open all 4 side panels via right rail buttons
    fireEvent.click(screen.getByTestId("right-rail-plugins"));
    await waitFor(() => {
      expect(screen.getByTestId("docked-side-panel-plugins")).toBeTruthy();
      expect(screen.getByTestId("side-tab-plugins")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("right-rail-overlays"));
    await waitFor(() => {
      expect(screen.getByTestId("docked-side-panel-overlays")).toBeTruthy();
      expect(screen.getByTestId("side-tab-overlays")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("right-rail-drafts"));
    await waitFor(() => {
      expect(screen.getByTestId("docked-side-panel-drafts")).toBeTruthy();
      expect(screen.getByTestId("side-tab-drafts")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("right-rail-orderbook"));
    await waitFor(() => {
      expect(screen.getByTestId("docked-side-panel-orderbook")).toBeTruthy();
      expect(screen.getByTestId("side-tab-orderbook")).toBeTruthy();
    });

    // Clicking an inactive side panel's rail button activates it again
    fireEvent.click(screen.getByTestId("right-rail-overlays"));
    await waitFor(() => {
      expect(screen.getByTestId("side-tab-overlays").classList.contains("is-active")).toBe(true);
      expect(screen.getByTestId("right-rail-overlays").classList.contains("is-active")).toBe(true);
    });

    // Open a second chart for SOL/USDT -> docked side panels follow focused chart
    fireEvent.click(screen.getByTestId("add-chart-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-BINANCE:SOL-USDT-PERP"));

    // Click orderbook rail button to make orderbook active, then verify it follows focused chart
    fireEvent.click(screen.getByTestId("right-rail-orderbook"));
    await waitFor(() => {
      expect(screen.getByTestId("chart-grid-cell-pane-1").getAttribute("data-pane-focused")).toBe(
        "true",
      );
      expect(screen.getByTestId("docked-side-panel-orderbook").textContent).toContain(
        "BINANCE:SOL-USDT-PERP",
      );
    });

    // Focus back to pane-0 (BTC) -> docked orderbook panel updates to BTC
    fireEvent.mouseDown(screen.getByTestId("chart-grid-cell-pane-0"));
    await waitFor(() => {
      expect(screen.getByTestId("docked-side-panel-orderbook").textContent).toContain(
        "BINANCE:BTC-USDT-PERP",
      );
    });

    // Close drafts via tab close button and reopen via right rail
    fireEvent.click(screen.getByTestId("side-close-btn-drafts"));
    await waitFor(() => {
      expect(screen.queryByTestId("side-tab-drafts")).toBeNull();
    });
    fireEvent.click(screen.getByTestId("right-rail-drafts"));
    await waitFor(() => {
      expect(screen.getByTestId("docked-side-panel-drafts")).toBeTruthy();
      expect(screen.getByTestId("side-tab-drafts")).toBeTruthy();
    });

    // Remount restores docked side panels alongside charts
    firstRender.unmount();
    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("side-tab-plugins")).toBeTruthy();
      expect(screen.getByTestId("side-tab-overlays")).toBeTruthy();
      expect(screen.getByTestId("side-tab-drafts")).toBeTruthy();
      expect(screen.getByTestId("side-tab-orderbook")).toBeTruthy();
      expect(screen.getByTestId("docked-side-panel-drafts")).toBeTruthy();
      expect(screen.getByTestId("workbench-chart-workspace").getAttribute("data-pane-count")).toBe(
        "2",
      );
    });

    // Reset Layout restores default single chart without docked side panels
    fireEvent.click(screen.getByTestId("reset-layout-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("workbench-chart-workspace").getAttribute("data-pane-count")).toBe(
        "1",
      );
      expect(screen.queryByTestId("side-tab-plugins")).toBeNull();
      expect(screen.queryByTestId("side-tab-overlays")).toBeNull();
      expect(screen.queryByTestId("side-tab-drafts")).toBeNull();
      expect(screen.queryByTestId("side-tab-orderbook")).toBeNull();
    });
  });

  it("ignores stale historical plugin.evaluated events without overwriting newer live pane state", async () => {
    const { client, emitEvent } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("chart-grid-cell-pane-0")).toBeTruthy();
      expect(screen.getByTestId("chart-price-svg")).toBeTruthy();
    });

    const baseTs = 1_700_000_000_000;
    const liveCutoffTs = baseTs + 5 * 60_000;
    const staleCutoffTs = baseTs + 2 * 60_000;

    const liveOverlay: ChartOverlay = {
      overlayId: "det-live-ov",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      kind: "key_level",
      source: "DETERMINISTIC",
      pluginId: "structure.swing-key-level",
      title: "Live Level",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50100"),
        startTs: baseTs,
      },
      lineage: [],
      createdTs: liveCutoffTs,
      updatedTs: liveCutoffTs,
      active: true,
    };

    const staleOverlay: ChartOverlay = {
      ...liveOverlay,
      overlayId: "det-stale-ov",
      title: "Stale Historical Level",
      createdTs: staleCutoffTs,
      updatedTs: staleCutoffTs,
    };

    // Emit live evaluation (>= latest bar tsAvailable) -> accepted
    act(() => {
      emitEvent({
        type: "plugin.evaluated",
        tsUtc: liveCutoffTs,
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        pluginId: "structure.swing-key-level",
        cutoffTs: liveCutoffTs,
        overlays: [liveOverlay],
        series: [{ tsEvent: baseTs + 4 * 60_000, values: { level: assertDecimalStr("50100") } }],
      });
    });

    await waitFor(() => {
      expect(
        screen.getByTestId("chart-price-svg").querySelector('[data-overlay-id="det-live-ov"]'),
      ).not.toBeNull();
    });

    // Emit stale historical evaluation (< latest bar / live cutoffTs) -> ignored
    act(() => {
      emitEvent({
        type: "plugin.evaluated",
        tsUtc: liveCutoffTs + 1_000,
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        pluginId: "structure.swing-key-level",
        cutoffTs: staleCutoffTs,
        overlays: [staleOverlay],
        series: [{ tsEvent: baseTs + 60_000, values: { level: assertDecimalStr("49000") } }],
      });
    });

    await waitFor(() => {
      const svg = screen.getByTestId("chart-price-svg");
      expect(svg.querySelector('[data-overlay-id="det-live-ov"]')).not.toBeNull();
      expect(svg.querySelector('[data-overlay-id="det-stale-ov"]')).toBeNull();
    });
  });

  it("renders Spot live orderbook depth in strip, coverage popover, and depth inspector, and displays live taker B/S flow on market.tick", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, emitEvent } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("derivatives-strip")).toBeTruthy();
    });

    // Live market.tick with takerBuyVolume updates live-taker-flow readout
    const tickTs = 1_700_000_000_000 + 5 * 3_600_000;
    act(() => {
      emitEvent({
        type: "market.tick",
        tsUtc: tickTs + 1_000,
        tick: {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          tsEvent: tickTs,
          tsAvailable: tickTs + 1_000,
          isBarClosed: false,
          bar: {
            instrumentId: "BINANCE:BTC-USDT-PERP",
            timeframe: "1h",
            tsEvent: tickTs,
            tsAvailable: tickTs + 1_000,
            open: assertDecimalStr("50000.0"),
            high: assertDecimalStr("50080.0"),
            low: assertDecimalStr("49980.0"),
            close: assertDecimalStr("50050.0"),
            volume: assertDecimalStr("1000"),
            takerBuyVolume: assertDecimalStr("620"),
            isClosed: false,
          },
        },
      });
    });

    await waitFor(() => {
      const takerFlow = screen.getByTestId("live-taker-flow");
      expect(takerFlow.textContent).toContain("Taker B/S");
      expect(takerFlow.textContent).toContain("620.00 / 380.00");
    });

    act(() => {
      emitEvent({
        type: "market.tick",
        tsUtc: tickTs + 2_000,
        tick: {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          tsEvent: tickTs,
          tsAvailable: tickTs + 2_000,
          isBarClosed: false,
          bar: {
            instrumentId: "BINANCE:BTC-USDT-PERP",
            timeframe: "1h",
            tsEvent: tickTs,
            tsAvailable: tickTs + 2_000,
            open: assertDecimalStr("50000.0"),
            high: assertDecimalStr("50080.0"),
            low: assertDecimalStr("49980.0"),
            close: assertDecimalStr("50010.0"),
            volume: assertDecimalStr("1200"),
            takerBuyVolume: assertDecimalStr("450"),
            isClosed: false,
          },
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("live-taker-flow").textContent).toContain("450.00 / 750.00");
    });

    // Switch to OKX:SOL-USDT-SPOT -> spot-orderbook-strip replaces derivatives-strip
    fireEvent.click(screen.getByTestId("instrument-picker-trigger"));
    await waitFor(() => {
      expect(screen.getByTestId("venue-option-okx")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("venue-option-okx"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-OKX:SOL-USDT-SPOT"));

    await waitFor(() => {
      expect(screen.queryByTestId("derivatives-strip")).toBeNull();
      expect(screen.getByTestId("spot-orderbook-strip")).toBeTruthy();
      expect(screen.getByTestId("spot-coverage-badge")).toBeTruthy();
    });

    // Emit live Spot market.orderbook_summary
    act(() => {
      emitEvent({
        type: "market.orderbook_summary",
        tsUtc: tickTs + 3_000,
        record: {
          instrumentId: "OKX:SOL-USDT-SPOT",
          tsEvent: tickTs + 3_000,
          tsAvailable: tickTs + 3_050,
          bestBid: assertDecimalStr("142.35"),
          bestAsk: assertDecimalStr("142.37"),
          spreadBps: assertDecimalStr("1.40"),
          bidDepth05Pct: assertDecimalStr("220000"),
          askDepth05Pct: assertDecimalStr("180000"),
          obi05Pct: assertDecimalStr("0.1000"),
          bidDepth20Pct: assertDecimalStr("640000"),
          askDepth20Pct: assertDecimalStr("520000"),
          obi20Pct: assertDecimalStr("0.1034"),
          wallBandPct: assertDecimalStr("0.05"),
          bidWallPrice: assertDecimalStr("141.50"),
          bidWallNotional: assertDecimalStr("120000"),
          askWallPrice: assertDecimalStr("143.80"),
          askWallNotional: assertDecimalStr("95000"),
        },
      });
    });

    await waitFor(() => {
      const spotStrip = screen.getByTestId("spot-orderbook-strip");
      expect(spotStrip.textContent).toContain("142.35 / 142.37");
      expect(spotStrip.textContent).toContain("1.40 bps");
      expect(spotStrip.textContent).toContain("141.50");
      expect(spotStrip.textContent).toContain("143.80");
    });

    // Coverage popover on Spot shows orderbook microstructure note without derivatives range
    fireEvent.click(screen.getByTestId("spot-coverage-badge"));
    await waitFor(() => {
      expect(screen.queryByTestId("coverage-derivatives-range")).toBeNull();
      const spotMicroSection = screen.getByTestId("coverage-spot-micro-section");
      expect(spotMicroSection.textContent).toContain("OKX L2 books depth summary");
      expect(spotMicroSection.textContent).not.toContain("liquidation-orders");
    });

    // Right-rail Depth inspector renders Spot orderbook without perp-only Funding/OI or Liquidations
    fireEvent.click(screen.getByTestId("right-rail-orderbook"));
    await waitFor(() => {
      const panel = screen.getByTestId("panel-orderbook-inspector");
      expect(panel.textContent).toContain("142.35 / 142.37");
      expect(panel.textContent).toContain("141.50");
      expect(panel.textContent).toContain("143.80");
      expect(panel.textContent).toContain("OKX L2 books depth summary");
      expect(panel.textContent).not.toContain("Funding");
      expect(panel.textContent).not.toContain("Recent Liq");
      expect(panel.textContent).not.toContain("liquidation-orders");
    });
  });

  it("supports collapsible archived dataset cards, inner bars/deriv tabs, and compact >9 granularity summary in DataDownloadsModal", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const manyGrans = [
      "1m",
      "3m",
      "5m",
      "15m",
      "30m",
      "1h",
      "2h",
      "4h",
      "6h",
      "8h",
      "12h",
      "1d",
      "3d",
      "1w",
      "1M",
    ];
    const datasets: LocalDatasetSummary[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        venue: "binance",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1m",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_086_400_000,
            barCount: 1440,
            gapWindows: [],
          },
          {
            timeframe: "1h",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_086_400_000,
            barCount: 24,
            gapWindows: [],
          },
        ],
        hasDerivatives: true,
        derivativeCoverages: [
          {
            kind: "mark_price",
            earliestTs: 1_700_000_000_000,
            latestTs: 1_700_086_400_000,
            recordCount: 12000,
            availability: "AVAILABLE",
            venueTier: "FULL_HISTORY",
            granularities: manyGrans,
          },
          {
            kind: "funding_rate",
            earliestTs: 1_700_000_000_000,
            latestTs: 1_700_086_400_000,
            recordCount: 3,
            availability: "AVAILABLE",
            venueTier: "FULL_HISTORY",
            granularities: ["settlement"],
          },
        ],
        bytesOnDisk: 4_194_304,
        hasGaps: false,
      },
      {
        instrumentId: "OKX:ETH-USDT-PERP",
        venue: "okx",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1m",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_003_600_000,
            barCount: 60,
            gapWindows: [],
          },
        ],
        hasDerivatives: false,
        bytesOnDisk: 1_048_576,
        hasGaps: false,
      },
    ];
    const { client } = makeFakeGatewayClient({ localDatasets: datasets });

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      expect(screen.getByTestId("open-downloads-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("open-downloads-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("data-downloads-dialog")).toBeTruthy();
    });

    const btcCard = screen.getByTestId("local-dataset-BINANCE:BTC-USDT-PERP");
    const ethCard = screen.getByTestId("local-dataset-OKX:ETH-USDT-PERP");

    // All archived datasets are collapsed by default
    expect(within(btcCard).queryByTestId("dataset-tf-BINANCE:BTC-USDT-PERP-1m")).toBeNull();
    expect(within(btcCard).queryByTestId("dataset-deriv-BINANCE:BTC-USDT-PERP-mark_price")).toBeNull();
    expect(within(ethCard).queryByTestId("dataset-tf-OKX:ETH-USDT-PERP-1m")).toBeNull();

    // Expand first dataset to inspect K-line grid and derivative coverage
    fireEvent.click(within(btcCard).getByTestId("toggle-dataset-BINANCE:BTC-USDT-PERP"));
    expect(within(btcCard).getByTestId("dataset-tf-BINANCE:BTC-USDT-PERP-1m")).toBeTruthy();
    expect(within(btcCard).getByTestId("dataset-deriv-BINANCE:BTC-USDT-PERP-mark_price")).toBeTruthy();

    // >9 granularities collapses into a single summary pill instead of 15 separate chips
    const markGranWrap = within(btcCard).getByTestId("dataset-deriv-gran-BINANCE:BTC-USDT-PERP-mark_price");
    expect(markGranWrap.textContent).toBe("全周期 1m–1M (15 项)");
    expect(markGranWrap.querySelectorAll(".dataset-deriv-gran-chip").length).toBe(1);

    // Toggle second dataset open and closed
    fireEvent.click(within(ethCard).getByTestId("toggle-dataset-OKX:ETH-USDT-PERP"));
    expect(within(ethCard).getByTestId("dataset-tf-OKX:ETH-USDT-PERP-1m")).toBeTruthy();
    fireEvent.click(within(ethCard).getByTestId("toggle-dataset-OKX:ETH-USDT-PERP"));
    expect(within(ethCard).queryByTestId("dataset-tf-OKX:ETH-USDT-PERP-1m")).toBeNull();

    // Inner detail tabs filter K-lines vs Derivatives
    fireEvent.click(within(btcCard).getByTestId("dataset-tab-BINANCE:BTC-USDT-PERP-bars"));
    expect(within(btcCard).getByTestId("dataset-tf-BINANCE:BTC-USDT-PERP-1m")).toBeTruthy();
    expect(within(btcCard).queryByTestId("dataset-deriv-BINANCE:BTC-USDT-PERP-mark_price")).toBeNull();

    fireEvent.click(within(btcCard).getByTestId("dataset-tab-BINANCE:BTC-USDT-PERP-deriv"));
    expect(within(btcCard).queryByTestId("dataset-tf-BINANCE:BTC-USDT-PERP-1m")).toBeNull();
    expect(within(btcCard).getByTestId("dataset-deriv-BINANCE:BTC-USDT-PERP-mark_price")).toBeTruthy();

    fireEvent.click(within(btcCard).getByTestId("dataset-tab-BINANCE:BTC-USDT-PERP-all"));
    expect(within(btcCard).getByTestId("dataset-tf-BINANCE:BTC-USDT-PERP-1m")).toBeTruthy();
    expect(within(btcCard).getByTestId("dataset-deriv-BINANCE:BTC-USDT-PERP-mark_price")).toBeTruthy();
  });

  it("hides ChartPane bar-continuity-badge when archived dataset timeframe has empty gapWindows even if rendered bars contain an exchange outage", async () => {
    const baseTs = 1_700_000_000_000;
    const outageBars: BarRecord[] = [0, 1, 5, 6].map((i) => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: baseTs + i * 3_600_000,
      tsAvailable: baseTs + (i + 1) * 3_600_000,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50010"),
      low: assertDecimalStr("49990"),
      close: assertDecimalStr("50005"),
      volume: assertDecimalStr("10.0"),
      isClosed: true,
    }));

    const verifiedArchivedDataset: LocalDatasetSummary[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        venue: "binance",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1h",
            earliestBarTs: baseTs,
            latestBarTs: baseTs + 6 * 3_600_000,
            barCount: 4,
            gapWindows: [],
          },
        ],
        hasDerivatives: true,
        bytesOnDisk: 524_288,
        hasGaps: false,
      },
    ];
    const { client } = makeFakeGatewayClient({ localDatasets: verifiedArchivedDataset });
    const instruments = await client.listInstruments();
    const defaultInst = instruments[0]!;
    client.queryBars = vi.fn(async (_instId, tf, cutoffTs) => ({
      instrument: defaultInst,
      timeframe: tf,
      cutoffTs,
      bars: outageBars,
      derivatives: [],
    }));

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      expect(screen.getByTestId("open-downloads-btn")).toBeTruthy();
      expect(client.queryBars).toHaveBeenCalled();
    });
    expect(screen.queryByTestId("bar-continuity-badge")).toBeNull();
  });

  it("supports creating plugin_signal alerts from signalsSchema plugins, warns on disabled plugins, and renders plugin trigger metadata with snapshot inspection", async () => {
    const signalPlugins: PluginDescriptor[] = [
      {
        manifest: {
          id: "indicator.orderflow-cvd",
          version: "0.1.0",
          kind: "indicator",
          displayName: "Orderflow Delta & CVD",
          paramsSchema: {},
        },
        config: {
          pluginId: "indicator.orderflow-cvd",
          enabled: true,
          params: {},
          updatedTs: 1_700_000_000_000,
        },
      },
      {
        manifest: {
          id: "signal.structure-touch",
          version: "0.1.0",
          kind: "signal",
          displayName: "Structure Touch & Break",
          paramsSchema: {},
          signalsSchema: {
            structure_break_up: {
              label: "Structure Break Up",
              direction: "bullish",
              description: "Breaks above confirmed swing high.",
            },
            structure_touch_support: {
              label: "Structure Touch Support",
              direction: "bullish",
            },
          },
        },
        config: {
          pluginId: "signal.structure-touch",
          enabled: true,
          params: {},
          updatedTs: 1_700_000_000_000,
        },
      },
      {
        manifest: {
          id: "signal.bos-pullback",
          version: "0.1.0",
          kind: "signal",
          displayName: "BOS Pullback",
          paramsSchema: {},
          signalsSchema: {
            bos_pullback_bullish: {
              label: "Bullish BOS Pullback",
              direction: "bullish",
            },
          },
        },
        config: {
          pluginId: "signal.bos-pullback",
          enabled: false,
          params: {},
          updatedTs: 1_700_000_000_000,
        },
      },
    ];

    const { client, calls } = makeFakeGatewayClient({
      plugins: signalPlugins,
      alerts: [
        {
          alertId: "alert-disabled-plugin",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          name: "Disabled BOS Pullback Rule",
          condition: {
            kind: "plugin_signal",
            pluginId: "signal.bos-pullback",
            signalName: "bos_pullback_bullish",
          },
          enabled: true,
          cooldownMs: 60_000,
          createdTs: 1_700_000_000_000,
          updatedTs: 1_700_000_000_000,
        },
      ],
      triggers: [
        {
          triggerId: "trig-sig-1",
          alertId: "alert-sig-existing",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          snapshotId: "snap-1234",
          triggerPrice: assertDecimalStr("50340.0"),
          tsTriggered: 1_700_000_240_000,
          message: "Plugin signal.structure-touch emitted structure_break_up (bullish)",
          pluginId: "signal.structure-touch",
        },
      ],
    });

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      expect(screen.getByTestId("bottom-tab-alerts")).toBeTruthy();
    });

    // Open alerts drawer
    fireEvent.click(screen.getByTestId("bottom-tab-alerts"));
    const panel = await screen.findByTestId("panel-alerts-audit");

    // Existing active rule referencing disabled plugin shows disabled badge + plugin & signal info
    expect(within(panel).getByText("Disabled BOS Pullback Rule")).toBeTruthy();
    expect(within(panel).getByTestId("alert-plugin-disabled-alert-disabled-plugin")).toBeTruthy();
    expect(within(panel).getByText(/signal\.bos-pullback/)).toBeTruthy();
    expect(within(panel).getByText(/bos_pullback_bullish/)).toBeTruthy();

    // Switch condition kind to plugin_signal
    const kindSelect = within(panel).getByLabelText("预警触发条件") as HTMLSelectElement;
    fireEvent.change(kindSelect, { target: { value: "plugin_signal" } });

    const pluginSelect = within(panel).getByTestId("alert-plugin-select") as HTMLSelectElement;
    const pluginOptionValues = Array.from(pluginSelect.options).map((o) => o.value);
    expect(pluginOptionValues).toEqual(["signal.structure-touch", "signal.bos-pullback"]);
    expect(pluginOptionValues).not.toContain("indicator.orderflow-cvd");

    // Signal select contains "*" plus declared signals of selected plugin
    const signalSelect = within(panel).getByTestId("alert-signal-select") as HTMLSelectElement;
    const signalOptionValues = Array.from(signalSelect.options).map((o) => o.value);
    expect(signalOptionValues).toEqual(["*", "structure_break_up", "structure_touch_support"]);
    expect(within(panel).queryByTestId("alert-form-disabled-plugin-warning")).toBeNull();

    // Selecting disabled plugin shows explicit warning in the form
    fireEvent.change(pluginSelect, { target: { value: "signal.bos-pullback" } });
    expect(within(panel).getByTestId("alert-form-disabled-plugin-warning")).toBeTruthy();
    expect(
      Array.from((within(panel).getByTestId("alert-signal-select") as HTMLSelectElement).options).map(
        (o) => o.value,
      ),
    ).toEqual(["*", "bos_pullback_bullish"]);

    // Switch back to enabled plugin, pick structure_break_up, and submit
    fireEvent.change(pluginSelect, { target: { value: "signal.structure-touch" } });
    expect(within(panel).queryByTestId("alert-form-disabled-plugin-warning")).toBeNull();
    fireEvent.change(within(panel).getByTestId("alert-signal-select"), {
      target: { value: "structure_break_up" },
    });
    fireEvent.change(within(panel).getByLabelText("预警名称"), {
      target: { value: "结构突破多头预警" },
    });
    fireEvent.submit(within(panel).getByLabelText("预警名称").closest("form")!);

    await waitFor(() => {
      expect(calls.upsertAlertRule).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "结构突破多头预警",
          condition: {
            kind: "plugin_signal",
            pluginId: "signal.structure-touch",
            signalName: "structure_break_up",
          },
        }),
      );
    });
    expect(await within(panel).findByText("结构突破多头预警")).toBeTruthy();

    // Switch to triggers tab and verify plugin metadata & snapshotId click
    fireEvent.click(screen.getByTestId("bottom-tab-triggers"));
    const trigMeta = await within(panel).findByTestId("trigger-plugin-meta-trig-sig-1");
    expect(trigMeta.textContent).toContain("Structure Break Up");
    expect(trigMeta.textContent).toContain("structure_break_up");
    const snapBtn = within(panel).getByRole("button", { name: "snap-1234" });
    fireEvent.click(snapBtn);
    expect(await screen.findByTestId("snapshot-inspector")).toBeTruthy();
  });

  it("shows empty states in AlertsAuditPanel when no signal plugins, no alerts, and no triggers exist", async () => {
    const { client } = makeFakeGatewayClient({
      alerts: [],
      triggers: [],
    });

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("bottom-tab-alerts")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("bottom-tab-alerts"));
    const panel = await screen.findByTestId("panel-alerts-audit");
    expect(within(panel).getByTestId("empty-alerts")).toBeTruthy();

    // Default plugins have no signalsSchema -> empty signal plugin state
    const kindSelect = within(panel).getByLabelText("Alert condition kind");
    fireEvent.change(kindSelect, { target: { value: "plugin_signal" } });
    expect(within(panel).getByTestId("empty-signal-plugins")).toBeTruthy();

    fireEvent.click(screen.getByTestId("bottom-tab-triggers"));
    expect(await within(panel).findByTestId("empty-triggers")).toBeTruthy();
  });

  // Provenance: Ticket 07 (Part 3), spec.md §5 D3 | Scale: medium | Kind: spec
  it("enters read-only snapshot chart replay from trigger/draft snapshotId, disables drawing/switching, highlights trigger bar, and restores live mode on Exit Replay", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, calls } = makeFakeGatewayClient();
    const replayBars = makeSampleBars("OKX:ETH-USDT-PERP").map((b, i) => ({
      ...b,
      timeframe: "5m" as const,
      tsEvent: 1_699_990_000_000 + i * 300_000,
      tsAvailable: 1_699_990_300_000 + i * 300_000,
      close: assertDecimalStr(String(3000 + i * 15)),
    }));
    const triggerBar = replayBars[3]!;
    const replayOverlay: ChartOverlay = {
      overlayId: "structure.swing-key-level:OKX:ETH-USDT-PERP:5m:zone-1",
      instrumentId: "OKX:ETH-USDT-PERP",
      timeframe: "5m",
      kind: "key_level",
      source: "DETERMINISTIC",
      title: "Replay Key Level 3030",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("3030"),
        startTs: replayBars[0]!.tsEvent,
      },
      lineage: [],
      pluginId: "structure.swing-key-level",
      createdTs: triggerBar.tsAvailable,
      updatedTs: triggerBar.tsAvailable,
      active: true,
    };

    client.replaySnapshot = async (snapshotId: string): Promise<SnapshotReplayPayload> => {
      calls.replaySnapshot(snapshotId);
      return {
        snapshot: {
          snapshotId,
          instrumentId: "OKX:ETH-USDT-PERP",
          timeframe: "5m",
          cutoffTs: triggerBar.tsAvailable,
          reason: "ALERT_TRIGGER",
          sha256: "b".repeat(64),
          createdTs: triggerBar.tsAvailable,
          barCount: replayBars.length,
          derivativeCount: 0,
          pluginContext: [
            {
              pluginId: "indicator.orderflow-cvd",
              version: "0.1.0",
              enabled: true,
              params: { resetWindowBars: 0 },
            },
          ],
        },
        parameterSource: "SNAPSHOT_CONTEXT",
        bars: replayBars,
        derivatives: [],
        liquidations: [],
        orderBookSummaries: [],
        seriesByPlugin: {
          "indicator.orderflow-cvd": replayBars.map((b) => ({
            tsEvent: b.tsEvent,
            values: { cvd: b.close },
          })),
        },
        seriesMetaByPlugin: {
          "indicator.orderflow-cvd": { cvd: { label: "CVD", pane: "subpane", style: "line" } },
        },
        overlays: [replayOverlay],
        signals: [],
      };
    };

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("panel-chart")).toBeTruthy();
    });

    // Click snapshotId in bottom Triggers tab
    fireEvent.click(screen.getByTestId("bottom-tab-triggers"));
    const snapBtn = await screen.findByRole("button", { name: "snap-1234" });
    fireEvent.click(snapBtn);

    const banner = await screen.findByTestId("snapshot-replay-banner");
    expect(within(banner).getByTestId("snapshot-replay-id").textContent).toBe("snap-1234");
    expect(within(banner).getByTestId("snapshot-replay-param-source").textContent).toMatch(
      /Snapshot Params/i,
    );
    expect(banner.textContent).toContain(new Date(triggerBar.tsAvailable).toISOString());
    expect(screen.getByTestId("snapshot-inspector")).toBeTruthy();

    // Controls & drawing toolbar disabled during replay
    expect((screen.getByTestId("instrument-picker-trigger") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("load-more-history-btn") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("drawing-toolbar").getAttribute("data-disabled")).toBe("true");
    expect((screen.getByTestId("drawing-tool-select") as HTMLButtonElement).disabled).toBe(true);
    const tfButtons = within(screen.getByTestId("chart-timeframe-bar")).getAllByRole("button");
    expect(tfButtons.every((b) => (b as HTMLButtonElement).disabled)).toBe(true);

    // ChartSurfaceAdapter rendered replay bars, trigger highlight annotation, and visible range
    const chartPane = screen.getByTestId("panel-chart");
    const triggerAnnotation = chartPane.querySelector('[data-replay-trigger="true"]');
    expect(triggerAnnotation).toBeTruthy();
    expect(triggerAnnotation?.textContent).toContain("Trigger @ 50105.0");

    // Exit replay restores live instrument, timeframe, and interactive controls
    fireEvent.click(screen.getByTestId("snapshot-replay-exit-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("snapshot-replay-banner")).toBeNull();
    });
    expect((screen.getByTestId("instrument-picker-trigger") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId("drawing-toolbar").getAttribute("data-disabled")).toBeNull();
    expect((screen.getByTestId("drawing-tool-select") as HTMLButtonElement).disabled).toBe(false);
  });

  // Provenance: Ticket 07 (Part 3), spec.md §5 D3 | Scale: medium | Kind: spec
  it("labels legacy snapshots without pluginContext as using current parameters in EN and ZH-CN, and rejects integrity failures cleanly", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient();
    const bars = makeSampleBars();

    let failIntegrity = true;
    client.replaySnapshot = async (snapshotId: string): Promise<SnapshotReplayPayload> => {
      if (failIntegrity) {
        throw new GatewayHttpError(
          422,
          "SNAPSHOT_INTEGRITY_ERROR",
          `Snapshot payload SHA-256 mismatch for ${snapshotId}`,
        );
      }
      return {
        snapshot: {
          snapshotId,
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          cutoffTs: bars[bars.length - 1]!.tsAvailable,
          reason: "AGENT_PROPOSAL",
          sha256: "c".repeat(64),
          createdTs: bars[bars.length - 1]!.tsAvailable,
          barCount: bars.length,
          derivativeCount: 0,
        },
        parameterSource: "CURRENT_CONFIG_FALLBACK",
        bars,
        derivatives: [],
        liquidations: [],
        orderBookSummaries: [],
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [],
        signals: [],
      };
    };

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);
    await waitFor(() => {
      expect(screen.getByTestId("right-rail-drafts")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("right-rail-drafts"));
    const draftSnapBtn = await screen.findByRole("button", { name: /Snapshot: snap-1234/i });

    // 1. Integrity failure -> shows error banner, does NOT enter replay
    fireEvent.click(draftSnapBtn);
    await waitFor(() => {
      expect(screen.getByText(/Snapshot payload SHA-256 mismatch for snap-1234/i)).toBeTruthy();
    });
    expect(screen.queryByTestId("snapshot-replay-banner")).toBeNull();
    expect((screen.getByTestId("instrument-picker-trigger") as HTMLButtonElement).disabled).toBe(false);

    // 2. Legacy fallback -> shows "Using current parameters" in EN and ZH-CN
    failIntegrity = false;
    fireEvent.click(draftSnapBtn);
    const banner = await screen.findByTestId("snapshot-replay-banner");
    expect(within(banner).getByTestId("snapshot-replay-param-source").textContent).toContain(
      "Using current parameters",
    );

    fireEvent.click(screen.getByTestId("locale-toggle"));
    await waitFor(() => {
      expect(
        within(screen.getByTestId("snapshot-replay-banner")).getByTestId(
          "snapshot-replay-param-source",
        ).textContent,
      ).toContain("使用当前参数");
    });
  });

  // Provenance: Ticket 07 (Part 3), spec.md §5 | Scale: medium | Kind: spec
  it("isolates snapshot chart replay to the focused pane when multi-pane linkage is enabled and blocks live ticks on the replaying pane", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });

    const { client, emitEvent } = makeFakeGatewayClient();
    const replayBars = makeSampleBars("BINANCE:BTC-USDT-PERP").slice(0, 3);
    client.replaySnapshot = async (snapshotId: string): Promise<SnapshotReplayPayload> => ({
      snapshot: {
        snapshotId,
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: replayBars[2]!.tsAvailable,
        reason: "ALERT_TRIGGER",
        sha256: "d".repeat(64),
        createdTs: replayBars[2]!.tsAvailable,
        barCount: replayBars.length,
        derivativeCount: 0,
        pluginContext: [],
      },
      parameterSource: "SNAPSHOT_CONTEXT",
      bars: replayBars,
      derivatives: [],
      liquidations: [],
      orderBookSummaries: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
    });

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("add-chart-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("add-chart-btn"));
    fireEvent.click(await screen.findByTestId("market-row-BINANCE:SOL-USDT-PERP"));

    const pane0 = await screen.findByTestId("panel-chart-pane-0");
    const pane1 = await screen.findByTestId("panel-chart-pane-1");

    // Enable multi-chart linkage & focus pane-0
    fireEvent.click(screen.getByTestId("chart-link-menu-btn"));
    fireEvent.click(screen.getByTestId("link-toggle-timeframe"));
    fireEvent.click(screen.getByTestId("link-toggle-viewport"));
    fireEvent.click(screen.getByTestId("link-toggle-crosshair"));
    fireEvent.click(screen.getByTestId("link-toggle-drawings"));
    fireEvent.mouseDown(screen.getByTestId("chart-grid-cell-pane-0"));

    await waitFor(() => {
      expect(screen.getByTestId("chart-grid-cell-pane-0").getAttribute("data-pane-focused")).toBe(
        "true",
      );
    });

    fireEvent.click(screen.getByTestId("bottom-tab-triggers"));
    fireEvent.click(await screen.findByRole("button", { name: "snap-1234" }));

    await waitFor(() => {
      expect(within(pane0).getByTestId("snapshot-replay-banner")).toBeTruthy();
    });
    expect(within(pane1).queryByTestId("snapshot-replay-banner")).toBeNull();
    expect(within(pane1).getByTestId("feed-status-badge-pane-1").textContent).toBe("LIVE");
    expect(within(pane0).getByTestId("feed-status-badge-pane-0").textContent).toBe("READ-ONLY REPLAY");

    // Emit live ticks for both panes: pane-0 must ignore it, pane-1 must ingest it
    const liveTs = 1_700_000_300_000;
    emitEvent({
      type: "market.tick",
      tsUtc: liveTs,
      tick: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        tsEvent: liveTs,
        tsAvailable: liveTs + 3_600_000,
        isBarClosed: true,
        bar: {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          tsEvent: liveTs,
          tsAvailable: liveTs + 3_600_000,
          open: assertDecimalStr("51000"),
          high: assertDecimalStr("51100"),
          low: assertDecimalStr("50900"),
          close: assertDecimalStr("51050"),
          volume: assertDecimalStr("10"),
          isClosed: true,
        },
      },
    });
    emitEvent({
      type: "market.tick",
      tsUtc: liveTs,
      tick: {
        instrumentId: "BINANCE:SOL-USDT-PERP",
        timeframe: "1h",
        tsEvent: liveTs,
        tsAvailable: liveTs + 3_600_000,
        isBarClosed: true,
        bar: {
          instrumentId: "BINANCE:SOL-USDT-PERP",
          timeframe: "1h",
          tsEvent: liveTs,
          tsAvailable: liveTs + 3_600_000,
          open: assertDecimalStr("150"),
          high: assertDecimalStr("155"),
          low: assertDecimalStr("148"),
          close: assertDecimalStr("154.25"),
          volume: assertDecimalStr("200"),
          isClosed: true,
        },
      },
    });

    await waitFor(() => {
      expect(pane1.textContent).toContain("154.25");
    });
    expect(pane0.textContent).not.toContain("51,050");
  });

  it("does not let a LIVE derivatives stream mask a STALE bars stream in ChartPane", async () => {
    const { client } = makeFakeGatewayClient();
    client.getFeedStatuses = async () => [
      {
        streamKey: "deriv:BINANCE:BTC-USDT-PERP",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "derivatives",
        mode: "LIVE",
        reconnectAttempt: 0,
        gapCount: 0,
        updatedTs: Date.now(),
      },
      {
        streamKey: "bars:BINANCE:BTC-USDT-PERP:1h",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "bars",
        mode: "STALE",
        reconnectAttempt: 0,
        gapCount: 0,
        message: "No live kline ticks received",
        updatedTs: Date.now(),
      },
    ];

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      const badge = screen.getByTestId("feed-status-badge");
      expect(badge.textContent).toBe("无推送");
      expect(badge.className).toContain("feed-stale");
    });
  });

  it("shows clickable bar-stale-badge when latest bar lags behind current time and clears after refresh", async () => {
    const hourMs = 3_600_000;
    const currentHourStart = Math.floor((Date.now() - 15_000) / hourMs) * hourMs;
    const staleBars: BarRecord[] = [-4, -3].map((offset) => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: currentHourStart + offset * hourMs,
      tsAvailable: currentHourStart + (offset + 1) * hourMs,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50010"),
      low: assertDecimalStr("49990"),
      close: assertDecimalStr("50005"),
      volume: assertDecimalStr("10.0"),
      isClosed: true,
    }));
    const freshBars: BarRecord[] = [
      ...staleBars,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        tsEvent: currentHourStart - hourMs,
        tsAvailable: currentHourStart,
        open: assertDecimalStr("50005"),
        high: assertDecimalStr("50020"),
        low: assertDecimalStr("49995"),
        close: assertDecimalStr("50015"),
        volume: assertDecimalStr("12.0"),
        isClosed: true,
      },
    ];

    const { client } = makeFakeGatewayClient();
    const instruments = await client.listInstruments();
    const defaultInst = instruments[0]!;
    let returnFresh = false;
    const queryBarsSpy = vi.fn(async (_instId: string, tf: "1h", cutoffTs: number) => ({
      instrument: defaultInst,
      timeframe: tf,
      cutoffTs,
      bars: returnFresh ? freshBars : staleBars,
      derivatives: [],
    }));
    client.queryBars = queryBarsSpy as unknown as TalariaGatewayClient["queryBars"];

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      expect(screen.getByTestId("bar-stale-badge").textContent).toBe("落后 2 根 · 刷新");
    });

    const callsBeforeClick = queryBarsSpy.mock.calls.length;
    returnFresh = true;
    fireEvent.click(screen.getByTestId("bar-stale-badge"));

    await waitFor(() => {
      expect(queryBarsSpy.mock.calls.length).toBeGreaterThan(callsBeforeClick);
      expect(screen.queryByTestId("bar-stale-badge")).toBeNull();
    });
  });

  it("hides bar-stale-badge in DEMO mode even for historical fixture timestamps", async () => {
    const { client } = makeFakeGatewayClient();
    client.getFeedStatuses = async () => [
      {
        streamKey: "bars:BINANCE:BTC-USDT-PERP:1h",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "bars",
        mode: "DEMO",
        reconnectAttempt: 0,
        gapCount: 0,
        updatedTs: Date.now(),
      },
    ];

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      expect(screen.getByTestId("feed-status-badge").textContent).toBe("演示流");
    });
    expect(screen.queryByTestId("bar-stale-badge")).toBeNull();
  });

  it("refreshes visible panes and feed statuses on WS reconnect without duplicating initial fetch or dropping older bars", async () => {
    const hourMs = 3_600_000;
    const currentHourStart = Math.floor((Date.now() - 15_000) / hourMs) * hourMs;
    const olderBar: BarRecord = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: currentHourStart - 3 * hourMs,
      tsAvailable: currentHourStart - 2 * hourMs,
      open: assertDecimalStr("49900"),
      high: assertDecimalStr("49920"),
      low: assertDecimalStr("49880"),
      close: assertDecimalStr("49910"),
      volume: assertDecimalStr("8.0"),
      isClosed: true,
    };
    const midBar: BarRecord = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: currentHourStart - 2 * hourMs,
      tsAvailable: currentHourStart - hourMs,
      open: assertDecimalStr("49910"),
      high: assertDecimalStr("49950"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("49940"),
      volume: assertDecimalStr("9.0"),
      isClosed: true,
    };
    const newerBar: BarRecord = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: currentHourStart - hourMs,
      tsAvailable: currentHourStart,
      open: assertDecimalStr("49940"),
      high: assertDecimalStr("50030"),
      low: assertDecimalStr("49930"),
      close: assertDecimalStr("50025"),
      volume: assertDecimalStr("11.0"),
      isClosed: true,
    };

    const { client } = makeFakeGatewayClient();
    const instruments = await client.listInstruments();
    const defaultInst = instruments[0]!;
    let reconnected = false;
    const queryBarsSpy = vi.fn(async (_instId: string, tf: "1h", cutoffTs: number) => ({
      instrument: defaultInst,
      timeframe: tf,
      cutoffTs,
      // On reconnect, return only the newer tail [midBar, newerBar] to prove olderBar is preserved
      bars: reconnected ? [midBar, newerBar] : [olderBar, midBar],
      derivatives: [],
    }));
    const getFeedStatusesSpy = vi.fn(async () => [
      {
        streamKey: "bars:BINANCE:BTC-USDT-PERP:1h",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h" as const,
        kind: "bars" as const,
        mode: "LIVE" as const,
        reconnectAttempt: 0,
        gapCount: 0,
        updatedTs: Date.now(),
      },
    ]);
    client.queryBars = queryBarsSpy as unknown as TalariaGatewayClient["queryBars"];
    client.getFeedStatuses = getFeedStatusesSpy;

    let statusCb: ((status: "connected" | "connecting" | "disconnected") => void) | undefined;
    const baseSubscribe = client.subscribeEvents.bind(client);
    client.subscribeEvents = (onEvent, onStatus) => {
      statusCb = onStatus;
      return baseSubscribe(onEvent, onStatus);
    };

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(() => {
      expect(screen.getByTestId("bar-stale-badge")).toBeTruthy();
    });

    // Initial "connected" must not trigger an extra background refresh
    expect(queryBarsSpy).toHaveBeenCalledTimes(1);
    expect(getFeedStatusesSpy).toHaveBeenCalledTimes(1);

    reconnected = true;
    act(() => {
      statusCb?.("disconnected");
    });
    act(() => {
      statusCb?.("connected");
    });

    await waitFor(() => {
      expect(queryBarsSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(getFeedStatusesSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(screen.queryByTestId("bar-stale-badge")).toBeNull();
      expect(screen.getByTestId("panel-chart").textContent).toContain("3 根 K 线");
      expect(screen.getByTestId("panel-chart").textContent).toContain("50025");
    });
  });

  it("recomputes plugins using full loaded bar count (> 200) when toggling a plugin after loading history", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client } = makeFakeGatewayClient();
    const instruments = await client.listInstruments();
    const defaultInstrument = instruments[0]!;
    const baseTs = 1_700_000_000_000;
    const makeSampleBar = (idx: number): BarRecord => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: baseTs + idx * 3_600_000,
      tsAvailable: baseTs + (idx + 1) * 3_600_000,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50050"),
      low: assertDecimalStr("49950"),
      close: assertDecimalStr("50020"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    });

    const initialBars = Array.from({ length: 200 }, (_, i) => makeSampleBar(i));
    const olderBars = Array.from({ length: 150 }, (_, i) => makeSampleBar(i - 150));

    vi.spyOn(client, "queryBars").mockImplementation(
      async (_instId, tf, cutoffTs, _limitBars, _includeDerivatives, beforeTs) => ({
        instrument: defaultInstrument,
        timeframe: tf,
        cutoffTs: cutoffTs ?? Date.now(),
        bars: beforeTs !== undefined ? olderBars : initialBars,
        derivatives: [],
      }),
    );
    const computeSpy = vi.spyOn(client, "computeChartState");

    const { container } = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    await waitFor(() => {
      expect(container.querySelector(".talaria-chart-meta")?.textContent).toContain("1h · 200 bars");
    });

    // Load 150 older bars -> total 350 loaded bars
    fireEvent.click(screen.getByTestId("load-more-history-btn"));
    await waitFor(() => {
      expect(container.querySelector(".talaria-chart-meta")?.textContent).toContain("1h · 350 bars");
    });

    computeSpy.mockClear();
    fireEvent.click(screen.getByTestId("right-rail-plugins"));
    await waitFor(() => {
      expect(screen.getByRole("checkbox", { name: /toggle structure\.swing-key-level/i })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("checkbox", { name: /toggle structure\.swing-key-level/i }));
    await waitFor(() => {
      expect(computeSpy).toHaveBeenCalledWith(
        "BINANCE:BTC-USDT-PERP",
        "1h",
        expect.any(Number),
        350,
      );
    });
  });

  it("freezes a manual evidence snapshot from chart toolbar, lists it in Snapshots tab, and replays read-only", async () => {
    const { client, calls } = makeFakeGatewayClient();

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    const freezeBtn = await screen.findByTestId("freeze-snapshot-btn");
    await waitFor(() => {
      expect((freezeBtn as HTMLButtonElement).disabled).toBe(false);
    });

    fireEvent.click(freezeBtn);

    await waitFor(() => {
      expect(calls.freezeSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          includeDerivatives: true,
          includeLiquidations: true,
          includeOrderBookSummaries: true,
          reason: "MANUAL_VIEW",
        }),
      );
    });

    const snapshotsTab = screen.getByTestId("bottom-tab-snapshots");
    expect(snapshotsTab.className).toContain("is-active");
    expect(snapshotsTab.textContent).toContain("1");

    const card = await screen.findByTestId("snapshot-card-snap-manual-1");
    expect(card.textContent).toContain("人工查看固化");
    expect(screen.getByTestId("snapshot-inspector").textContent).toContain("snap-manual-1");

    fireEvent.click(screen.getByTestId("snapshot-replay-trigger-snap-manual-1"));

    await waitFor(() => {
      expect(calls.replaySnapshot).toHaveBeenCalledWith("snap-manual-1");
      expect(screen.getByTestId("snapshot-replay-banner")).toBeTruthy();
    });
    expect((screen.getByTestId("freeze-snapshot-btn") as HTMLButtonElement).disabled).toBe(true);
  });

  it("toggles per-pane linear/log price scale from chart toolbar and persists across remount", async () => {
    const { client } = makeFakeGatewayClient();

    const firstRender = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    const logBtn = await screen.findByTestId("price-scale-mode-btn");
    expect(logBtn.getAttribute("aria-pressed")).toBe("false");
    expect(logBtn.getAttribute("data-scale-mode")).toBe("linear");

    fireEvent.click(logBtn);

    await waitFor(() => {
      expect(logBtn.getAttribute("aria-pressed")).toBe("true");
      expect(logBtn.getAttribute("data-scale-mode")).toBe("log");
      expect(
        screen.getByTestId("chart-price-svg").getAttribute("data-price-scale-mode"),
      ).toBe("log");
      const saved = window.localStorage.getItem(WORKBENCH_LAYOUT_STORAGE_KEY);
      expect(saved).toContain('"priceScaleMode":"log"');
    });

    firstRender.unmount();
    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      const restoredBtn = screen.getByTestId("price-scale-mode-btn");
      expect(restoredBtn.getAttribute("aria-pressed")).toBe("true");
      expect(restoredBtn.getAttribute("data-scale-mode")).toBe("log");
    });

    fireEvent.click(screen.getByTestId("price-scale-mode-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("price-scale-mode-btn").getAttribute("aria-pressed")).toBe(
        "false",
      );
      expect(
        screen.getByTestId("chart-price-svg").getAttribute("data-price-scale-mode"),
      ).toBe("linear");
    });
  });

  it("toggles per-pane bottom volume bars from chart toolbar and persists across remount", async () => {
    const { client } = makeFakeGatewayClient();

    const firstRender = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    const volBtn = await screen.findByTestId("chart-volume-toggle-btn");
    expect(volBtn.getAttribute("aria-pressed")).toBe("true");
    expect(volBtn.getAttribute("data-volume-visible")).toBe("true");
    await waitFor(() => {
      expect(
        screen.getByTestId("chart-price-svg").querySelector('[data-testid="chart-volume-bars"]'),
      ).toBeTruthy();
    });

    fireEvent.click(volBtn);

    await waitFor(() => {
      expect(volBtn.getAttribute("aria-pressed")).toBe("false");
      expect(volBtn.getAttribute("data-volume-visible")).toBe("false");
      expect(
        screen.getByTestId("chart-price-svg").getAttribute("data-show-volume"),
      ).toBe("false");
      expect(
        screen.getByTestId("chart-price-svg").querySelector('[data-testid="chart-volume-bars"]'),
      ).toBeNull();
      const saved = window.localStorage.getItem(WORKBENCH_LAYOUT_STORAGE_KEY);
      expect(saved).toContain('"showVolume":false');
    });

    firstRender.unmount();
    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      const restoredBtn = screen.getByTestId("chart-volume-toggle-btn");
      expect(restoredBtn.getAttribute("aria-pressed")).toBe("false");
      expect(restoredBtn.getAttribute("data-volume-visible")).toBe("false");
    });

    fireEvent.click(screen.getByTestId("chart-volume-toggle-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("chart-volume-toggle-btn").getAttribute("aria-pressed")).toBe(
        "true",
      );
      expect(
        screen.getByTestId("chart-price-svg").querySelector('[data-testid="chart-volume-bars"]'),
      ).toBeTruthy();
    });
  });

  it("separates raw Market Data subpanes into an always-visible bar below the chart and groups PluginsOverlaysPanel", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const sampleBars = makeSampleBars("BINANCE:BTC-USDT-PERP");
    const derivs: DerivativeRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "open_interest_value",
        tsEvent: sampleBars[0]!.tsEvent,
        tsAvailable: sampleBars[0]!.tsAvailable,
        value: assertDecimalStr("850000000"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "funding_rate",
        tsEvent: sampleBars[0]!.tsEvent,
        tsAvailable: sampleBars[0]!.tsAvailable,
        value: assertDecimalStr("0.0001"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "premium_index",
        tsEvent: sampleBars[0]!.tsEvent,
        tsAvailable: sampleBars[0]!.tsAvailable,
        value: assertDecimalStr("0.0005"),
      },
    ];
    const extraPlugins: PluginDescriptor[] = [
      {
        manifest: {
          id: "indicator.perp-derivatives",
          version: "0.1.0",
          kind: "indicator",
          displayName: "Perpetual Derivatives & OI Signals",
          description: "OI signals",
          paramsSchema: {},
        },
        config: {
          pluginId: "indicator.perp-derivatives",
          enabled: true,
          params: {},
          updatedTs: 1_700_000_000_000,
        },
      },
      {
        manifest: {
          id: "structure.fvg",
          version: "0.1.0",
          kind: "structure",
          displayName: "Fair Value Gap",
          description: "FVG",
          paramsSchema: {},
        },
        config: {
          pluginId: "structure.fvg",
          enabled: true,
          params: {},
          updatedTs: 1_700_000_000_000,
        },
      },
      {
        manifest: {
          id: "signal.bos-pullback",
          version: "0.1.0",
          kind: "signal",
          displayName: "BOS Pullback",
          description: "BOS Pullback",
          paramsSchema: {},
        },
        config: {
          pluginId: "signal.bos-pullback",
          enabled: true,
          params: {},
          updatedTs: 1_700_000_000_000,
        },
      },
    ];

    const { client } = makeFakeGatewayClient();
    const baseListPlugins = client.listPlugins.bind(client);
    client.listPlugins = async () => [...(await baseListPlugins()), ...extraPlugins];
    const baseComputeChartState = client.computeChartState.bind(client);
    client.computeChartState = async (instrumentId, timeframe) => {
      const res = await baseComputeChartState(instrumentId, timeframe);
      return {
        ...res,
        seriesByPlugin: {
          ...res.seriesByPlugin,
          "indicator.perp-derivatives": sampleBars.map((b) => ({
            tsEvent: b.tsEvent,
            values: { openInterestUsd: assertDecimalStr("850000000") },
          })),
        },
      };
    };
    const baseQueryBars = client.queryBars.bind(client);
    client.queryBars = async (
      instrumentId,
      timeframe,
      cutoffTs,
      limitBars,
      includeDerivatives,
      beforeTs,
    ) => {
      const res = await baseQueryBars(
        instrumentId,
        timeframe,
        cutoffTs,
        limitBars,
        includeDerivatives,
        beforeTs,
      );
      return { ...res, derivatives: derivs };
    };

    const firstRender = render(
      <App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />,
    );

    const marketDataBar = await screen.findByTestId("market-data-bar");
    expect(marketDataBar).toBeTruthy();
    expect(screen.queryByTestId("market-data-toggle-btn")).toBeNull();
    expect(within(marketDataBar).getByTestId("chart-volume-toggle-btn")).toBeTruthy();
    expect(within(marketDataBar).getByTestId("market-data-chip-oi")).toBeTruthy();

    await waitFor(() => {
      expect(screen.getByTestId("chart-price-svg")).toBeTruthy();
    });
    // Raw plugin series is NOT rendered as a duplicate subpane by default
    expect(document.querySelector('[data-testid="chart-subpane-indicator.perp-derivatives"]')).toBeNull();
    expect(document.querySelector('[data-testid="chart-subpane-market-data.oi"]')).toBeNull();

    // Direct one-click toggle without opening a dropdown first
    fireEvent.click(within(marketDataBar).getByTestId("market-data-chip-oi"));
    fireEvent.click(within(marketDataBar).getByTestId("market-data-chip-rates"));

    await waitFor(() => {
      expect(within(marketDataBar).getByTestId("market-data-chip-oi").getAttribute("aria-pressed")).toBe("true");
      expect(within(marketDataBar).getByTestId("market-data-chip-rates").getAttribute("aria-pressed")).toBe("true");
      expect(document.querySelector('[data-testid="chart-subpane-market-data.oi"]')).toBeTruthy();
      expect(document.querySelector('[data-testid="chart-subpane-market-data.rates"]')).toBeTruthy();
      const saved = window.localStorage.getItem(WORKBENCH_LAYOUT_STORAGE_KEY);
      expect(saved).toContain('"marketDataSubpanes":["oi","rates"]');
    });

    // Remount restores persisted Market Data subpanes
    firstRender.unmount();
    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("market-data-chip-oi").getAttribute("aria-pressed")).toBe("true");
      expect(document.querySelector('[data-testid="chart-subpane-market-data.oi"]')).toBeTruthy();
      expect(document.querySelector('[data-testid="chart-subpane-market-data.rates"]')).toBeTruthy();
    });

    // Clear resets all market-data subpanes
    fireEvent.click(await screen.findByTestId("market-data-clear-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("market-data-chip-oi").getAttribute("aria-pressed")).toBe("false");
      expect(document.querySelector('[data-testid="chart-subpane-market-data.oi"]')).toBeNull();
      expect(document.querySelector('[data-testid="chart-subpane-market-data.rates"]')).toBeNull();
    });

    // Open Plugins panel and verify separated groups
    fireEvent.click(screen.getByTestId("right-rail-plugins"));
    const indicatorsGroup = await screen.findByTestId("plugin-group-indicators");
    const structuresGroup = screen.getByTestId("plugin-group-structures");
    const signalsGroup = screen.getByTestId("plugin-group-signals");
    expect(within(indicatorsGroup).getByLabelText(/toggle indicator\.orderflow-cvd/i)).toBeTruthy();
    expect(within(structuresGroup).getByLabelText(/toggle structure\.fvg/i)).toBeTruthy();
    expect(within(signalsGroup).getByLabelText(/toggle indicator\.perp-derivatives/i)).toBeTruthy();
    expect(within(signalsGroup).getByLabelText(/toggle signal\.bos-pullback/i)).toBeTruthy();
    expect(screen.getByTestId("plugin-separation-note")).toBeTruthy();
  });

  it("passes includeDerivatives=true on initial, timeframe switch, and loadMoreHistory queries, and updates OI subpane on market.derivatives_backfilled", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const { client, emitEvent } = makeFakeGatewayClient();
    const baseQueryBars = client.queryBars.bind(client);
    const queryCalls: Array<{
      readonly tf: string;
      readonly includeDerivatives: boolean | undefined;
      readonly beforeTs: number | undefined;
    }> = [];

    const initialBars = makeSampleBars("BINANCE:BTC-USDT-PERP");
    const olderBars: BarRecord[] = [
      {
        ...initialBars[0]!,
        tsEvent: initialBars[0]!.tsEvent - 3_600_000,
        tsAvailable: initialBars[0]!.tsEvent,
      },
    ];
    const olderDeriv: DerivativeRecord = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "open_interest_value",
      tsEvent: olderBars[0]!.tsEvent,
      tsAvailable: olderBars[0]!.tsAvailable,
      value: assertDecimalStr("777000000"),
    };

    client.getLatestDerivatives = async () => ({});
    client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
      queryCalls.push({ tf, includeDerivatives, beforeTs });
      if (beforeTs !== undefined) {
        return {
          instrument: (await client.listInstruments())[0]!,
          timeframe: tf,
          cutoffTs: cutoffTs ?? Date.now(),
          bars: olderBars,
          derivatives: [olderDeriv],
        };
      }
      const res = await baseQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
      return { ...res, derivatives: [] };
    };

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="en" />);

    const oiChip = await screen.findByTestId("market-data-chip-oi");
    fireEvent.click(oiChip);

    await waitFor(() => {
      expect(screen.getByTestId("chart-price-svg")).toBeTruthy();
    });
    // Initially empty derivatives -> no OI subpane rendered yet
    expect(document.querySelector('[data-testid="chart-subpane-market-data.oi"]')).toBeNull();
    expect(queryCalls.some((c) => c.beforeTs === undefined && c.includeDerivatives === true)).toBe(
      true,
    );

    // Emit market.derivatives_backfilled -> OI subpane appears immediately without bar tick or reload
    act(() => {
      emitEvent({
        type: "market.derivatives_backfilled",
        tsUtc: Date.now(),
        instrumentId: "BINANCE:BTC-USDT-PERP",
        derivatives: [
          {
            instrumentId: "BINANCE:BTC-USDT-PERP",
            kind: "open_interest_value",
            tsEvent: initialBars[0]!.tsEvent,
            tsAvailable: initialBars[0]!.tsAvailable,
            value: assertDecimalStr("850000000"),
          },
          {
            instrumentId: "BINANCE:BTC-USDT-PERP",
            kind: "open_interest_value",
            tsEvent: initialBars[initialBars.length - 1]!.tsEvent,
            tsAvailable: initialBars[initialBars.length - 1]!.tsAvailable,
            value: assertDecimalStr("910000000"),
          },
        ],
        reason: "warmup",
      });
    });

    await waitFor(() => {
      expect(document.querySelector('[data-testid="chart-subpane-market-data.oi"]')).toBeTruthy();
    });

    // Switch timeframe -> passes includeDerivatives=true
    fireEvent.click(within(screen.getByTestId("chart-timeframe-bar")).getByRole("button", { name: "4h" }));
    await waitFor(() => {
      expect(
        queryCalls.some(
          (c) => c.tf === "4h" && c.beforeTs === undefined && c.includeDerivatives === true,
        ),
      ).toBe(true);
    });

    // Load more history -> passes includeDerivatives=true with beforeTs
    fireEvent.click(screen.getByTestId("load-more-history-btn"));
    await waitFor(() => {
      expect(
        queryCalls.some((c) => c.beforeTs !== undefined && c.includeDerivatives === true),
      ).toBe(true);
    });
  });
});
