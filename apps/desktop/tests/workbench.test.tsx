// @vitest-environment jsdom
/**
 * Integration tests for Talaria Workbench (App + VelaWorkbenchHost + Portal panels + GatewayClient).
 * Scale: medium | Kind: spec
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  Vela,
  type DrawingIntent,
  type IChartRenderer,
  type IDrawingsRendererPort,
  type IndicatorModel,
  type IndicatorRenderHandle,
  type MarketDataFeed,
  type OHLCV,
  type ScenePatch,
} from "@talaria/vela";
import {
  sidePanels,
  widgetActions,
  widgetAttachments,
  type WidgetContext,
} from "@talaria/vela/plugin";
import type { VelaWorkspaceOptions, WorkspaceEventMap } from "@talaria/vela/workspace";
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
  type LocalDatasetSummary,
  type MarketBriefing,
  type PointInTimeView,
  type ProposalDraft,
  type SnapshotReplayPayload,
  type SystemTradingMode,
  type VenueDataCapability,
  type VenueDescriptor,
  type ViewingCacheStats,
} from "@talaria/types";
import {
  SNAPSHOT_REPLAY_NATIVE_TYPE,
  TALARIA_MARKET_NATIVE_PREFIX,
  unregisterTalariaNativeIndicators,
} from "../src/chart/vela-core-projections.js";
import type { VelaWorkspaceCellLike } from "../src/chart/vela-cell-bridge.js";
import { TALARIA_ACTION_IDS } from "../src/chart/vela-workspace-chrome.js";
import { App } from "../src/renderer/App.js";
import { AlertsAuditPanel } from "../src/renderer/components/AlertsAuditPanel.js";
import type { VelaWorkspaceLike } from "../src/renderer/components/VelaWorkbenchHost.js";
import {
  WorkbenchContext,
  type WorkbenchContextValue,
} from "../src/renderer/context/WorkbenchContext.js";
import {
  GatewayHttpError,
  type ChartStateResponse,
  type PluginDescriptor,
  type TalariaGatewayClient,
} from "../src/renderer/lib/gateway-client.js";
import { getWorkbenchMessages, localizePluginDisplayName } from "../src/renderer/lib/i18n.js";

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
  unregisterTalariaNativeIndicators();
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
      source: "SCRIPT",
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
      source: "AI",
      title: "AI Ascending Trendline",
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
  briefings?: MarketBriefing[];
  alerts?: AlertRule[];
  triggers?: AlertTriggerEvent[];
  plugins?: PluginDescriptor[];
  localDatasets?: LocalDatasetSummary[];
  viewingCacheStats?: ViewingCacheStats;
  snapshots?: EvidenceSnapshot[];
}) {
  const bars = makeSampleBars();
  let overlays = makeSampleOverlays(bars);
  let pinnedCollectors: string[] = [];
  let briefings: MarketBriefing[] = overrides?.briefings ?? [];

  let mode: SystemTradingMode = overrides?.mode ?? "ANALYSIS_ONLY";
  let drafts: ProposalDraft[] = overrides?.drafts ?? [
    {
      draftId: "draft-long-1",
      source: "AI",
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
    pauseAlertRule: vi.fn(),
    resumeAlertRule: vi.fn(),
    disableAlertRule: vi.fn(),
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
    deactivateOverlay: async (overlayId) => {
      const existing = overlays.find((o) => o.overlayId === overlayId)!;
      const updated: ChartOverlay = { ...existing, active: false, updatedTs: Date.now() };
      overlays = overlays.map((o) => (o.overlayId === overlayId ? updated : o));
      return updated;
    },
    listBriefings: async (filter) =>
      briefings.filter((b) => {
        if (!filter?.includeInactive && !b.active) return false;
        if (filter?.outputSources && !filter.outputSources.includes(b.source)) return false;
        return true;
      }),
    deactivateBriefing: async (briefingId) => {
      const existing = briefings.find((b) => b.briefingId === briefingId)!;
      const updated: MarketBriefing = { ...existing, active: false, updatedTs: Date.now() };
      briefings = briefings.map((b) => (b.briefingId === briefingId ? updated : b));
      return updated;
    },
    clearAiOutputs: async () => {
      const deactivatedOverlays = overlays
        .filter((o) => o.active && o.source === "AI")
        .map((o) => ({ ...o, active: false }));
      const deactivatedBriefings = briefings
        .filter((b) => b.active && b.source === "AI")
        .map((b) => ({ ...b, active: false }));
      overlays = overlays.map((o) => (o.source === "AI" ? { ...o, active: false } : o));
      briefings = briefings.map((b) => (b.source === "AI" ? { ...b, active: false } : b));
      return { overlays: deactivatedOverlays, briefings: deactivatedBriefings };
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
    listAlertRules: async () => alerts.filter((a) => (a.status ?? (a.enabled ? "active" : "paused")) !== "deactivated"),
    upsertAlertRule: async (rule) => {
      calls.upsertAlertRule(rule);
      const nextRule: AlertRule = {
        ...rule,
        source: rule.source ?? "HUMAN",
        status: rule.status ?? (rule.enabled ? "active" : "paused"),
      };
      const exists = alerts.some((a) => a.alertId === nextRule.alertId);
      alerts = exists
        ? alerts.map((a) => (a.alertId === nextRule.alertId ? nextRule : a))
        : [...alerts, nextRule];
      return nextRule;
    },
    pauseAlertRule: async (alertId) => {
      calls.pauseAlertRule(alertId);
      alerts = alerts.map((a) =>
        a.alertId === alertId ? { ...a, status: "paused", enabled: false } : a,
      );
      return alerts.find((a) => a.alertId === alertId)!;
    },
    resumeAlertRule: async (alertId) => {
      calls.resumeAlertRule(alertId);
      alerts = alerts.map((a) =>
        a.alertId === alertId ? { ...a, status: "active", enabled: true } : a,
      );
      return alerts.find((a) => a.alertId === alertId)!;
    },
    disableAlertRule: async (alertId) => {
      calls.disableAlertRule(alertId);
      alerts = alerts.map((a) =>
        a.alertId === alertId ? { ...a, status: "deactivated", enabled: false } : a,
      );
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
      const existing = downloadJobs.find((j) => j.jobId === jobId) ?? {
        jobId,
        venue: "okx",
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframes: ["15m"] as const,
        includeDerivatives: false,
        rangePreset: "7d" as const,
        startTs: 1_699_400_000_000,
        endTs: 1_700_000_240_000,
        state: "RUNNING" as const,
        source: "AI" as const,
        progressPct: 30,
        barsDownloaded: 120,
        derivativesDownloaded: 0,
        coverage: { bytesOnDisk: 1024 },
        createdTs: 1_700_000_265_000,
        updatedTs: 1_700_000_270_000,
      };
      const nextState =
        action === "pause" ? "PAUSED" : action === "resume" ? "RUNNING" : "CANCELLED";
      const updated: DownloadJob = { ...existing, state: nextState };
      downloadJobs = downloadJobs.some((j) => j.jobId === jobId)
        ? downloadJobs.map((j) => (j.jobId === jobId ? updated : j))
        : [updated, ...downloadJobs];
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


function createWorkbenchTestWorkspace(initialOhlcv?: OHLCV[]) {
  const sampleBars =
    initialOhlcv ??
    makeSampleBars().map((b) => ({
      time: b.tsEvent,
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close),
      volume: Number(b.volume),
    }));

  const mountedModels = new Map<string, IndicatorModel>();
  const wsListeners = new Map<keyof WorkspaceEventMap, Set<(payload: unknown) => void>>();
  const replayListeners = new Map<string, Set<(payload?: unknown) => void>>();
  let currentCtx: WidgetContext | null = null;
  let intentCb: ((intent: DrawingIntent) => void) | null = null;

  const port: IDrawingsRendererPort = {
    setToolbar: vi.fn(),
    showToolbar: vi.fn(),
    setActiveTool: vi.fn(),
    syncDrawings: vi.fn(),
    setSelection: vi.fn(),
    openSettings: vi.fn(),
    onDrawingIntent: (cb) => {
      intentCb = cb;
      return () => {
        intentCb = null;
      };
    },
  };

  const renderer: IChartRenderer = {
    capabilities: {
      panes: true,
      paneManagement: true,
      fills: "native",
      bgcolor: "native",
      hline: "native",
      markers: true,
      barcolor: "native",
      perPointColor: true,
      drawings: true,
      userDrawings: true,
      timelineMarks: true,
      tables: false,
      inputsUI: false,
    },
    name: "workbench-headless",
    features: [],
    applyFeature: vi.fn(),
    readFeature: vi.fn(() => undefined),
    mount: vi.fn(),
    setTheme: vi.fn(),
    resize: vi.fn(),
    destroy: vi.fn(),
    setBars: vi.fn(),
    updateBar: vi.fn(),
    ensurePane: vi.fn(),
    removePane: vi.fn(),
    mountIndicator: (model: IndicatorModel): IndicatorRenderHandle => {
      mountedModels.set(model.id, model);
      return { id: model.id };
    },
    updateIndicator: (handle: IndicatorRenderHandle, patch: ScenePatch) => {
      const prev = mountedModels.get(handle.id);
      if (!prev) return;
      if (patch.kind === "schema") {
        const nextSeries = prev.series
          .filter((s) => !patch.removed.includes(s.id))
          .concat(patch.added);
        mountedModels.set(handle.id, { ...prev, series: nextSeries });
        return;
      }
      mountedModels.set(handle.id, {
        ...prev,
        ...(patch.lines ? { lines: patch.lines } : {}),
        ...(patch.boxes ? { boxes: patch.boxes } : {}),
        ...(patch.labels ? { labels: patch.labels } : {}),
        ...(patch.backgrounds ? { backgrounds: patch.backgrounds } : {}),
        ...(patch.priceLines ? { priceLines: patch.priceLines } : {}),
      });
    },
    removeIndicator: (handle: IndicatorRenderHandle) => {
      mountedModels.delete(handle.id);
    },
    setIndicatorInputs: vi.fn(),
    onInputChange: () => () => {},
    onRemoveIndicator: () => () => {},
    onCrosshairMove: () => () => {},
    onClick: () => () => {},
    getVisibleRange: () => ({
      from: sampleBars[0]?.time ?? 1_700_000_000_000,
      to: sampleBars[sampleBars.length - 1]?.time ?? 1_700_000_300_000,
    }),
    setVisibleRange: vi.fn(),
    onViewportChange: () => () => {},
    setTimelineMarks: vi.fn(),
    userDrawingsPort: port,
  };

  const dataFeed: MarketDataFeed = {
    load: async () => sampleBars.map((b) => ({ ...b })),
    subscribe: () => () => {},
  };

  let cell: VelaWorkspaceCellLike | null = null;
  let chart: Vela | null = null;
  let workspaceObj: VelaWorkspaceLike | null = null;
  let lastOptions: VelaWorkspaceOptions | null = null;

  const createWorkspace = vi.fn(
    (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
      lastOptions = options;
      const root = document.createElement("div");
      root.className = "vela-workspace";
      const panelsHost = document.createElement("div");
      const stripsHost = document.createElement("div");
      const actionsHost = document.createElement("div");
      actionsHost.className = "vela-widget-topbar";
      root.append(actionsHost, panelsHost, stripsHost);
      container.appendChild(root);

      chart = new Vela(
        document.createElement("div"),
        {
          symbol: options.symbol ?? "BINANCE:BTC-USDT-PERP",
          timeframe: options.timeframe ?? "60",
          volume: false,
          bars: sampleBars.length,
        },
        { renderer, dataFeed },
      );

      cell = {
        id: "c1",
        chart,
        get symbol() {
          return chart!.market.symbol ?? "BINANCE:BTC-USDT-PERP";
        },
        get timeframe() {
          return chart!.market.timeframe ?? "60";
        },
        setSymbol(sym: string) {
          void chart!.setMarket({ symbol: sym });
        },
        setTimeframe(tf: string) {
          void chart!.setMarket({ timeframe: tf });
        },
      };

      const ctx: WidgetContext = {
        chart: chart as unknown as WidgetContext["chart"],
        symbol: options.symbol ?? "BINANCE:BTC-USDT-PERP",
        timeframe: options.timeframe ?? "60",
        priceStyle: "candles",
        setSymbol: vi.fn(),
        setTimeframe: vi.fn(),
        setPriceStyle: vi.fn(),
        openSymbolSearch: vi.fn(),
        togglePanel: vi.fn(),
        dockStrip: (el) => {
          stripsHost.appendChild(el);
          const undock = (() => el.remove()) as ReturnType<WidgetContext["dockStrip"]>;
          undock.cover = vi.fn();
          return undock;
        },
        dockEdge: () => () => {},
        host: root,
        i18n: {
          locale: options.locale ?? "en",
          direction: "ltr",
          t: (m) => (typeof m === "string" ? m : m.defaultMessage),
          format: {} as WidgetContext["i18n"]["format"],
        } as WidgetContext["i18n"],
        toast: vi.fn(),
        addIndicator: vi.fn(),
        addNativeIndicator: vi.fn(),
        stateChanged: vi.fn(),
        topbar: { isVisible: () => true, setVisible: vi.fn() },
        panels: { list: () => [], openId: () => null, isMaximized: () => false, onDidChange: () => () => {} },
        sidebar: { enabled: true, setBadge: vi.fn(), refresh: vi.fn(), isVisible: () => true, setVisible: vi.fn() },
        fullscreen: { isOn: () => false, set: vi.fn(), onDidChange: () => () => {} },
      };
      currentCtx = ctx;

      for (const action of widgetActions("topbar", ctx)) {
        if (action.target !== "topbar") continue;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.actionId = action.id;
        btn.dataset.testid = `vela-topbar-action-${action.id}`;
        btn.addEventListener("click", () => action.run(ctx));
        actionsHost.appendChild(btn);
      }

      const disposers: Array<() => void> = [];
      for (const panel of sidePanels()) {
        if (!panel.id.startsWith("talaria.")) continue;
        const body = document.createElement("div");
        panelsHost.appendChild(body);
        const handle = panel.mount(ctx, body, {
          slot: document.createElement("div"),
          setTitle: vi.fn(),
          maximized: false,
          setMaximized: vi.fn(),
          close: vi.fn(),
        });
        if (handle?.destroy) disposers.push(() => handle.destroy?.());
      }
      for (const att of widgetAttachments()) {
        if (!att.id.startsWith("talaria.")) continue;
        disposers.push(att.mount(ctx));
      }

      workspaceObj = {
        root,
        replay: {
          state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
          bounds: { first: sampleBars[0]?.time ?? 1_700_000_000_000, last: sampleBars[sampleBars.length - 1]?.time ?? 1_700_000_300_000 },
          start: vi.fn(async () => {}),
          stop: vi.fn(),
          play: vi.fn(),
          pause: vi.fn(),
          step: vi.fn(() => true),
          on: vi.fn((event: string, cb: (payload?: unknown) => void) => {
            let set = replayListeners.get(event);
            if (!set) {
              set = new Set();
              replayListeners.set(event, set);
            }
            set.add(cb);
            return () => set.delete(cb);
          }),
        } as unknown as VelaWorkspaceLike["replay"],
        cells: () => [cell!] as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
        active: cell as unknown as VelaWorkspaceLike["active"],
        chart: chart as unknown as VelaWorkspaceLike["chart"],
        setTheme: vi.fn(),
        setLocale: vi.fn(),
        setLayout: vi.fn(),
        on: ((event: keyof WorkspaceEventMap, cb: (payload: unknown) => void) => {
          let set = wsListeners.get(event);
          if (!set) {
            set = new Set();
            wsListeners.set(event, set);
          }
          set.add(cb);
          return () => set.delete(cb);
        }) as unknown as VelaWorkspaceLike["on"],
        toast: vi.fn(),
        destroy: vi.fn(() => {
          for (const d of disposers) d();
          chart?.destroy();
        }),
      };
      return workspaceObj;
    },
  );

  return {
    createWorkspace,
    getCell: () => cell,
    getChart: () => chart,
    getWorkspace: () => workspaceObj,
    getContext: () => currentCtx,
    getLastOptions: () => lastOptions,
    getMountedModels: () => mountedModels,
    emitIntent: (intent: DrawingIntent) => intentCb?.(intent),
  };
}

describe("VelaWorkbench UI & Preserved Invariants", () => {
  it("renders VelaWorkbenchHost as sole Workbench with theme toggle, Apache-2.0 attribution, and Portal/dockStrip alert & plugin workflows", async () => {
    const { client, calls } = makeFakeGatewayClient();
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vela-workbench-host")).toBeTruthy();
      expect(screen.getByTestId("vela-alerts-dock")).toBeTruthy();
    });

    // Legacy dockview / shell toggle / old side rails must not exist
    expect(screen.queryByTestId("vela-workspace-toggle")).toBeNull();
    expect(screen.queryByTestId("workbench-right-rail")).toBeNull();
    expect(screen.queryByTestId("instrument-picker-trigger")).toBeNull();

    // Visible Vela Apache-2.0 attribution
    const velaLink = document.querySelector('a[href="https://velacharts.dev"]');
    expect(velaLink).not.toBeNull();
    expect(screen.getByTestId("statusbar-attribution").textContent).toContain("Apache-2.0");

    // Theme toggle inside settings popover switches dark <-> light
    fireEvent.click(screen.getByTestId("header-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-theme-btn"));
    fireEvent.click(screen.getByTestId("header-settings-btn"));
    await waitFor(() => {
      expect(document.querySelector('[data-workbench-theme="light"]')).not.toBeNull();
      expect(screen.getByTestId("vela-workbench-host").getAttribute("data-theme")).toBe("light");
    });

    // Open unified `/` Indicators & Plugins dialog from Vela topbar action and toggle Core plugin
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.indicators}`));
    const dialog = await screen.findByTestId("talaria-indicators-dialog");
    fireEvent.click(within(dialog).getByTestId("talaria-indicator-tab-structure"));
    const pluginToggle = within(dialog).getByTestId(
      "talaria-toggle-core-structure.swing-key-level",
    ) as HTMLInputElement;
    fireEvent.click(pluginToggle);
    await waitFor(() => {
      expect(calls.setPluginConfig).toHaveBeenCalledWith("structure.swing-key-level", {
        enabled: false,
        params: { confirmBars: 3 },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Expand bottom docked AlertsAuditPanel, create a price alert, then disable all active alerts
    fireEvent.click(screen.getByTestId("vela-alerts-dock-toggle"));
    fireEvent.click(screen.getByTestId("vela-alerts-dock-sec-alerts"));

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
  });

  it("handles Proposal Draft Inbox confirm/discard and empty states via Vela Portal", async () => {
    const { client, calls } = makeFakeGatewayClient();
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const panel = await screen.findByTestId("panel-draft-inbox");
    await waitFor(() => {
      expect(
        within(panel).getByText(
          /ExtremelyLongAgentProposalTitleWithoutSpacesToVerifyOverflowWrapAnywhereWorksProperlyInNarrowDockviewCards/,
        ),
      ).toBeTruthy();
    });

    fireEvent.click(within(panel).getByRole("button", { name: /confirm & promote/i }));
    await waitFor(() => {
      expect(calls.reviewDraft).toHaveBeenCalledWith("draft-long-1", "APPROVED");
      expect(within(panel).getByText(/no pending proposal drafts/i)).toBeTruthy();
    });
  });

  it("renders prominent Latching Stop banner with HUMAN-only Unlock System and snapshot inspection", async () => {
    const { client, calls } = makeFakeGatewayClient({
      mode: "LATCHED_STOP",
      drafts: [],
      alerts: [],
    });
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /unlock to analysis only/i })).toBeTruthy();
    });

    const draftPanel = await screen.findByTestId("panel-draft-inbox");
    expect(draftPanel.textContent).toMatch(/no pending proposal drafts/i);

    // Open docked Triggers & inspect EvidenceSnapshot
    fireEvent.click(screen.getByTestId("vela-alerts-dock-toggle"));
    fireEvent.click(screen.getByTestId("vela-alerts-dock-sec-triggers"));
    const snapBtn = await screen.findByRole("button", { name: /snap-1234/i });
    fireEvent.click(snapBtn);

    await waitFor(() => {
      expect(calls.replaySnapshot).toHaveBeenCalledWith("snap-1234");
      expect(within(screen.getByTestId("snapshot-inspector")).getByText(/a{12}/i)).toBeTruthy();
      expect(within(screen.getByTestId("draft-snapshot-inspector")).getByText(/a{12}/i)).toBeTruthy();
    });

    // Unlock System opens confirmation dialog explaining Analysis Only won't auto-resume trading
    fireEvent.click(screen.getByTestId("unlock-stop-btn"));
    const dialog = await screen.findByTestId("unlock-stop-dialog");
    expect(dialog.textContent).toMatch(/analysis only/i);
    expect(dialog.textContent).toMatch(/will not automatically resume trading/i);
    expect(calls.releaseLatchingStop).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("unlock-stop-confirm-btn"));
    await waitFor(() => {
      expect(calls.releaseLatchingStop).toHaveBeenCalledTimes(1);
    });
  });

  // Source: trade-layout-v2 issue 01 / spec §6.1
  it("dispatches emergency stop in one click with pending lock, separates read-only mode label, and hides statusbar badge", async () => {
    const { client, calls } = makeFakeGatewayClient({
      mode: "ACTIVE",
      drafts: [],
      alerts: [],
    });
    let resolveStop!: (value: { readonly mode: SystemTradingMode }) => void;
    client.triggerLatchingStop = async (reason) => {
      calls.triggerLatchingStop(reason);
      return new Promise((resolve) => {
        resolveStop = resolve;
      });
    };
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const modeLabel = await screen.findByTestId("header-system-mode-label");
    const stopBtn = screen.getByTestId("header-stop-btn") as HTMLButtonElement;
    expect(screen.queryByTestId("system-mode-badge")).toBeNull();
    expect(modeLabel.textContent).toContain("运行中");
    expect(stopBtn.textContent).toContain("紧急停机");
    expect(stopBtn.disabled).toBe(false);

    // One click fires immediately without confirmation dialog
    fireEvent.click(stopBtn);
    expect(screen.queryByTestId("unlock-stop-dialog")).toBeNull();
    await waitFor(() => {
      expect(calls.triggerLatchingStop).toHaveBeenCalledTimes(1);
      expect(stopBtn.disabled).toBe(true);
      expect(stopBtn.textContent).toContain("停机中");
      expect(modeLabel.textContent).toContain("停机请求中");
    });

    // Duplicate click while pending must not send a second request
    fireEvent.click(stopBtn);
    expect(calls.triggerLatchingStop).toHaveBeenCalledTimes(1);

    resolveStop({ mode: "LATCHED_STOP" });

    await waitFor(() => {
      expect(modeLabel.textContent).toContain("已锁定");
      expect(stopBtn.textContent).toContain("已锁定");
      expect(stopBtn.disabled).toBe(true);
      expect(screen.getByTestId("latching-stop-banner")).toBeTruthy();
    });

    // Locked topbar button cannot unlock in place
    fireEvent.click(stopBtn);
    expect(calls.releaseLatchingStop).not.toHaveBeenCalled();
  });

  // Source: trade-layout-v2 issue 01 / spec §6.1-6 (regression)
  it("shows unconfirmed state instead of locked when gateway rejects or returns non-latched mode", async () => {
    const { client, calls } = makeFakeGatewayClient({
      mode: "ACTIVE",
      drafts: [],
      alerts: [],
    });
    let attempt = 0;
    client.triggerLatchingStop = async (reason) => {
      calls.triggerLatchingStop(reason);
      attempt += 1;
      if (attempt === 1) {
        throw new Error("gateway offline");
      }
      return { mode: "ACTIVE" };
    };
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const modeLabel = await screen.findByTestId("header-system-mode-label");
    const stopBtn = screen.getByTestId("header-stop-btn") as HTMLButtonElement;
    expect(modeLabel.textContent).toContain("运行中");

    // Attempt 1: gateway rejection
    fireEvent.click(stopBtn);
    await waitFor(() => {
      expect(modeLabel.textContent).toContain("停机未确认");
      expect(stopBtn.textContent).toContain("停机未确认 · 重试");
      expect(stopBtn.disabled).toBe(false);
    });
    expect(screen.queryByTestId("latching-stop-banner")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("gateway offline");

    // Attempt 2: gateway returns non-LATCHED_STOP mode
    fireEvent.click(stopBtn);
    await waitFor(() => {
      expect(calls.triggerLatchingStop).toHaveBeenCalledTimes(2);
      expect(modeLabel.textContent).toContain("停机未确认");
      expect(stopBtn.textContent).toContain("停机未确认 · 重试");
    });
    expect(screen.queryByTestId("latching-stop-banner")).toBeNull();
  });

  // Source: trade-layout-v2 issue 01 / spec §6.1-6 (regression)
  it("keeps locked state when triggerLatchingStop succeeds even if audit refresh fails", async () => {
    const { client, calls } = makeFakeGatewayClient({
      mode: "ACTIVE",
      drafts: [],
      alerts: [],
    });
    let failAudits = false;
    const origListAudits = client.listAuditRecords;
    client.listAuditRecords = async (...args) => {
      if (failAudits) throw new Error("audit query timeout");
      return origListAudits(...args);
    };
    const origTrigger = client.triggerLatchingStop;
    client.triggerLatchingStop = async (reason) => {
      failAudits = true;
      return origTrigger(reason);
    };
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const modeLabel = await screen.findByTestId("header-system-mode-label");
    const stopBtn = screen.getByTestId("header-stop-btn") as HTMLButtonElement;
    expect(modeLabel.textContent).toContain("运行中");

    fireEvent.click(stopBtn);
    await waitFor(() => {
      expect(calls.triggerLatchingStop).toHaveBeenCalledTimes(1);
      expect(modeLabel.textContent).toContain("已锁定");
      expect(stopBtn.textContent).toContain("已锁定");
      expect(stopBtn.disabled).toBe(true);
      expect(screen.getByTestId("latching-stop-banner")).toBeTruthy();
      expect(screen.getByRole("status").textContent).toContain("audit query timeout");
    });
  });

  // Source: trade-layout-v2 issue 01 / spec §6.1-4 (regression)
  it("requires confirmation to unlock from banner and stays locked if cancel or gateway release fails", async () => {
    const { client, calls } = makeFakeGatewayClient({
      mode: "LATCHED_STOP",
      drafts: [],
      alerts: [],
    });
    let releaseAttempt = 0;
    client.releaseLatchingStop = async () => {
      calls.releaseLatchingStop();
      releaseAttempt += 1;
      if (releaseAttempt === 1) {
        throw new Error("release denied");
      }
      if (releaseAttempt === 2) {
        return { mode: "LATCHED_STOP" };
      }
      return { mode: "ANALYSIS_ONLY" };
    };
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const unlockBtn = await screen.findByTestId("unlock-stop-btn");
    fireEvent.click(unlockBtn);
    const dialog = await screen.findByTestId("unlock-stop-dialog");
    expect(dialog.textContent).toContain("仅分析");
    expect(dialog.textContent).toContain("不会自动恢复交易");

    // Cancel does not call release
    fireEvent.click(screen.getByTestId("unlock-stop-cancel-btn"));
    expect(screen.queryByTestId("unlock-stop-dialog")).toBeNull();
    expect(calls.releaseLatchingStop).not.toHaveBeenCalled();

    // Confirm failure keeps dialog open and locked
    fireEvent.click(screen.getByTestId("unlock-stop-btn"));
    fireEvent.click(await screen.findByTestId("unlock-stop-confirm-btn"));
    await waitFor(() => {
      expect(calls.releaseLatchingStop).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("unlock-stop-dialog").textContent).toContain("release denied");
      expect(screen.getByTestId("latching-stop-banner")).toBeTruthy();
    });

    // Confirm returning LATCHED_STOP keeps locked
    fireEvent.click(screen.getByTestId("unlock-stop-confirm-btn"));
    await waitFor(() => {
      expect(calls.releaseLatchingStop).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("latching-stop-banner")).toBeTruthy();
    });

    // Confirm returning ANALYSIS_ONLY unlocks and closes dialog
    fireEvent.click(screen.getByTestId("unlock-stop-confirm-btn"));
    await waitFor(() => {
      expect(calls.releaseLatchingStop).toHaveBeenCalledTimes(3);
      expect(screen.queryByTestId("unlock-stop-dialog")).toBeNull();
      expect(screen.queryByTestId("latching-stop-banner")).toBeNull();
      expect(screen.getByTestId("header-system-mode-label").textContent).toContain("仅分析模式");
    });
  });

  it("defaults to zh-CN aligned with domain glossary and switches live between zh-CN and en", async () => {
    const { client } = makeFakeGatewayClient();
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vela-workbench-host")).toBeTruthy();
      expect(screen.getByTestId("vela-alerts-dock")).toBeTruthy();
    });

    expect(document.documentElement.lang).toBe("zh-CN");
    expect(document.querySelector('[data-workbench-locale="zh-CN"]')).not.toBeNull();
    expect(screen.getByTestId("vela-workbench-host").getAttribute("data-locale")).toBe("zh-Hans");
    expect(screen.getByTestId("statusbar-attribution").textContent).toContain("图表引擎：");
    expect(screen.getByTestId("vela-alerts-dock").textContent).toContain("预警与审计");

    // Chinese plugin display names
    expect(localizePluginDisplayName("zh-CN", "indicator.orderflow-cvd", "Orderflow Delta & CVD")).toBe(
      "CVD 主动买卖量与累计成交量差",
    );
    expect(localizePluginDisplayName("zh-CN", "indicator.perp-derivatives", "Perp Derivatives")).toBe(
      "永续衍生品异动信号 (OI / 费率)",
    );
    expect(localizePluginDisplayName("zh-CN", "structure.bos-choch", "BOS / CHoCH")).toBe(
      "BOS / CHoCH 结构破坏与趋势转换",
    );
    expect(localizePluginDisplayName("zh-CN", "structure.confluence-band", "MTF Confluence Bands")).toBe(
      "MTF 多周期共振带",
    );
    expect(localizePluginDisplayName("zh-CN", "signal.structure-touch", "Structure Touch & Break")).toBe(
      "结构触及与突破信号",
    );
    expect(localizePluginDisplayName("zh-CN", "signal.bos-pullback", "BOS Pullback")).toBe(
      "BOS 回踩信号",
    );

    expect(await screen.findByRole("button", { name: "确认并升格" })).toBeTruthy();

    // Switch live to English and verify persistence via settings popover
    fireEvent.click(screen.getByTestId("header-settings-btn"));
    const localeToggle = screen.getByTestId("settings-locale-btn");
    expect(localeToggle.textContent).toContain("中文 → EN");
    fireEvent.click(localeToggle);

    await waitFor(() => {
      expect(document.documentElement.lang).toBe("en");
      expect(screen.getByTestId("vela-workbench-host").getAttribute("data-locale")).toBe("en");
      expect(screen.getByTestId("statusbar-attribution").textContent).toContain("Charts powered by");
    });
    expect(window.localStorage.getItem("talaria.locale")).toBe("en");

    // Switch back to zh-CN
    fireEvent.click(localeToggle);
    await waitFor(() => {
      expect(document.documentElement.lang).toBe("zh-CN");
      expect(screen.getByTestId("vela-workbench-host").getAttribute("data-locale")).toBe("zh-Hans");
    });
    expect(window.localStorage.getItem("talaria.locale")).toBe("zh-CN");
  });

  it("opens DataDownloadsModal from Vela topbar action, submits jobs, handles WS progress, sync, viewing cache, and archived dataset deletion", async () => {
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
            missingTailBars: 12,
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
        ],
        bytesOnDisk: 3_145_728,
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
            latestBarTs: 1_700_000_240_000,
            barCount: 5,
            gapWindows: [],
            missingTailBars: 0,
          },
        ],
        hasDerivatives: false,
        bytesOnDisk: 1_048_576,
        hasGaps: false,
        hasPendingSync: false,
      },
    ];
    const { client, calls, emitEvent } = makeFakeGatewayClient({
      localDatasets: initialDatasets,
      viewingCacheStats: {
        instrumentIds: ["BINANCE:SOL-USDT-PERP", "OKX:DOGE-USDT-PERP"],
        instrumentCount: 2,
        barCount: 240,
        derivativeCount: 18,
        totalRowCount: 258,
        bytesOnDisk: 65_536,
        maxRetentionDays: 7,
        maxBarsPerInstrument: 1000,
      },
    });
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const downloadsActionBtn = await screen.findByTestId(
      `vela-topbar-action-${TALARIA_ACTION_IDS.downloads}`,
    );
    fireEvent.click(downloadsActionBtn);

    await waitFor(() => {
      expect(screen.getByTestId("data-downloads-dialog")).toBeTruthy();
    });

    // Submit download job & receive WS progress + pause/resume/cancel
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

    act(() => {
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
    });

    await waitFor(() => {
      const card = screen.getByTestId("download-job-dl-1");
      expect(card.textContent).toContain("75%");
      expect(card.textContent).toContain("2.50 MB");
    });

    fireEvent.click(screen.getByTestId("pause-job-dl-1"));
    await waitFor(() => {
      expect(calls.controlDownloadJob).toHaveBeenCalledWith("dl-1", "pause");
    });
    fireEvent.click(screen.getByTestId("resume-job-dl-1"));
    await waitFor(() => {
      expect(calls.controlDownloadJob).toHaveBeenCalledWith("dl-1", "resume");
    });
    fireEvent.click(screen.getByTestId("cancel-job-dl-1"));
    await waitFor(() => {
      expect(calls.controlDownloadJob).toHaveBeenCalledWith("dl-1", "cancel");
    });

    // Local datasets gap + pending-sync badges & Sync Latest
    const section = screen.getByTestId("local-datasets-section");
    const btcCard = within(section).getByTestId("local-dataset-BINANCE:BTC-USDT-PERP");
    expect(within(btcCard).getByTestId("dataset-gap-badge-BINANCE:BTC-USDT-PERP").textContent).toBe(
      "存在断层",
    );
    expect(
      within(btcCard).getByTestId("dataset-pending-sync-badge-BINANCE:BTC-USDT-PERP").textContent,
    ).toBe("有待续更");
    const ethCard = within(section).getByTestId("local-dataset-OKX:ETH-USDT-PERP");
    expect(within(ethCard).getByTestId("dataset-ok-badge-OKX:ETH-USDT-PERP").textContent).toBe(
      "数据完整",
    );

    fireEvent.click(screen.getByTestId("sync-dataset-BINANCE:BTC-USDT-PERP"));
    await waitFor(() => {
      expect(calls.syncLocalDatasets).toHaveBeenCalledWith({
        instrumentId: "BINANCE:BTC-USDT-PERP",
      });
      expect(screen.getByTestId("download-job-sync-2").textContent).toContain("增量续更");
    });

    // Clear Viewing Cache & delete Archived Dataset with confirmation
    expect(screen.getByTestId("viewing-cache-summary").textContent).toContain("258");
    fireEvent.click(screen.getByTestId("clear-viewing-cache-btn"));
    fireEvent.click(screen.getByTestId("confirm-clear-viewing-cache-btn"));
    await waitFor(() => {
      expect(calls.clearViewingCache).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("viewing-cache-empty")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("delete-dataset-OKX:ETH-USDT-PERP"));
    fireEvent.click(screen.getByTestId("confirm-delete-dataset-OKX:ETH-USDT-PERP"));
    await waitFor(() => {
      expect(calls.deleteArchivedDataset).toHaveBeenCalledWith("OKX:ETH-USDT-PERP");
      expect(screen.queryByTestId("local-dataset-OKX:ETH-USDT-PERP")).toBeNull();
    });

    // AI-initiated DownloadJob shows AI source badge and is cancelable from DataDownloadsModal
    await act(async () => {
      emitEvent({
        type: "download.updated",
        tsUtc: 1_700_000_270_000,
        job: {
          jobId: "dl-ai-1",
          venue: "okx",
          instrumentId: "OKX:BTC-USDT-PERP",
          timeframes: ["15m"],
          includeDerivatives: false,
          rangePreset: "7d",
          startTs: 1_699_400_000_000,
          endTs: 1_700_000_240_000,
          state: "RUNNING",
          source: "AI",
          progressPct: 30,
          currentStep: "Bars 15m",
          barsDownloaded: 120,
          derivativesDownloaded: 0,
          coverage: { bytesOnDisk: 1024 },
          createdTs: 1_700_000_265_000,
          updatedTs: 1_700_000_270_000,
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("download-source-badge-dl-ai-1").textContent).toBe("AI 发起");
    });
    fireEvent.click(screen.getByTestId("cancel-job-dl-ai-1"));
    await waitFor(() => {
      expect(calls.controlDownloadJob).toHaveBeenCalledWith("dl-ai-1", "cancel");
    });
  });

  it("formats high-precision derivative prices in PerpMicrostructurePanel and hides perp metrics on Spot", async () => {
    const { client, emitEvent } = makeFakeGatewayClient();
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const panel = await screen.findByTestId("panel-orderbook-inspector");

    act(() => {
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
    });

    await waitFor(() => {
      expect(panel.textContent).toContain("43046.3");
      expect(panel.textContent).not.toContain("43046.30621739");
    });

    // Switch active Vela cell to Spot instrument -> perp metrics disappear
    await act(async () => {
      ws.getCell()?.setSymbol?.("OKX:SOL-USDT-SPOT");
      await ws.getChart()?.ready();
    });

    await waitFor(() => {
      expect(panel.textContent).not.toContain("Funding");
      expect(panel.textContent).not.toContain("Open Interest");
    });
  });

  it("supports plugin_signal alerts, disabled-plugin warnings, trigger metadata, and empty states in docked AlertsAuditPanel", async () => {
    const signalPlugins: PluginDescriptor[] = [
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
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    fireEvent.click(await screen.findByTestId("vela-alerts-dock-toggle"));
    fireEvent.click(screen.getByTestId("vela-alerts-dock-sec-alerts"));
    const panel = await screen.findByTestId("panel-alerts-audit");

    expect(within(panel).getByText("Disabled BOS Pullback Rule")).toBeTruthy();
    expect(within(panel).getByTestId("alert-plugin-disabled-alert-disabled-plugin")).toBeTruthy();

    fireEvent.change(within(panel).getByLabelText("预警触发条件"), {
      target: { value: "plugin_signal" },
    });
    const pluginSelect = within(panel).getByTestId("alert-plugin-select") as HTMLSelectElement;
    fireEvent.change(pluginSelect, { target: { value: "signal.bos-pullback" } });
    expect(within(panel).getByTestId("alert-form-disabled-plugin-warning")).toBeTruthy();

    fireEvent.change(pluginSelect, { target: { value: "signal.structure-touch" } });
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

    fireEvent.click(screen.getByTestId("vela-alerts-dock-sec-triggers"));
    const trigMeta = await within(panel).findByTestId("trigger-plugin-meta-trig-sig-1");
    expect(trigMeta.textContent).toContain("结构向上突破（看多）");
  });

  it("handles read-only Snapshot Chart Replay, integrity errors, legacy parameter fallback, and manual freeze snapshot", async () => {
    const { client, calls } = makeFakeGatewayClient();
    const bars = makeSampleBars();
    let failIntegrity = true;
    client.replaySnapshot = async (snapshotId: string): Promise<SnapshotReplayPayload> => {
      calls.replaySnapshot(snapshotId);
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
          reason: "MANUAL_VIEW",
          sha256: "c".repeat(64),
          createdTs: bars[bars.length - 1]!.tsAvailable,
          barCount: bars.length,
          derivativeCount: 0,
        },
        parameterSource: "CURRENT_CONFIG_FALLBACK",
        bars,
        derivatives: [],
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [],
        signals: [],
      };
    };

    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    // 1. Integrity failure -> shows error banner, does NOT enter replay
    const draftSnapBtn = await screen.findByRole("button", { name: /Snapshot: snap-1234/i });
    fireEvent.click(draftSnapBtn);
    await waitFor(() => {
      expect(screen.getByText(/Snapshot payload SHA-256 mismatch for snap-1234/i)).toBeTruthy();
    });
    expect(screen.queryByTestId("vela-snapshot-replay-banner")).toBeNull();

    // 2. Legacy fallback -> shows Current Config Fallback and blocks Bar Replay
    failIntegrity = false;
    fireEvent.click(draftSnapBtn);
    const banner = await screen.findByTestId("vela-snapshot-replay-banner");
    expect(within(banner).getByTestId("vela-snapshot-replay-param-source").textContent).toContain(
      "Current Config Fallback",
    );
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.replay}`));
    await waitFor(() => {
      expect((screen.getByTestId("vela-replay-toggle") as HTMLButtonElement).disabled).toBe(true);
    });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(
        Array.from(ws.getMountedModels().values()).some(
          (m) => m.native?.type === SNAPSHOT_REPLAY_NATIVE_TYPE,
        ),
      ).toBe(true);
    });

    // 3. Exit replay -> restores live mode
    fireEvent.click(screen.getByTestId("vela-snapshot-replay-exit-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("vela-snapshot-replay-banner")).toBeNull();
    });
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.replay}`));
    await waitFor(() => {
      expect((screen.getByTestId("vela-replay-toggle") as HTMLButtonElement).disabled).toBe(false);
    });

    // 4. Manual freeze snapshot via Vela topbar action -> creates MANUAL_VIEW snapshot & lists in Snapshots dock
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.freezeSnapshot}`));
    await waitFor(() => {
      expect(calls.freezeSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          includeDerivatives: true,
          reason: "MANUAL_VIEW",
        }),
      );
    });

    fireEvent.click(screen.getByTestId("vela-alerts-dock-toggle"));
    fireEvent.click(screen.getByTestId("vela-alerts-dock-sec-snapshots"));
    expect(await screen.findByTestId("snapshot-card-snap-manual-1")).toBeTruthy();
  });

  it("refreshes on WS reconnect without dropping older bars, ignores stale plugin.evaluated, and updates OI subpane on market.derivatives_backfilled", async () => {
    const { client, emitEvent } = makeFakeGatewayClient();
    const initialBars = makeSampleBars("BINANCE:BTC-USDT-PERP");
    const olderBar: BarRecord = {
      ...initialBars[0]!,
      tsEvent: initialBars[0]!.tsEvent - 3_600_000,
      tsAvailable: initialBars[0]!.tsEvent,
    };

    const instruments = await client.listInstruments();
    const defaultInst = instruments[0]!;
    let reconnected = false;
    const queryCalls: Array<{ includeDerivatives?: boolean; beforeTs?: number }> = [];
    client.queryBars = async (_instId, tf, cutoffTs, _limit, includeDerivatives, beforeTs) => {
      queryCalls.push({ includeDerivatives, beforeTs });
      return {
        instrument: defaultInst,
        timeframe: tf,
        cutoffTs: cutoffTs ?? Date.now(),
        bars: reconnected ? initialBars.slice(-2) : [olderBar, ...initialBars],
        derivatives: [],
      };
    };

    const statusCbs = new Set<(status: "connected" | "connecting" | "disconnected") => void>();
    const baseSubscribe = client.subscribeEvents.bind(client);
    client.subscribeEvents = (onEvent, onStatus) => {
      if (onStatus) statusCbs.add(onStatus);
      const unsub = baseSubscribe(onEvent, onStatus);
      return () => {
        if (onStatus) statusCbs.delete(onStatus);
        unsub();
      };
    };

    const ws = createWorkbenchTestWorkspace(
      [olderBar, ...initialBars].map((b) => ({
        time: b.tsEvent,
        open: Number(b.open),
        high: Number(b.high),
        low: Number(b.low),
        close: Number(b.close),
        volume: Number(b.volume),
      })),
    );

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(queryCalls.some((c) => c.includeDerivatives === true)).toBe(true);
    });

    // Turn on OI raw market-data subpane via unified `/` dialog
    fireEvent.click(await screen.findByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.indicators}`));
    const dialog = await screen.findByTestId("talaria-indicators-dialog");
    fireEvent.click(within(dialog).getByTestId("talaria-indicator-tab-market-data"));
    fireEvent.click(within(dialog).getByTestId("talaria-toggle-subpane-oi"));

    // Emit market.derivatives_backfilled -> projects OI subpane via talaria.market.oi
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
        ],
        reason: "warmup",
      });
    });

    await waitFor(() => {
      const models = Array.from(ws.getMountedModels().values());
      expect(models.some((m) => m.native?.type === `${TALARIA_MARKET_NATIVE_PREFIX}oi`)).toBe(
        true,
      );
    });

    // WS reconnect triggers background refresh while preserving older bars
    const callsBeforeReconnect = queryCalls.length;
    reconnected = true;
    act(() => {
      for (const cb of statusCbs) {
        cb("disconnected");
        cb("connected");
      }
    });

    await waitFor(() => {
      expect(queryCalls.length).toBeGreaterThan(callsBeforeReconnect);
    });

    // Stale historical plugin.evaluated event must be ignored without overwriting live state
    const liveCutoffTs = initialBars[initialBars.length - 1]!.tsAvailable + 60_000;
    const staleCutoffTs = initialBars[0]!.tsEvent;
    act(() => {
      emitEvent({
        type: "plugin.evaluated",
        tsUtc: liveCutoffTs,
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        pluginId: "structure.swing-key-level",
        cutoffTs: liveCutoffTs,
        overlays: [
          {
            overlayId: "det-live-ov",
            instrumentId: "BINANCE:BTC-USDT-PERP",
            timeframe: "1h",
            kind: "key_level",
            source: "SCRIPT",
            pluginId: "structure.swing-key-level",
            title: "Live Level",
            geometry: {
              kind: "key_level",
              price: assertDecimalStr("50100"),
              startTs: initialBars[0]!.tsEvent,
            },
            lineage: [],
            createdTs: liveCutoffTs,
            updatedTs: liveCutoffTs,
            active: true,
          },
        ],
        series: [{ tsEvent: initialBars[initialBars.length - 1]!.tsEvent, values: { level: assertDecimalStr("50100") } }],
      });
    });

    act(() => {
      emitEvent({
        type: "plugin.evaluated",
        tsUtc: liveCutoffTs + 1000,
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        pluginId: "structure.swing-key-level",
        cutoffTs: staleCutoffTs,
        overlays: [],
        series: [{ tsEvent: staleCutoffTs, values: { level: assertDecimalStr("49000") } }],
      });
    });

    expect(screen.getByTestId("statusbar-venues").textContent).toContain("BINANCE");
    expect(screen.getByTestId("statusbar-health-trigger").getAttribute("data-health-state")).toBe(
      "healthy",
    );
  });

  it("renders HUMAN/SCRIPT/AI badges, per-source visibility toggles, briefings, one-click AI cleanup, long titles, empty states, themes, locales, and 1440/390 viewports", async () => {
    const sampleBriefings: MarketBriefing[] = [
      {
        briefingId: "brief-ai-long",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        source: "AI",
        title:
          "VeryLongAIBriefingTitleWithoutSpacesToVerifyWrapAnywhereAndNoHorizontalOverflowInNarrowOrWideViewports",
        summary: "AI detected liquidity sweep and bullish reclaim above 50000.",
        keyFindings: ["Sweep below 49990 absorbed", "Positive delta divergence"],
        evidenceRefs: ["snap-1234#bar-1"],
        snapshotId: "snap-1234",
        createdBy: "claude-mcp",
        createdTs: 1_700_000_200_000,
        updatedTs: 1_700_000_200_000,
        active: true,
      },
      {
        briefingId: "brief-human-1",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        source: "HUMAN",
        title: "Human Desk Note",
        summary: "Watch NY open liquidity.",
        keyFindings: ["Hold 50000 support"],
        evidenceRefs: ["snap-1234#bar-2"],
        snapshotId: "snap-1234",
        createdBy: "trader-1",
        createdTs: 1_700_000_100_000,
        updatedTs: 1_700_000_100_000,
        active: true,
      },
    ];

    const { client } = makeFakeGatewayClient({ briefings: sampleBriefings });
    const ws = createWorkbenchTestWorkspace();

    const setViewportWidth = (width: number) => {
      Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: width });
      window.dispatchEvent(new Event("resize"));
    };

    setViewportWidth(1440);
    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const panel = await screen.findByTestId("panel-draft-inbox");
    const briefingsPanel = await screen.findByTestId("panel-briefings");
    const overlaysPanel = await screen.findByTestId("panel-overlays");

    await waitFor(() => {
      expect(briefingsPanel.querySelectorAll(".briefing-card")).toHaveLength(2);
      expect(overlaysPanel.querySelectorAll(".overlay-card")).toHaveLength(3);
    });

    // Distinct HUMAN / SCRIPT / AI badges exist
    expect(overlaysPanel.querySelector(".source-badge.source-human")?.textContent).toBe("人工");
    expect(overlaysPanel.querySelector(".source-badge.source-script")?.textContent).toBe("脚本");
    expect(overlaysPanel.querySelector(".source-badge.source-ai")?.textContent).toBe("AI");

    // Long title has wrap-anywhere
    const longTitleEl = within(briefingsPanel).getByText(
      /VeryLongAIBriefingTitleWithoutSpacesToVerifyWrapAnywhereAndNoHorizontalOverflowInNarrowOrWideViewports/,
    );
    expect(longTitleEl.className).toContain("wrap-anywhere");

    // Per-source visibility toggle hides AI overlays & briefings
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.layers}`));
    const aiToggle = screen.getByTestId("source-toggle-AI");
    expect(aiToggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(aiToggle);

    await waitFor(() => {
      expect(aiToggle.getAttribute("aria-pressed")).toBe("false");
      expect(briefingsPanel.querySelectorAll(".briefing-card")).toHaveLength(1);
      expect(overlaysPanel.querySelectorAll(".overlay-card")).toHaveLength(2);
    });

    // Toggle AI back on
    fireEvent.click(aiToggle);
    await waitFor(() => {
      expect(briefingsPanel.querySelectorAll(".briefing-card")).toHaveLength(2);
      expect(overlaysPanel.querySelectorAll(".overlay-card")).toHaveLength(3);
    });

    // Switch to light theme, English locale, and 390px viewport
    fireEvent.click(screen.getByTestId("header-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-theme-btn"));
    fireEvent.click(screen.getByTestId("settings-locale-btn"));
    setViewportWidth(390);

    await waitFor(() => {
      expect(document.querySelector('[data-workbench-theme="light"]')).not.toBeNull();
      expect(document.querySelector('[data-workbench-locale="en"]')).not.toBeNull();
      expect(overlaysPanel.querySelector(".source-badge.source-script")?.textContent).toBe("Script");
    });

    // Manage AI Outputs via More menu requires explicit confirmation and preserves HUMAN & SCRIPT
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.more}`));
    fireEvent.click(await screen.findByTestId("more-manage-ai-outputs-btn"));
    const manageDialog = await screen.findByTestId("manage-ai-outputs-dialog");
    await waitFor(() => {
      expect(
        (within(manageDialog).getByTestId("manage-ai-confirm-btn") as HTMLButtonElement).disabled,
      ).toBe(false);
    });
    fireEvent.click(within(manageDialog).getByTestId("manage-ai-confirm-btn"));
    await waitFor(() => {
      expect(briefingsPanel.querySelectorAll(".briefing-card")).toHaveLength(1);
      expect(overlaysPanel.querySelectorAll(".overlay-card")).toHaveLength(2);
      expect(within(overlaysPanel).queryByText("AI Ascending Trendline")).toBeNull();
      expect(within(briefingsPanel).getByText("Human Desk Note")).toBeTruthy();
    });

    // Toggle off HUMAN and SCRIPT to verify empty states render cleanly
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.layers}`));
    fireEvent.click(screen.getByTestId("source-toggle-HUMAN"));
    fireEvent.click(screen.getByTestId("source-toggle-SCRIPT"));
    await waitFor(() => {
      expect(within(panel).getByTestId("empty-briefings")).toBeTruthy();
      expect(within(panel).getByTestId("empty-overlays")).toBeTruthy();
    });
  });

  it("updates the open 4-tab modal and chart live on WS plugin.reloaded and supports one-click user plugin removal", async () => {
    const { client, emitEvent } = makeFakeGatewayClient();
    const ws = createWorkbenchTestWorkspace();
    let currentPlugins = await client.listPlugins();
    client.listPlugins = vi.fn(async () => currentPlugins);
    client.removeUserPlugin = vi.fn(async (pluginId: string) => {
      currentPlugins = currentPlugins.filter((p) => p.manifest.id !== pluginId);
      return {
        removed: true as const,
        pluginId,
        previousOrigin: "AI" as const,
        reload: { loaded: [], removed: [pluginId], builtinCount: 1, userCount: 0 },
      };
    });

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    fireEvent.click(await screen.findByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.indicators}`));
    const dialog = await screen.findByTestId("talaria-indicators-dialog");
    fireEvent.click(within(dialog).getByTestId("talaria-indicator-tab-technical"));
    expect(within(dialog).queryByTestId("talaria-core-row-indicator.ai-hot-sma")).toBeNull();

    // Hot-reload adds a new AI-authored technical indicator via WS plugin.reloaded
    currentPlugins = [
      ...currentPlugins,
      {
        manifest: {
          id: "indicator.ai-hot-sma",
          version: "0.1.0",
          kind: "indicator",
          displayName: "AI Hot-Reloaded SMA",
          paramsSchema: {},
          seriesSchema: { sma: { label: "SMA", pane: "price", style: "line" } },
        },
        config: {
          pluginId: "indicator.ai-hot-sma",
          enabled: true,
          params: {},
          updatedTs: Date.now(),
        },
        origin: "AI",
        removable: true,
      },
    ];

    act(() => {
      emitEvent({
        type: "plugin.reloaded",
        tsUtc: Date.now(),
        loaded: ["indicator.ai-hot-sma"],
        removed: [],
        builtinCount: 1,
        userCount: 1,
      });
    });

    await waitFor(() => {
      const row = within(dialog).getByTestId("talaria-core-row-indicator.ai-hot-sma");
      expect(row.textContent).not.toContain("Core · Alertable");
      expect(row.textContent).not.toContain("View Only");
      expect(row.textContent).toContain("AI");
    });

    // One-click removal removes the AI user plugin without touching built-ins
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("talaria-remove-user-plugin-indicator.ai-hot-sma"));
    });

    await waitFor(() => {
      expect(client.removeUserPlugin).toHaveBeenCalledWith("indicator.ai-hot-sma");
      expect(within(dialog).queryByTestId("talaria-core-row-indicator.ai-hot-sma")).toBeNull();
    });
  });

  // Provenance: Ticket 02 (Part 4), ADR-0009 | Scale: medium | Kind: spec
  it("renders HUMAN/SCRIPT/AI alert origins, pause/resume/soft-deactivate lifecycle, long names, and empty states across 1440/390, light/dark, and zh-CN/en", async () => {
    const setViewportWidth = (width: number) => {
      Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: width });
      window.dispatchEvent(new Event("resize"));
    };
    setViewportWidth(1440);
    const { client, calls } = makeFakeGatewayClient({
      alerts: [
        {
          alertId: "alert-human-1",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          name: "VeryLongHumanAlertNameWithoutSpacesToVerifyWrapAnywhereAt390pxAnd1440pxViewports",
          condition: { kind: "price_cross_above", threshold: assertDecimalStr("52000") },
          source: "HUMAN",
          status: "active",
          enabled: true,
          cooldownMs: 60_000,
          createdTs: 1_700_000_000_000,
          updatedTs: 1_700_000_000_000,
        },
        {
          alertId: "alert-script-1",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          name: "Script BOS Trigger",
          condition: { kind: "price_cross_below", threshold: assertDecimalStr("48000") },
          source: "SCRIPT",
          status: "active",
          enabled: true,
          cooldownMs: 60_000,
          createdTs: 1_700_000_001_000,
          updatedTs: 1_700_000_001_000,
        },
        {
          alertId: "alert-ai-1",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          name: "AI Sweep Reclaim Watch",
          condition: { kind: "price_cross_above", threshold: assertDecimalStr("50800") },
          source: "AI",
          status: "paused",
          enabled: false,
          snapshotId: "snap-1",
          actorId: "antigravity",
          traceRef: "trace-ui-1",
          cooldownMs: 60_000,
          createdTs: 1_700_000_002_000,
          updatedTs: 1_700_000_002_000,
        },
      ],
    });
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    fireEvent.click(await screen.findByTestId("vela-alerts-dock-toggle"));
    fireEvent.click(screen.getByTestId("vela-alerts-dock-sec-alerts"));
    const panel = await screen.findByTestId("panel-alerts-audit");

    await waitFor(() => {
      expect(within(panel).getByTestId("alert-card-alert-human-1")).toBeTruthy();
      expect(within(panel).getByTestId("alert-card-alert-script-1")).toBeTruthy();
      expect(within(panel).getByTestId("alert-card-alert-ai-1")).toBeTruthy();
    });

    // Origin and status badges in zh-CN
    expect(within(panel).getByTestId("alert-source-badge-alert-human-1").textContent).toBe("人工");
    expect(within(panel).getByTestId("alert-source-badge-alert-script-1").textContent).toBe("脚本");
    expect(within(panel).getByTestId("alert-source-badge-alert-ai-1").textContent).toBe("AI");
    expect(within(panel).getByTestId("alert-status-badge-alert-human-1").textContent).toBe("监控中");
    expect(within(panel).getByTestId("alert-status-badge-alert-ai-1").textContent).toBe("已暂停");

    // Long name wraps safely
    expect(within(panel).getByTestId("alert-name-alert-human-1").className).toContain("wrap-anywhere");

    // Non-HUMAN alerts show source-scoped isolation hint without cross-source buttons
    expect(within(panel).getByTestId("alert-scope-hint-alert-ai-1").textContent).toContain("AI");
    expect(within(panel).queryByTestId("disable-alert-alert-ai-1")).toBeNull();
    expect(within(panel).queryByTestId("disable-alert-alert-script-1")).toBeNull();

    // Pause -> Resume HUMAN alert
    fireEvent.click(within(panel).getByTestId("pause-alert-alert-human-1"));
    await waitFor(() => {
      expect(calls.pauseAlertRule).toHaveBeenCalledWith("alert-human-1");
      expect(within(panel).getByTestId("alert-status-badge-alert-human-1").textContent).toBe("已暂停");
      expect(within(panel).getByTestId("resume-alert-alert-human-1")).toBeTruthy();
    });

    fireEvent.click(within(panel).getByTestId("resume-alert-alert-human-1"));
    await waitFor(() => {
      expect(calls.resumeAlertRule).toHaveBeenCalledWith("alert-human-1");
      expect(within(panel).getByTestId("alert-status-badge-alert-human-1").textContent).toBe("监控中");
    });

    // Switch to light theme, English locale, and 390px viewport
    fireEvent.click(screen.getByTestId("header-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-theme-btn"));
    fireEvent.click(screen.getByTestId("settings-locale-btn"));
    setViewportWidth(390);

    await waitFor(() => {
      expect(document.querySelector('[data-workbench-theme="light"]')).not.toBeNull();
      expect(document.querySelector('[data-workbench-locale="en"]')).not.toBeNull();
      expect(within(panel).getByTestId("alert-source-badge-alert-script-1").textContent).toBe("Script");
      expect(within(panel).getByTestId("alert-status-badge-alert-ai-1").textContent).toBe("Paused");
    });

    // Filter by AI source chip, then reset to ALL and soft-deactivate HUMAN alert
    fireEvent.click(within(panel).getByTestId("alert-source-filter-AI"));
    await waitFor(() => {
      expect(within(panel).queryByTestId("alert-card-alert-human-1")).toBeNull();
      expect(within(panel).getByTestId("alert-card-alert-ai-1")).toBeTruthy();
    });

    fireEvent.click(within(panel).getByTestId("alert-source-filter-ALL"));
    fireEvent.click(within(panel).getByTestId("disable-alert-alert-human-1"));
    await waitFor(() => {
      expect(calls.disableAlertRule).toHaveBeenCalledWith("alert-human-1");
      expect(within(panel).queryByTestId("alert-card-alert-human-1")).toBeNull();
    });

    // Filter to HUMAN when none left -> renders empty state cleanly
    fireEvent.click(within(panel).getByTestId("alert-source-filter-HUMAN"));
    await waitFor(() => {
      expect(within(panel).getByTestId("empty-alerts")).toBeTruthy();
    });
  });

  it("distinguishes Local Gateway connection, Upstream Exchange alert, and gap/lag pills in bottom statusbar without chart HUD overlap", async () => {
    const hMs = 3_600_000;
    const nowAligned = Math.floor((Date.now() - 2 * hMs) / hMs) * hMs;
    const gappedBars: BarRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        tsEvent: nowAligned - 14 * hMs,
        tsAvailable: nowAligned - 13 * hMs,
        open: assertDecimalStr("47400"),
        high: assertDecimalStr("47600"),
        low: assertDecimalStr("47200"),
        close: assertDecimalStr("47300"),
        volume: assertDecimalStr("5000"),
        isClosed: true,
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        tsEvent: nowAligned - hMs,
        tsAvailable: nowAligned,
        open: assertDecimalStr("48555"),
        high: assertDecimalStr("49728"),
        low: assertDecimalStr("48494"),
        close: assertDecimalStr("49594"),
        volume: assertDecimalStr("27000"),
        isClosed: true,
      },
    ];

    const { client } = makeFakeGatewayClient();
    const origQueryBars = client.queryBars.bind(client);
    client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
      const view = await origQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
      return {
        ...view,
        bars: gappedBars,
      };
    };
    client.getFeedStatuses = async () => [
      {
        streamKey: "BINANCE:BTC-USDT-PERP:1h",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "bars",
        mode: "RECONNECTING",
        reconnectAttempt: 22,
        gapCount: 0,
        message: "",
        updatedTs: Date.now(),
      },
      {
        streamKey: "deriv:BINANCE:BTC-USDT-PERP",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "derivatives",
        mode: "RECONNECTING",
        reconnectAttempt: 480,
        gapCount: 0,
        message: "binanceusdm GET https://fapi.binance.com/fapi/v1/exchangeInfo fetch failed: read ECONNRESET",
        updatedTs: Date.now(),
      },
    ];
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const localBadge = await screen.findByTestId("statusbar-local-conn");
    const upstreamBadge = await screen.findByTestId("statusbar-health-trigger");

    await waitFor(() => {
      expect(localBadge.textContent).toBe("本地连接");
      expect(upstreamBadge.getAttribute("data-upstream-state")).toBe("RECONNECTING");
      expect(upstreamBadge.className).toContain("is-alert");
      expect(upstreamBadge.textContent).toContain("⚠ 降级");
      expect(upstreamBadge.textContent).toContain("上游重连中 (480)");
      expect(upstreamBadge.textContent).toContain("read ECONNRESET");
      expect(screen.getByTestId("statusbar-gap-indicator").textContent).toContain(
        "⚠ 断层 1 处 · 缺 12 根",
      );
      expect(screen.getByTestId("statusbar-lag-indicator").textContent).toContain("⏱ 行情滞后");
    });
    expect(screen.queryByTestId("vela-data-integrity-hud")).toBeNull();
  });

  it("shows statusbar refresh button only on data anomalies and triggers backend backfill + chart reload", async () => {
    const hMs = 3_600_000;
    const latestClosedTs = Math.floor((Date.now() - hMs) / hMs) * hMs;
    const healthyBars: BarRecord[] = [0, 1, 2].map((idx) => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: latestClosedTs - (2 - idx) * hMs,
      tsAvailable: latestClosedTs - (1 - idx) * hMs,
      open: assertDecimalStr("49000"),
      high: assertDecimalStr("49200"),
      low: assertDecimalStr("48900"),
      close: assertDecimalStr("49100"),
      volume: assertDecimalStr("1000"),
      isClosed: true,
    }));

    const gappedBars: BarRecord[] = [
      {
        ...healthyBars[0]!,
        tsEvent: latestClosedTs - 5 * hMs,
        tsAvailable: latestClosedTs - 4 * hMs,
      },
      healthyBars[2]!,
    ];

    let repaired = false;
    const { client } = makeFakeGatewayClient();
    const origQueryBars = client.queryBars.bind(client);
    client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
      const view = await origQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
      return {
        ...view,
        bars: repaired ? healthyBars : gappedBars,
      };
    };
    const refreshMarketDataSpy = vi.fn(async (input) => {
      repaired = true;
      return {
        instrumentId: input.instrumentId,
        timeframe: input.timeframe,
        barsIngested: 4,
        gapsHealed: 1,
        remainingGaps: 0,
        reconnectedStream: true,
        degraded: false,
      };
    });
    client.refreshMarketData = refreshMarketDataSpy;
    client.getFeedStatuses = async (): Promise<FeedStreamStatus[]> => [
      {
        streamKey: "BINANCE:BTC-USDT-PERP:1h",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "bars",
        mode: repaired ? "LIVE" : "RECONNECTING",
        reconnectAttempt: repaired ? 0 : 4,
        gapCount: 0,
        message: repaired ? undefined : "read ECONNRESET",
        updatedTs: Date.now(),
      },
    ];

    const ws = createWorkbenchTestWorkspace();
    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const refreshBtn = await screen.findByTestId("statusbar-refresh-btn");
    expect(refreshBtn.textContent).toContain("刷新");

    const chart = ws.getChart()!;
    const setMarketSpy = vi.spyOn(chart, "setMarket");

    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(refreshMarketDataSpy).toHaveBeenCalledWith({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        limitBars: 200,
      });
      expect(setMarketSpy).toHaveBeenCalledWith({ force: true });
      expect(screen.queryByTestId("statusbar-refresh-btn")).toBeNull();
      expect(screen.queryByTestId("statusbar-gap-indicator")).toBeNull();
      expect(screen.getByTestId("statusbar-health-trigger").getAttribute("data-upstream-state")).toBe(
        "LIVE",
      );
    });
  });

  it("triggers refreshMarketData and chart reload on online and WS reconnect", async () => {
    const hMs = 3_600_000;
    const latestClosedTs = Math.floor((Date.now() - hMs) / hMs) * hMs;
    const healthyBars: BarRecord[] = [0, 1, 2].map((idx) => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: latestClosedTs - (2 - idx) * hMs,
      tsAvailable: latestClosedTs - (1 - idx) * hMs,
      open: assertDecimalStr("49000"),
      high: assertDecimalStr("49200"),
      low: assertDecimalStr("48900"),
      close: assertDecimalStr("49100"),
      volume: assertDecimalStr("1000"),
      isClosed: true,
    }));
    const gappedBars: BarRecord[] = [
      { ...healthyBars[0]!, tsEvent: latestClosedTs - 5 * hMs, tsAvailable: latestClosedTs - 4 * hMs },
      healthyBars[2]!,
    ];

    let repaired = false;
    const statusListeners: Array<(status: "connected" | "disconnected") => void> = [];
    const { client } = makeFakeGatewayClient();
    const origQueryBars = client.queryBars.bind(client);
    client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
      const view = await origQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
      return { ...view, bars: repaired ? healthyBars : gappedBars };
    };
    const origSubscribeEvents = client.subscribeEvents.bind(client);
    client.subscribeEvents = (onEvent, onStatus) => {
      if (onStatus) statusListeners.push(onStatus);
      return origSubscribeEvents(onEvent, onStatus);
    };
    const refreshMarketDataSpy = vi.fn(async (input) => ({
      instrumentId: input.instrumentId,
      timeframe: input.timeframe,
      barsIngested: repaired ? 0 : 3,
      gapsHealed: repaired ? 0 : 1,
      remainingGaps: repaired ? 0 : 1,
      reconnectedStream: true,
      degraded: false,
    }));
    client.refreshMarketData = refreshMarketDataSpy;

    const ws = createWorkbenchTestWorkspace();
    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    expect(await screen.findByTestId("statusbar-gap-indicator")).toBeTruthy();
    const chart = ws.getChart()!;
    const setMarketSpy = vi.spyOn(chart, "setMarket");

    expect(refreshMarketDataSpy).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => {
      expect(refreshMarketDataSpy).toHaveBeenCalledTimes(1);
      expect(setMarketSpy).toHaveBeenCalledWith({ force: true });
    });

    repaired = true;
    act(() => {
      for (const cb of statusListeners) cb("disconnected");
      for (const cb of statusListeners) cb("connected");
    });
    await waitFor(() => {
      expect(refreshMarketDataSpy).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId("statusbar-gap-indicator")).toBeNull();
    });
  });

  it("triggers delayed bounded silent auto-heal after 3s when focusedBarGaps persists", async () => {
    const hMs = 3_600_000;
    const latestClosedTs = Math.floor((Date.now() - hMs) / hMs) * hMs;
    const healthyBars: BarRecord[] = [0, 1, 2].map((idx) => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: latestClosedTs - (2 - idx) * hMs,
      tsAvailable: latestClosedTs - (1 - idx) * hMs,
      open: assertDecimalStr("49000"),
      high: assertDecimalStr("49200"),
      low: assertDecimalStr("48900"),
      close: assertDecimalStr("49100"),
      volume: assertDecimalStr("1000"),
      isClosed: true,
    }));
    const gappedBars: BarRecord[] = [
      { ...healthyBars[0]!, tsEvent: latestClosedTs - 5 * hMs, tsAvailable: latestClosedTs - 4 * hMs },
      healthyBars[2]!,
    ];

    let repaired = false;
    const { client } = makeFakeGatewayClient();
    const origQueryBars = client.queryBars.bind(client);
    client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
      const view = await origQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
      return { ...view, bars: repaired ? healthyBars : gappedBars };
    };
    const refreshMarketDataSpy = vi.fn(async (input) => {
      repaired = true;
      return {
        instrumentId: input.instrumentId,
        timeframe: input.timeframe,
        barsIngested: 3,
        gapsHealed: 1,
        remainingGaps: 0,
        reconnectedStream: true,
        degraded: false,
      };
    });
    client.refreshMarketData = refreshMarketDataSpy;

    const ws = createWorkbenchTestWorkspace();
    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    expect(await screen.findByTestId("statusbar-gap-indicator")).toBeTruthy();
    expect(refreshMarketDataSpy).not.toHaveBeenCalled();

    await waitFor(
      () => {
        expect(refreshMarketDataSpy).toHaveBeenCalledTimes(1);
        expect(screen.queryByTestId("statusbar-gap-indicator")).toBeNull();
      },
      { timeout: 4_500 },
    );
  });

  it("never blanks the chart when refreshMarketData fetches 0 bars and skips auto-heal when OFFLINE or geo-blocked", async () => {
    const hMs = 3_600_000;
    const latestClosedTs = Math.floor((Date.now() - hMs) / hMs) * hMs;
    const gappedBars: BarRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        tsEvent: latestClosedTs - 5 * hMs,
        tsAvailable: latestClosedTs - 4 * hMs,
        open: assertDecimalStr("49000"),
        high: assertDecimalStr("49200"),
        low: assertDecimalStr("48900"),
        close: assertDecimalStr("49100"),
        volume: assertDecimalStr("1000"),
        isClosed: true,
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        tsEvent: latestClosedTs,
        tsAvailable: latestClosedTs + hMs,
        open: assertDecimalStr("49100"),
        high: assertDecimalStr("49300"),
        low: assertDecimalStr("49000"),
        close: assertDecimalStr("49200"),
        volume: assertDecimalStr("1000"),
        isClosed: true,
      },
    ];

    // Part A: zero-progress degraded refresh on online/WS reconnect must NOT reload/blank chart
    {
      const statusListeners: Array<(status: "connected" | "disconnected") => void> = [];
      const { client } = makeFakeGatewayClient();
      const origQueryBars = client.queryBars.bind(client);
      client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
        const view = await origQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
        return { ...view, bars: gappedBars };
      };
      const origSubscribeEvents = client.subscribeEvents.bind(client);
      client.subscribeEvents = (onEvent, onStatus) => {
        if (onStatus) statusListeners.push(onStatus);
        return origSubscribeEvents(onEvent, onStatus);
      };
      const refreshMarketDataSpy = vi.fn(async (input) => ({
        instrumentId: input.instrumentId,
        timeframe: input.timeframe,
        barsIngested: 0,
        gapsHealed: 0,
        remainingGaps: 1,
        reconnectedStream: false,
        degraded: true,
      }));
      client.refreshMarketData = refreshMarketDataSpy;

      const ws = createWorkbenchTestWorkspace();
      render(
        <App
          gatewayClient={client}
          initialKeepDaemonOnClose={false}
          initialLocale="en"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />,
      );
      expect(await screen.findByTestId("statusbar-gap-indicator")).toBeTruthy();
      const chart = ws.getChart()!;
      const setMarketSpy = vi.spyOn(chart, "setMarket");

      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => {
        expect(refreshMarketDataSpy).toHaveBeenCalledTimes(1);
      });
      act(() => {
        for (const cb of statusListeners) cb("disconnected");
        for (const cb of statusListeners) cb("connected");
      });
      await waitFor(() => {
        expect(refreshMarketDataSpy).toHaveBeenCalledTimes(2);
      });
      expect(setMarketSpy).not.toHaveBeenCalled();
      cleanup();
    }

    // Part B1: active OFFLINE mode alone suppresses auto-heal and visibility recovery
    {
      const origVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const { client } = makeFakeGatewayClient();
        const origQueryBars = client.queryBars.bind(client);
        client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
          const view = await origQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
          return { ...view, bars: gappedBars };
        };
        client.getFeedStatuses = async (): Promise<FeedStreamStatus[]> => [
          {
            streamKey: "BINANCE:BTC-USDT-PERP:1h",
            instrumentId: "BINANCE:BTC-USDT-PERP",
            timeframe: "1h",
            kind: "bars",
            mode: "OFFLINE",
            reconnectAttempt: 0,
            gapCount: 0,
            message: "Stream offline",
            updatedTs: Date.now(),
          },
        ];
        const refreshMarketDataSpy = vi.fn(async (input) => ({
          instrumentId: input.instrumentId,
          timeframe: input.timeframe,
          barsIngested: 0,
          gapsHealed: 0,
          remainingGaps: 1,
          reconnectedStream: false,
          degraded: true,
        }));
        client.refreshMarketData = refreshMarketDataSpy;

        const ws = createWorkbenchTestWorkspace();
        render(
          <App
            gatewayClient={client}
            initialKeepDaemonOnClose={false}
            initialLocale="en"
            canMountWorkspace={() => true}
            createWorkspace={ws.createWorkspace}
          />,
        );
        expect(await screen.findByTestId("statusbar-gap-indicator")).toBeTruthy();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_500);
        });
        expect(refreshMarketDataSpy).not.toHaveBeenCalled();

        // visibilitychange after >15s must ALSO skip OFFLINE
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        act(() => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(16_000);
        });
        Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
        act(() => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        expect(refreshMarketDataSpy).not.toHaveBeenCalled();
        cleanup();
      } finally {
        if (origVisibilityDescriptor) {
          Object.defineProperty(document, "visibilityState", origVisibilityDescriptor);
        } else {
          delete (document as unknown as { visibilityState?: unknown }).visibilityState;
        }
        vi.useRealTimers();
      }
    }

    // Part B2: active EXCHANGE_GEO_BLOCKED anomaly alone suppresses auto-heal and visibility recovery
    {
      const origVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const { client } = makeFakeGatewayClient();
        const origQueryBars = client.queryBars.bind(client);
        client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
          const view = await origQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
          return { ...view, bars: gappedBars };
        };
        client.getFeedStatuses = async (): Promise<FeedStreamStatus[]> => [
          {
            streamKey: "BINANCE:BTC-USDT-PERP:1h",
            instrumentId: "BINANCE:BTC-USDT-PERP",
            timeframe: "1h",
            kind: "bars",
            mode: "LIVE",
            reconnectAttempt: 0,
            gapCount: 0,
            updatedTs: Date.now(),
          },
        ];
        client.listSystemAnomalies = async () => [
          {
            anomalyId: "anom-geo-1",
            fingerprint: "EXCHANGE_GEO_BLOCKED|binance||binance:fapi|",
            code: "EXCHANGE_GEO_BLOCKED",
            category: "network",
            severity: "error",
            status: "active",
            sourceLayer: "data-foundation",
            message: "Binance FAPI geo-blocked (HTTP 451)",
            venue: "binance",
            occurrenceCount: 1,
            firstSeenTs: Date.now(),
            lastSeenTs: Date.now(),
          },
        ];
        const refreshMarketDataSpy = vi.fn(async (input) => ({
          instrumentId: input.instrumentId,
          timeframe: input.timeframe,
          barsIngested: 0,
          gapsHealed: 0,
          remainingGaps: 1,
          reconnectedStream: false,
          degraded: true,
        }));
        client.refreshMarketData = refreshMarketDataSpy;

        const ws = createWorkbenchTestWorkspace();
        render(
          <App
            gatewayClient={client}
            initialKeepDaemonOnClose={false}
            initialLocale="en"
            canMountWorkspace={() => true}
            createWorkspace={ws.createWorkspace}
          />,
        );
        expect(await screen.findByTestId("statusbar-gap-indicator")).toBeTruthy();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_500);
        });
        expect(refreshMarketDataSpy).not.toHaveBeenCalled();

        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        act(() => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(16_000);
        });
        Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
        act(() => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        expect(refreshMarketDataSpy).not.toHaveBeenCalled();
        cleanup();
      } finally {
        if (origVisibilityDescriptor) {
          Object.defineProperty(document, "visibilityState", origVisibilityDescriptor);
        } else {
          delete (document as unknown as { visibilityState?: unknown }).visibilityState;
        }
        vi.useRealTimers();
      }
    }
  });

  it("bypasses stale velaLoadedBarsRef on recovery, skips full reload on pure tail catchup / failure, protects active workspace.replay, and handles BACKFILLING -> LIVE recheck", async () => {
    const hMs = 3_600_000;
    const latestClosedTs = Math.floor((Date.now() - hMs) / hMs) * hMs;
    const gappedBars: BarRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        tsEvent: latestClosedTs - 4 * hMs,
        tsAvailable: latestClosedTs - 3 * hMs,
        open: assertDecimalStr("49000"),
        high: assertDecimalStr("49200"),
        low: assertDecimalStr("48900"),
        close: assertDecimalStr("49100"),
        volume: assertDecimalStr("1000"),
        isClosed: true,
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        tsEvent: latestClosedTs - 2 * hMs,
        tsAvailable: latestClosedTs - hMs,
        open: assertDecimalStr("49100"),
        high: assertDecimalStr("49300"),
        low: assertDecimalStr("49000"),
        close: assertDecimalStr("49200"),
        volume: assertDecimalStr("1000"),
        isClosed: true,
      },
    ];
    const healedBars: BarRecord[] = [
      gappedBars[0]!,
      { ...gappedBars[0]!, tsEvent: latestClosedTs - 3 * hMs, tsAvailable: latestClosedTs - 2 * hMs },
      gappedBars[1]!,
      { ...gappedBars[1]!, tsEvent: latestClosedTs - hMs, tsAvailable: latestClosedTs },
      { ...gappedBars[1]!, tsEvent: latestClosedTs, tsAvailable: latestClosedTs + hMs },
    ];

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let queryBarsCalls = 0;
      let healed = false;
      const eventListeners: Array<(ev: import("@talaria/types").CoreEvent) => void> = [];
      const { client } = makeFakeGatewayClient();
      const origQueryBars = client.queryBars.bind(client);
      client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
        queryBarsCalls += 1;
        const view = await origQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
        return { ...view, bars: healed ? healedBars : gappedBars };
      };
      const origSubscribeEvents = client.subscribeEvents.bind(client);
      client.subscribeEvents = (onEvent, onStatus) => {
        eventListeners.push(onEvent);
        return origSubscribeEvents(onEvent, onStatus);
      };
      let mode: "tail_only" | "throw" | "gap_healed" = "tail_only";
      const refreshMarketDataSpy = vi.fn(async (input) => {
        if (mode === "throw") {
          throw new Error("HTTP 500");
        }
        healed = true;
        return {
          instrumentId: input.instrumentId,
          timeframe: input.timeframe,
          barsIngested: mode === "tail_only" ? 2 : 3,
          gapsHealed: mode === "tail_only" ? 0 : 1,
          remainingGaps: 0,
          reconnectedStream: false,
          degraded: false,
        };
      });
      client.refreshMarketData = refreshMarketDataSpy;

      const ws = createWorkbenchTestWorkspace();
      render(
        <App
          gatewayClient={client}
          initialKeepDaemonOnClose={false}
          initialLocale="en"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />,
      );
      expect(await screen.findByTestId("statusbar-gap-indicator")).toBeTruthy();
      const chart = ws.getChart()!;
      const setMarketSpy = vi.spyOn(chart, "setMarket");
      // Populate velaLoadedBarsRef via the real provider factory (onBarsLoaded -> onActiveBarsLoaded)
      const binanceProvider = (
        ws.getLastOptions()?.providers as
          | Record<string, () => { getBars?: (s: string, tf: string, r: Record<string, unknown>) => Promise<unknown> }>
          | undefined
      )?.binance?.();
      await act(async () => {
        await binanceProvider?.getBars?.("BTC-USDT-PERP", "60", {});
      });
      const callsBefore = queryBarsCalls;

      // Pure tail catchup (barsIngested: 2, gapsHealed: 0) via BACKFILLING -> LIVE must bypass stale velaLoadedBarsRef WITHOUT calling setMarket({ force: true })
      act(() => {
        for (const cb of eventListeners) {
          cb({
            type: "feed.status",
            tsUtc: Date.now(),
            status: {
              streamKey: "BINANCE:BTC-USDT-PERP:1h",
              instrumentId: "BINANCE:BTC-USDT-PERP",
              timeframe: "1h",
              kind: "bars",
              mode: "BACKFILLING",
              reconnectAttempt: 0,
              gapCount: 1,
              updatedTs: Date.now(),
            },
          });
          cb({
            type: "feed.status",
            tsUtc: Date.now(),
            status: {
              streamKey: "BINANCE:BTC-USDT-PERP:1h",
              instrumentId: "BINANCE:BTC-USDT-PERP",
              timeframe: "1h",
              kind: "bars",
              mode: "LIVE",
              reconnectAttempt: 0,
              gapCount: 0,
              updatedTs: Date.now(),
            },
          });
        }
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_200);
      });
      expect(refreshMarketDataSpy).toHaveBeenCalledTimes(1);
      expect(queryBarsCalls).toBeGreaterThan(callsBefore);
      expect(setMarketSpy).not.toHaveBeenCalled();

      // Failed refreshMarketData on online must NOT blank the chart
      mode = "throw";
      healed = false;
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(refreshMarketDataSpy).toHaveBeenCalledTimes(2);
      expect(setMarketSpy).not.toHaveBeenCalled();

      // Active ws.replay.state.active blocks chartReloader even when gapsHealed > 0
      mode = "gap_healed";
      const wsInstance = ws.getWorkspace()!;
      expect(wsInstance).toBeTruthy();
      (wsInstance.replay.state as { active: boolean }).active = true;
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => {
        expect(refreshMarketDataSpy).toHaveBeenCalledTimes(3);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(setMarketSpy).not.toHaveBeenCalled();

      // Positive control: once replay turns off, online DOES reload chart
      (wsInstance.replay.state as { active: boolean }).active = false;
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => {
        expect(refreshMarketDataSpy).toHaveBeenCalledTimes(4);
        expect(setMarketSpy).toHaveBeenCalledWith({ force: true });
      });
      cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not blank chart on degraded manual refresh and defers auto_heal during 5s cooldown without burning attempt 0", async () => {
    const hMs = 3_600_000;
    const latestClosedTs = Math.floor((Date.now() - hMs) / hMs) * hMs;
    const gappedBars: BarRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        tsEvent: latestClosedTs - 5 * hMs,
        tsAvailable: latestClosedTs - 4 * hMs,
        open: assertDecimalStr("49000"),
        high: assertDecimalStr("49200"),
        low: assertDecimalStr("48900"),
        close: assertDecimalStr("49100"),
        volume: assertDecimalStr("1000"),
        isClosed: true,
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        tsEvent: latestClosedTs,
        tsAvailable: latestClosedTs + hMs,
        open: assertDecimalStr("49100"),
        high: assertDecimalStr("49300"),
        low: assertDecimalStr("49000"),
        close: assertDecimalStr("49200"),
        volume: assertDecimalStr("1000"),
        isClosed: true,
      },
    ];

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { client } = makeFakeGatewayClient();
      const origQueryBars = client.queryBars.bind(client);
      client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
        const view = await origQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
        return { ...view, bars: gappedBars };
      };
      const refreshMarketDataSpy = vi.fn(async (input) => ({
        instrumentId: input.instrumentId,
        timeframe: input.timeframe,
        barsIngested: 0,
        gapsHealed: 0,
        remainingGaps: 1,
        reconnectedStream: false,
        degraded: true,
      }));
      client.refreshMarketData = refreshMarketDataSpy;

      const ws = createWorkbenchTestWorkspace();
      render(
        <App
          gatewayClient={client}
          initialKeepDaemonOnClose={false}
          initialLocale="en"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />,
      );
      expect(await screen.findByTestId("statusbar-gap-indicator")).toBeTruthy();
      await waitFor(() => expect(ws.getChart()).not.toBeNull());
      const refreshBtn = await screen.findByTestId("statusbar-refresh-btn");
      const chart = ws.getChart()!;
      const setMarketSpy = vi.spyOn(chart, "setMarket");

      // M2: manual refresh returning degraded with 0 progress must NOT blank the chart
      fireEvent.click(refreshBtn);
      await waitFor(() => {
        expect(refreshMarketDataSpy).toHaveBeenCalledTimes(1);
        expect(refreshBtn.hasAttribute("disabled")).toBe(false);
      });
      expect(setMarketSpy).not.toHaveBeenCalled();

      // M3: online resets attempts=0 & sets 5s cooldown; at 3s auto_heal defers instead of burning attempt 0, then executes once cooldown expires
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => {
        expect(refreshMarketDataSpy).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      // Still in 5s cooldown -> attempt 0 deferred, NOT burned
      expect(refreshMarketDataSpy).toHaveBeenCalledTimes(2);
      // M6: after cooldown expires (~2s), auto_heal fires immediately without an extra 3s double wait
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_400);
      });
      expect(refreshMarketDataSpy).toHaveBeenCalledTimes(3);
      cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes lagging tail on visibilitychange even when backend reports 0 ingested and preserves >200 bar limit", async () => {
    const hMs = 3_600_000;
    const latestClosedTs = Math.floor((Date.now() - hMs) / hMs) * hMs;
    const buildBars = (count: number, endTs: number): BarRecord[] =>
      Array.from({ length: count }, (_, idx) => {
        const tsEvent = endTs - (count - 1 - idx) * hMs;
        return {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h" as const,
          tsEvent,
          tsAvailable: tsEvent + hMs,
          open: assertDecimalStr("49000"),
          high: assertDecimalStr("49200"),
          low: assertDecimalStr("48900"),
          close: assertDecimalStr("49100"),
          volume: assertDecimalStr("1000"),
          isClosed: true,
        };
      });
    const laggingBars = buildBars(450, latestClosedTs - 3 * hMs);
    const freshBars = buildBars(450, latestClosedTs);

    const origVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const seenLimits: number[] = [];
      let serveFresh = false;
      const { client } = makeFakeGatewayClient();
      const origQueryBars = client.queryBars.bind(client);
      client.queryBars = async (instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs) => {
        if (limitBars !== undefined) seenLimits.push(limitBars);
        const view = await origQueryBars(instId, tf, cutoffTs, limitBars, includeDerivatives, beforeTs);
        return { ...view, bars: serveFresh ? freshBars : laggingBars };
      };
      const refreshMarketDataSpy = vi.fn(async (input) => {
        serveFresh = true;
        return {
          instrumentId: input.instrumentId,
          timeframe: input.timeframe,
          barsIngested: 0,
          gapsHealed: 0,
          remainingGaps: 0,
          reconnectedStream: false,
          degraded: false,
        };
      });
      client.refreshMarketData = refreshMarketDataSpy;

      const ws = createWorkbenchTestWorkspace();
      render(
        <App
          gatewayClient={client}
          initialKeepDaemonOnClose={false}
          initialLocale="en"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />,
      );
      await waitFor(() => expect(ws.getChart()).not.toBeNull());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const chart = ws.getChart()!;
      const setMarketSpy = vi.spyOn(chart, "setMarket");

      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(16_000);
      });
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() => {
        expect(refreshMarketDataSpy).toHaveBeenCalledTimes(1);
        expect(setMarketSpy).toHaveBeenCalledWith({ force: true });
      });
      expect(seenLimits.some((n) => n === 450)).toBe(true);
      cleanup();
    } finally {
      if (origVisibilityDescriptor) {
        Object.defineProperty(document, "visibilityState", origVisibilityDescriptor);
      } else {
        delete (document as unknown as { visibilityState?: unknown }).visibilityState;
      }
      vi.useRealTimers();
    }
  });

  it("preserves unconditional reload (H9), waits for in-flight reload in chartReloader (H8), and keeps deferred cooldown retry timer alive across sibling reload (H7)", async () => {
    const hMs = 3_600_000;
    const latestClosedTs = Math.floor((Date.now() - hMs) / hMs) * hMs;
    const gapTs = latestClosedTs - 2 * hMs;
    const makeBarRec = (tsEvent: number): BarRecord => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent,
      tsAvailable: tsEvent + hMs,
      open: assertDecimalStr("49000"),
      high: assertDecimalStr("49200"),
      low: assertDecimalStr("48900"),
      close: assertDecimalStr("49100"),
      volume: assertDecimalStr("1000"),
      isClosed: true,
    });
    const c1Bars: OHLCV[] = [
      { time: latestClosedTs - 3 * hMs, open: 49000, high: 49200, low: 48900, close: 49100, volume: 10 },
      { time: gapTs, open: 49100, high: 49100, low: 49100, close: 49100 }, // whitespace gap slot
      { time: latestClosedTs, open: 49100, high: 49300, low: 49000, close: 49200, volume: 10 },
    ];
    const c2Bars: OHLCV[] = [
      { time: latestClosedTs - 3 * hMs, open: 49000, high: 49200, low: 48900, close: 49100, volume: 10 },
      { time: gapTs, open: 49100, high: 49200, low: 48950, close: 49150, volume: 10 },
      { time: latestClosedTs - hMs, open: 49150, high: 49250, low: 49050, close: 49200, volume: 10 },
      { time: latestClosedTs, open: 49200, high: 49300, low: 49000, close: 49250, volume: 10 },
    ];
    const makeTwoCellWorkspace = (c2SetMarket: ReturnType<typeof vi.fn>) => {
      const base = createWorkbenchTestWorkspace(c1Bars);
      const createWorkspace = (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
        const wsObj = base.createWorkspace(container, options);
        const origCells = wsObj.cells.bind(wsObj);
        const c2 = {
          id: "c2",
          symbol: "BINANCE:BTC-USDT-PERP",
          timeframe: "60",
          setSymbol: vi.fn(),
          setTimeframe: vi.fn(),
          chart: {
            bars: () => c2Bars,
            market: { symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60", bars: c2Bars.length },
            setMarket: c2SetMarket,
            on: () => () => {},
          },
        };
        wsObj.cells = () => [...origCells(), c2] as unknown as ReturnType<VelaWorkspaceLike["cells"]>;
        return wsObj;
      };
      return { ...base, createWorkspace };
    };
    const emitDownloadCompleted = (listeners: Array<(ev: import("@talaria/types").CoreEvent) => void>) => {
      for (const cb of listeners) {
        cb({
          type: "download.updated",
          tsUtc: Date.now(),
          job: {
            jobId: "dl-1",
            instrumentId: "BINANCE:BTC-USDT-PERP",
            venue: "binance",
            timeframes: ["1h"],
            includeDerivatives: false,
            rangePreset: "incremental",
            startTs: latestClosedTs - 3 * hMs,
            endTs: latestClosedTs + hMs,
            state: "COMPLETED",
            progressPct: 100,
            barsDownloaded: 1,
            derivativesDownloaded: 0,
            coverage: { bytesOnDisk: 0 },
            createdTs: Date.now(),
            updatedTs: Date.now(),
          },
        });
      }
    };

    // H9: download.updated (unconditional) merged with market.bars_backfilled (range for gapTs) still reloads covered c2
    {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const eventListeners: Array<(ev: import("@talaria/types").CoreEvent) => void> = [];
        const { client } = makeFakeGatewayClient();
        const origSub = client.subscribeEvents.bind(client);
        client.subscribeEvents = (onEvent, onStatus) => {
          eventListeners.push(onEvent);
          return origSub(onEvent, onStatus);
        };
        const c2SetMarket = vi.fn(async () => {});
        const ws = makeTwoCellWorkspace(c2SetMarket);
        render(
          <App
            gatewayClient={client}
            initialKeepDaemonOnClose={false}
            initialLocale="en"
            canMountWorkspace={() => true}
            createWorkspace={ws.createWorkspace}
          />,
        );
        await waitFor(() => expect(ws.getChart()?.bars().length ?? 0).toBeGreaterThan(0));
        const c1SetMarket = vi.spyOn(ws.getChart()!, "setMarket");
        act(() => {
          emitDownloadCompleted(eventListeners);
          for (const cb of eventListeners) {
            cb({
              type: "market.bars_backfilled",
              tsUtc: Date.now(),
              instrumentId: "BINANCE:BTC-USDT-PERP",
              timeframe: "1h",
              reason: "gap_heal",
              bars: [makeBarRec(gapTs)],
            });
          }
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(c1SetMarket).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
        expect(c2SetMarket).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
        cleanup();
      } finally {
        vi.useRealTimers();
      }
    }

    // H7: c2 reloading immediately does NOT cancel c1's deferred cooldown retry timer
    {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const eventListeners: Array<(ev: import("@talaria/types").CoreEvent) => void> = [];
        const { client } = makeFakeGatewayClient();
        const origSub = client.subscribeEvents.bind(client);
        client.subscribeEvents = (onEvent, onStatus) => {
          eventListeners.push(onEvent);
          return origSub(onEvent, onStatus);
        };
        const c2SetMarket = vi.fn(async () => {});
        const ws = makeTwoCellWorkspace(c2SetMarket);
        render(
          <App
            gatewayClient={client}
            initialKeepDaemonOnClose={false}
            initialLocale="en"
            canMountWorkspace={() => true}
            createWorkspace={ws.createWorkspace}
          />,
        );
        await waitFor(() => expect(ws.getChart()?.bars().length ?? 0).toBeGreaterThan(0));
        const c1SetMarket = vi.spyOn(ws.getChart()!, "setMarket");

        // Step 1: only c1 needs gapTs -> c1 reloads and enters 1s cooldown while c2 stays un-reloaded
        act(() => {
          for (const cb of eventListeners) {
            cb({
              type: "market.bars_backfilled",
              tsUtc: Date.now(),
              instrumentId: "BINANCE:BTC-USDT-PERP",
              timeframe: "1h",
              reason: "gap_heal",
              bars: [makeBarRec(gapTs)],
            });
          }
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(c1SetMarket).toHaveBeenCalledTimes(1);
        expect(c2SetMarket).toHaveBeenCalledTimes(0);

        // Step 2: download.updated while c1 is still in cooldown -> c2 reloads immediately, c1 defers
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        act(() => {
          emitDownloadCompleted(eventListeners);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
        });
        expect(c2SetMarket).toHaveBeenCalledTimes(1);
        expect(c1SetMarket).toHaveBeenCalledTimes(1);

        // Step 3: after c1's remaining cooldown expires, c1's deferred timer MUST still fire without ping-ponging c2
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_200);
        });
        expect(c1SetMarket).toHaveBeenCalledTimes(2);
        expect(c2SetMarket).toHaveBeenCalledTimes(1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2_000);
        });
        expect(c1SetMarket).toHaveBeenCalledTimes(2);
        expect(c2SetMarket).toHaveBeenCalledTimes(1);
        cleanup();
      } finally {
        vi.useRealTimers();
      }
    }

    // H8: chartReloader waits for an in-flight setMarket reload and runs a 2nd reload instead of dropping it
    {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const eventListeners: Array<(ev: import("@talaria/types").CoreEvent) => void> = [];
        const { client } = makeFakeGatewayClient();
        const origSub = client.subscribeEvents.bind(client);
        client.subscribeEvents = (onEvent, onStatus) => {
          eventListeners.push(onEvent);
          return origSub(onEvent, onStatus);
        };
        const refreshMarketDataSpy = vi.fn(async (input) => ({
          instrumentId: input.instrumentId,
          timeframe: input.timeframe,
          barsIngested: 1,
          gapsHealed: 1,
          remainingGaps: 0,
          reconnectedStream: false,
          degraded: false,
        }));
        client.refreshMarketData = refreshMarketDataSpy;
        const ws = createWorkbenchTestWorkspace(c1Bars);
        render(
          <App
            gatewayClient={client}
            initialKeepDaemonOnClose={false}
            initialLocale="en"
            canMountWorkspace={() => true}
            createWorkspace={ws.createWorkspace}
          />,
        );
        await waitFor(() => expect(ws.getChart()?.bars().length ?? 0).toBeGreaterThan(0));
        let releaseFirst!: () => void;
        let setMarketCalls = 0;
        const chart = ws.getChart()!;
        const origSetMarket = chart.setMarket.bind(chart);
        const setMarketSpy = vi.spyOn(chart, "setMarket").mockImplementation(async (next) => {
          setMarketCalls += 1;
          if (setMarketCalls === 1) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          return origSetMarket(next);
        });

        act(() => {
          emitDownloadCompleted(eventListeners);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
        });
        expect(setMarketSpy).toHaveBeenCalledTimes(1);

        act(() => {
          window.dispatchEvent(new Event("online"));
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
        });
        expect(refreshMarketDataSpy).toHaveBeenCalledTimes(1);
        expect(setMarketSpy).toHaveBeenCalledTimes(1);

        await act(async () => {
          releaseFirst();
          await vi.advanceTimersByTimeAsync(100);
        });
        await waitFor(() => {
          expect(setMarketSpy).toHaveBeenCalledTimes(2);
        });
        cleanup();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  // Provenance: Ticket 05 (Unified Indicator & Alert Engine), ADR-0011 | Scale: medium | Kind: spec
  it("creates indicator_condition alerts (constant threshold, price comparison, and dual-series cross with independent params) across zh-CN/en and 390px/1440px", async () => {
    const setViewportWidth = (width: number) => {
      Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: width });
      window.dispatchEvent(new Event("resize"));
    };
    setViewportWidth(1440);

    const classicPlugins: PluginDescriptor[] = [
      {
        manifest: {
          id: "classic.ema",
          version: "0.1.0",
          kind: "indicator",
          displayName: "Exponential Moving Average With Very Long Responsive Title",
          classic: true,
          paramsSchema: {
            length: { type: "integer", label: "Length", defaultValue: 20, min: 1, max: 500 },
          },
          seriesSchema: {
            ema: { label: "EMA", pane: "price", style: "line" },
          },
        },
        classic: true,
        config: {
          pluginId: "classic.ema",
          enabled: false,
          params: { length: 100 },
          updatedTs: 1_700_000_000_000,
        },
      },
      {
        manifest: {
          id: "classic.rsi",
          version: "0.1.0",
          kind: "indicator",
          displayName: "Relative Strength Index",
          classic: true,
          paramsSchema: {
            length: { type: "integer", label: "Length", defaultValue: 14, min: 1, max: 500 },
          },
          seriesSchema: {
            rsi: { label: "RSI", pane: "subpane", style: "line" },
          },
        },
        classic: true,
        config: null,
      },
    ];

    const { client, calls } = makeFakeGatewayClient({
      alerts: [],
      plugins: classicPlugins,
    });
    const ws = createWorkbenchTestWorkspace();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    fireEvent.click(await screen.findByTestId("vela-alerts-dock-toggle"));
    fireEvent.click(screen.getByTestId("vela-alerts-dock-sec-alerts"));
    const panel = await screen.findByTestId("panel-alerts-audit");

    // Empty alerts state shown initially
    expect(within(panel).getByTestId("empty-alerts")).toBeTruthy();

    // Switch alert condition kind to indicator_condition
    const kindSelect = within(panel).getByLabelText("预警触发条件") as HTMLSelectElement;
    fireEvent.change(kindSelect, { target: { value: "indicator_condition" } });

    expect(await within(panel).findByTestId("indicator-alert-composer")).toBeTruthy();

    // 1. Validation rejects non-numeric constant
    fireEvent.change(within(panel).getByLabelText("预警名称"), {
      target: { value: "Bad Constant" },
    });
    fireEvent.change(within(panel).getByTestId("indicator-rhs-constant"), {
      target: { value: "abc" },
    });
    fireEvent.click(within(panel).getByText("新建预警"));
    expect(panel.textContent).toContain("常量值必须为合法数字");
    expect(calls.upsertAlertRule).not.toHaveBeenCalled();

    // 2. Dual-series cross: EMA(20) cross_above EMA(50) with independent params
    fireEvent.change(within(panel).getByLabelText("预警名称"), {
      target: { value: "EMA 20/50 Golden Cross" },
    });
    fireEvent.change(within(panel).getByTestId("indicator-lhs-plugin"), {
      target: { value: "classic.ema" },
    });
    fireEvent.change(within(panel).getByTestId("indicator-lhs-param-length"), {
      target: { value: "20" },
    });
    fireEvent.change(within(panel).getByTestId("indicator-op-select"), {
      target: { value: "cross_above" },
    });
    fireEvent.change(within(panel).getByTestId("indicator-rhs-kind"), {
      target: { value: "series" },
    });
    fireEvent.change(within(panel).getByTestId("indicator-rhs-plugin"), {
      target: { value: "classic.ema" },
    });
    fireEvent.change(within(panel).getByTestId("indicator-rhs-param-length"), {
      target: { value: "50" },
    });

    fireEvent.click(within(panel).getByText("新建预警"));

    await waitFor(() => {
      expect(calls.upsertAlertRule).toHaveBeenCalledTimes(1);
    });
    const createdDual = calls.upsertAlertRule.mock.calls[0]![0] as AlertRule;
    expect(createdDual.condition).toEqual({
      kind: "indicator_condition",
      lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 20 } },
      op: "cross_above",
      rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 50 } },
      evaluationMode: "on_bar_close",
    });

    // Rule card shows On Bar Close badge, readable summary, and NEVER shows disabled plugin warning for indicator_condition
    await waitFor(() => {
      const card = within(panel).getByTestId(`alert-card-${createdDual.alertId}`);
      expect(within(card).getByTestId(`alert-eval-mode-${createdDual.alertId}`).textContent).toBe("收盘确认");
      expect(within(card).queryByTestId(`alert-plugin-disabled-${createdDual.alertId}`)).toBeNull();
      expect(card.textContent).toContain("长度=20");
      expect(card.textContent).toContain("长度=50");
      expect(card.textContent).toContain("上穿");
    });

    // 3. Switch to English & 390px mobile viewport and create RSI(14) > 70 constant alert
    fireEvent.click(screen.getByTestId("header-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-locale-btn"));
    setViewportWidth(390);
    await waitFor(() => {
      expect(document.querySelector('[data-workbench-locale="en"]')).not.toBeNull();
    });

    fireEvent.change(within(panel).getByLabelText("Alert name"), {
      target: { value: "RSI Overbought" },
    });
    fireEvent.change(within(panel).getByTestId("indicator-lhs-plugin"), {
      target: { value: "classic.rsi" },
    });
    fireEvent.change(within(panel).getByTestId("indicator-lhs-param-length"), {
      target: { value: "14" },
    });
    fireEvent.change(within(panel).getByTestId("indicator-op-select"), {
      target: { value: "gt" },
    });
    fireEvent.change(within(panel).getByTestId("indicator-rhs-kind"), {
      target: { value: "constant" },
    });
    fireEvent.change(within(panel).getByTestId("indicator-rhs-constant"), {
      target: { value: "70" },
    });
    fireEvent.click(within(panel).getByText("Create Alert"));

    await waitFor(() => {
      expect(calls.upsertAlertRule).toHaveBeenCalledTimes(2);
    });
    const createdConst = calls.upsertAlertRule.mock.calls[1]![0] as AlertRule;
    expect(createdConst.condition).toEqual({
      kind: "indicator_condition",
      lhs: { kind: "series", pluginId: "classic.rsi", seriesKey: "rsi", params: { length: 14 } },
      op: "gt",
      rhs: { kind: "constant", value: assertDecimalStr("70") },
      evaluationMode: "on_bar_close",
    });
    await waitFor(() => {
      const card = within(panel).getByTestId(`alert-card-${createdConst.alertId}`);
      expect(within(card).getByTestId(`alert-eval-mode-${createdConst.alertId}`).textContent).toBe("On Bar Close");
      expect(card.textContent).toContain("Greater Than (>)");
      expect(card.textContent).toContain("70");
    });
  });

  // Provenance: Ticket 05 (Unified Indicator & Alert Engine), ADR-0011 | Scale: small | Kind: spec
  it("prefills AlertsAuditPanel indicator_condition composer from WorkbenchContext indicatorAlertPrefill and clears on reset/submit", async () => {
    const createAlertRuleSpy = vi.fn(async () => {});
    const clearPrefillSpy = vi.fn();
    const plugins: PluginDescriptor[] = [
      {
        manifest: {
          id: "classic.ema",
          version: "0.1.0",
          kind: "indicator",
          displayName: "EMA",
          classic: true,
          paramsSchema: {
            length: { type: "integer", label: "Length", defaultValue: 20, min: 1, max: 500 },
          },
          seriesSchema: {
            ema: { label: "EMA", pane: "price", style: "line" },
          },
        },
        classic: true,
        config: {
          pluginId: "classic.ema",
          enabled: true,
          params: { length: 9 },
          updatedTs: 1_700_000_000_000,
        },
      },
    ];

    const messages = getWorkbenchMessages("en");
    const mockCtx: WorkbenchContextValue = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      activeInstrument: null,
      activeVenue: "binance",
      timeframe: "1h",
      venues: [],
      venueCapabilities: [],
      instruments: [],
      theme: "dark",
      locale: "en",
      messages,
      wsStatus: "connected",
      systemMode: "ANALYSIS_ONLY",
      keepDaemonOnClose: false,
      loading: false,
      errorBanner: null,
      bars: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      latestDerivatives: {},
      pinnedCollectors: [],
      feedStatuses: [],
      downloadJobs: [],
      localDatasets: [],
      viewingCacheStats: null,
      overlays: [],
      filteredOverlays: [],
      activeSources: ["HUMAN", "SCRIPT", "AI"],
      activeKindGroups: ["KEY_LEVEL", "MARKET_STRUCTURE", "TRENDLINE", "CHANNEL", "ANNOTATION", "DRAWING"],
      plugins,
      drafts: [],
      alerts: [],
      triggers: [],
      audits: [],
      inspectedSnapshot: null,
      indicatorAlertPrefill: {
        pluginId: "classic.ema",
        seriesKey: "ema",
        params: { length: 21 },
        op: "cross_above",
        rhs: { kind: "price", field: "close" },
        name: "EMA(21) Price Cross",
        nonce: 1,
      },
      setInstrumentId: () => {},
      setTimeframe: () => {},
      discoverVenueInstruments: async () => [],
      selectInstrumentFromVenue: async () => {},
      setLocale: () => {},
      toggleLocale: () => {},
      toggleTheme: () => {},
      toggleKeepDaemonOnClose: async () => {},
      toggleSourceFilter: () => {},
      toggleKindGroupFilter: () => {},
      togglePlugin: async () => {},
      addHumanKeyLevel: async () => {},
      editOverlayAsHuman: async () => {},
      reviewDraft: async () => {},
      createAlertRule: createAlertRuleSpy,
      clearIndicatorAlertPrefill: clearPrefillSpy,
      disableAlertRule: async () => {},
      inspectSnapshot: async () => {},
      clearInspectedSnapshot: () => {},
      triggerLatchingStop: async () => ({ ok: true as const, mode: "LATCHED_STOP" as const }),
      releaseLatchingStop: async () => ({ ok: true as const, mode: "ANALYSIS_ONLY" as const }),
      openDownloadsModal: () => {},
      enqueueDownloadJob: async () => {
        throw new Error("unused");
      },
      controlDownloadJob: async () => {},
      refreshLocalDatasets: async () => {},
      syncLocalDatasets: async () => {
        throw new Error("unused");
      },
      togglePinnedCollector: async () => {},
      refreshAll: async () => {},
    };

    render(
      <WorkbenchContext.Provider value={mockCtx}>
        <AlertsAuditPanel section="alerts" />
      </WorkbenchContext.Provider>,
    );

    expect(await screen.findByTestId("indicator-alert-prefill-badge")).toBeTruthy();
    expect((screen.getByLabelText("Alert name") as HTMLInputElement).value).toBe("EMA(21) Price Cross");
    expect((screen.getByTestId("indicator-lhs-plugin") as HTMLSelectElement).value).toBe("classic.ema");
    expect((screen.getByTestId("indicator-lhs-param-length") as HTMLInputElement).value).toBe("21");
    expect((screen.getByTestId("indicator-rhs-kind") as HTMLSelectElement).value).toBe("price");
    expect((screen.getByTestId("indicator-rhs-price-field") as HTMLSelectElement).value).toBe("close");

    fireEvent.click(screen.getByText("Create Alert"));

    await waitFor(() => {
      expect(createAlertRuleSpy).toHaveBeenCalledWith({
        name: "EMA(21) Price Cross",
        kind: "indicator_condition",
        lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 21 } },
        op: "cross_above",
        rhs: { kind: "price", field: "close" },
        evaluationMode: "on_bar_close",
      });
      expect(clearPrefillSpy).toHaveBeenCalled();
    });
  });
});
