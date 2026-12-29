/**
 * Contract tests for @talaria/types domain schemas, bitemporal models, overlays,
 * gateway records, core event streams, and module ports.
 * Provenance: Ticket 01, GLOSSARY.md, docs/architecture.md §4, ADR-0002, ADR-0003, ADR-0005.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import {
  AlertConditionSchema,
  AlertRuleSchema,
  AlertRuleStatusSchema,
  ARCHIVE_PROMOTION_REASONS,
  ArchivePromotionReasonSchema,
  assertDecimalStr,
  AuditRecordSchema,
  BarGapWindowSchema,
  BarRecordSchema,
  ChartOverlaySchema,
  ClearViewingCacheResultSchema,
  CreateDownloadJobInputSchema,
  DecimalStrSchema,
  DeleteArchivedDatasetResultSchema,
  DerivativeCoverageSummarySchema,
  DerivativeRecordSchema,
  DOWNLOAD_RANGE_PRESETS,
  DownloadRangePresetSchema,
  EvidenceSnapshotSchema,
  FeedStreamStatusSchema,
  FreezeEvidenceSnapshotOptionsSchema,
  HistoricalRangeQueryOptionsSchema,
  IncrementalSyncResultSchema,
  IndependentMarketQuoteSchema,
  IndicatorAlertConditionSchema,
  IndicatorOperandSchema,
  InstrumentSchema,
  LocalDatasetSummarySchema,
  MarketBriefingSchema,
  migrateLegacyOutputSource,
  ObservationWatchlistSchema,
  OutputSourceSchema,
  PitQueryOptionsSchema,
  PluginDescriptorSchema,
  PluginInstanceDescriptorSchema,
  PrincipalSchema,
  SetWebhookConfigInputSchema,
  TriggerWakeupInputSchema,
  UpdateWakeupStatusInputSchema,
  WakeupEventSchema,
  WebhookConfigSchema,
  WebhookDeliveryRecordSchema,
  PluginManifestSchema,
  PluginSignalSpecSchema,
  ProposalDraftSchema,
  ResearchCoverageWarningSchema,
  ResearchScanJobRequestSchema,
  resolveAlertSource,
  resolveAlertStatus,
  SnapshotPluginContextEntrySchema,
  SyncLocalDatasetsInputSchema,
  TimeframeCoverageSummarySchema,
  VenueDataCapabilitySchema,
  ViewingCacheStatsSchema,
  type CoreEvent,
  type AggregatedSignalCluster,
  type ClimateSummaryProjection,
  type DataFoundationPort,
  type DeterministicCorePort,
  type ExecutionSeam,
  type FreezeEvidenceSnapshotOptions,
  type HistoricalRangeDataset,
  type IndependentMarketQuote,
  type MarketDataSeriesProjection,
  type PointInTimeView,
  type SnapshotReplayPayload,
  type SystemTradingMode,
} from "../src/index.js";

describe("@talaria/types domain contracts and schemas", () => {
  it("validates Instrument definitions with DecimalStr priceTick and qtyStep", () => {
    const valid = InstrumentSchema.parse({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      venue: "binance_usdm",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: "0.1",
      qtyStep: "0.001",
      priceScale: 1,
      qtyScale: 3,
      active: true,
    });

    expect(valid.priceTick).toBe("0.1");
    expect(() =>
      InstrumentSchema.parse({
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        venue: "binance_usdm",
        symbol: "BTC/USDT:USDT",
        baseAsset: "BTC",
        quoteAsset: "USDT",
        contractType: "perpetual",
        priceTick: "not-a-decimal",
        qtyStep: "0.001",
        priceScale: 1,
        qtyScale: 3,
        active: true,
      }),
    ).toThrow();
  });

  it("validates bitemporal PointInTimeView and PitQueryOptions cutoff invariants", () => {
    const query = PitQueryOptionsSchema.parse({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      cutoffTs: 1_700_000_900_000,
      limitBars: 200,
      includeDerivatives: true,
    });
    expect(query.cutoffTs).toBe(1_700_000_900_000);

    const view: PointInTimeView = {
      instrument: {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        venue: "binance_usdm",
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
      timeframe: "15m",
      cutoffTs: 1_700_000_900_000,
      bars: [
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          timeframe: "15m",
          tsEvent: 1_700_000_000_000,
          tsAvailable: 1_700_000_900_000,
          open: assertDecimalStr("50000.0"),
          high: assertDecimalStr("50100.0"),
          low: assertDecimalStr("49950.0"),
          close: assertDecimalStr("50050.0"),
          volume: assertDecimalStr("123.456"),
          isClosed: true,
        },
      ],
      derivatives: [
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          kind: "funding_rate",
          tsEvent: 1_700_000_000_000,
          tsAvailable: 1_700_000_005_000,
          value: assertDecimalStr("0.0001"),
        },
      ],
    };
    expect(view.bars[0]?.tsAvailable).toBeLessThanOrEqual(view.cutoffTs);
  });

  it("enforces mutually exclusive 3-source OutputSource values, legacy migration helper, and ChartOverlay lineage", () => {
    expect(OutputSourceSchema.options).toEqual(["HUMAN", "SCRIPT", "AI"]);
    expect(OutputSourceSchema.safeParse("DETERMINISTIC").success).toBe(false);
    expect(OutputSourceSchema.safeParse("AGENT").success).toBe(false);
    expect(OutputSourceSchema.safeParse("CO_PILOT").success).toBe(false);
    expect(migrateLegacyOutputSource("DETERMINISTIC")).toBe("SCRIPT");
    expect(migrateLegacyOutputSource("AGENT")).toBe("AI");
    expect(migrateLegacyOutputSource("CO_PILOT")).toBe("AI");
    expect(migrateLegacyOutputSource("HUMAN")).toBe("HUMAN");
    expect(() => migrateLegacyOutputSource("UNKNOWN_SRC")).toThrow();

    const overlay = ChartOverlaySchema.parse({
      overlayId: "ov-2",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "1h",
      kind: "key_level",
      source: "HUMAN",
      title: "HTF Support (human adjusted)",
      geometry: {
        kind: "key_level",
        price: "49800.5",
        startTs: 1_700_000_000_000,
      },
      lineage: [
        {
          parentOverlayId: "ov-1",
          rootOverlayId: "ov-1",
          previousSource: "SCRIPT",
          editedBy: "trader-1",
          editedTs: 1_700_003_600_000,
        },
      ],
      createdTs: 1_700_003_600_000,
      updatedTs: 1_700_003_600_000,
      active: true,
    });

    expect(overlay.source).toBe("HUMAN");
    expect(overlay.lineage[0]?.previousSource).toBe("SCRIPT");

    const fibDrawingOverlay = ChartOverlaySchema.parse({
      overlayId: "ov-drawing-fib",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      kind: "drawing",
      source: "HUMAN",
      title: "Fib Retracement 66000 → 68000",
      geometry: {
        kind: "drawing",
        drawingType: "fibretracement",
        anchors: [
          { ts: 1_700_000_000_000, price: "66000" },
          { ts: 1_700_003_600_000, price: "68000" },
        ],
        style: {
          lineColor: "#2962ff",
          lineWidth: 1,
          lineStyle: "solid",
          extendRight: true,
        },
        text: {
          value: "0.618 OTE",
          size: "small",
        },
        props: {
          reverse: false,
          levels: [{ ratio: 0.618, color: "#10b981", enabled: true }],
        },
      },
      lineage: [],
      createdTs: 1_700_003_600_000,
      updatedTs: 1_700_003_600_000,
      active: true,
    });
    expect(fibDrawingOverlay.kind).toBe("drawing");
    expect(() =>
      ChartOverlaySchema.parse({
        ...fibDrawingOverlay,
        geometry: {
          kind: "drawing",
          drawingType: "fibretracement",
          anchors: [],
        },
      }),
    ).toThrow();
  });

  it("validates EvidenceSnapshot, ProposalDraft, and immutable AuditRecord contracts", () => {
    const snapshot = EvidenceSnapshotSchema.parse({
      snapshotId: "snap-001",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      cutoffTs: 1_700_000_900_000,
      reason: "AGENT_PROPOSAL",
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      createdTs: 1_700_000_901_000,
      barCount: 200,
      derivativeCount: 16,
    });
    expect(snapshot.reason).toBe("AGENT_PROPOSAL");

    const draft = ProposalDraftSchema.parse({
      draftId: "draft-001",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      snapshotId: "snap-001",
      kind: "chart_overlay",
      title: "Sweep liquidity key level",
      rationale: "Prior swing low swept with volume spike",
      evidenceRefs: ["bar:1700000000000"],
      payload: {
        kind: "key_level",
        price: "49900.0",
        startTs: 1_700_000_000_000,
      },
      status: "PENDING_REVIEW",
      createdTs: 1_700_000_902_000,
    });
    expect(draft.status).toBe("PENDING_REVIEW");

    const briefing = MarketBriefingSchema.parse({
      briefingId: "brief-001",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      source: "AI",
      title: "BTC 15m Liquidity Sweep Brief",
      summary: "Price reclaimed prior swing low with positive delta.",
      keyFindings: ["49900 support defended", "Positive CVD divergence"],
      evidenceRefs: ["snap-001#bar-1"],
      snapshotId: "snap-001",
      createdBy: "mcp-client",
      createdTs: 1_700_000_902_000,
      updatedTs: 1_700_000_902_000,
      active: true,
    });
    expect(briefing.source).toBe("AI");

    const audit = AuditRecordSchema.parse({
      requestId: "req-001",
      tsUtc: 1_700_000_903_000,
      principal: "EXTERNAL_AGENT",
      actorId: "mcp-client",
      action: "overlay.write",
      resource: "core_state.overlays",
      snapshotId: "snap-001",
      decision: "DENY",
      reason: "EXTERNAL_AGENT cannot mutate formal overlays directly",
    });
    expect(audit.decision).toBe("DENY");
    expect(DecimalStrSchema.safeParse("123.45").success).toBe(true);
  });

  it("supports typed CoreEventStream unions and Phase-1 ExecutionSeam contract", async () => {
    const mode: SystemTradingMode = "ANALYSIS_ONLY";
    const event: CoreEvent = {
      type: "system.mode_changed",
      tsUtc: 1_700_000_904_000,
      previousMode: "ANALYSIS_ONLY",
      nextMode: mode,
      actorId: "system",
      reason: "boot",
    };
    expect(event.type).toBe("system.mode_changed");

    const stubSeam: ExecutionSeam = {
      mode: "ANALYSIS_ONLY",
      async evaluateRisk() {
        return { status: "DISABLED_IN_PHASE1" };
      },
      async submitApprovedPlan() {},
      async reconcileWithVenue() {},
      async triggerLatchingStop() {},
      async releaseLatchingStop() {},
    };
    await expect(stubSeam.evaluateRisk({})).resolves.toEqual({ status: "DISABLED_IN_PHASE1" });

    const checkPorts = (_data: DataFoundationPort | null, _core: DeterministicCorePort | null) =>
      _data === null && _core === null;
    expect(checkPorts(null, null)).toBe(true);
  });

  it("validates extended FeedStreamStatus, CoreEvent, and Port contracts", () => {
    const barsStatus = FeedStreamStatusSchema.parse({
      streamKey: "bars:OKX:BTC-USDT-SWAP:1m",
      instrumentId: "OKX:BTC-USDT-SWAP",
      timeframe: "1m",
      kind: "bars",
      mode: "LIVE",
      reconnectAttempt: 0,
      gapCount: 0,
      updatedTs: 1_700_000_000_000,
    });
    const derivStatus = FeedStreamStatusSchema.parse({
      streamKey: "deriv:OKX:BTC-USDT-SWAP",
      instrumentId: "OKX:BTC-USDT-SWAP",
      kind: "derivatives",
      mode: "LIVE",
      reconnectAttempt: 0,
      gapCount: 0,
      updatedTs: 1_700_000_000_000,
    });
    expect([barsStatus.kind, derivStatus.kind]).toEqual(["bars", "derivatives"]);

    const events: CoreEvent[] = [
      { type: "streams.pinned_updated", tsUtc: 1_700_000_001_000, instrumentIds: ["OKX:BTC-USDT-SWAP"] },
    ];
    expect(events.map((e) => e.type)).toEqual(["streams.pinned_updated"]);

    const checkOptionalPortMethods = (core: DeterministicCorePort | null) => ({
      hasListPinned: core?.listPinnedCollectors,
      hasSetPinned: core?.setPinnedCollectors,
    });
    expect(checkOptionalPortMethods(null).hasListPinned).toBeUndefined();
  });

  it("validates incremental download preset, LocalDatasetSummary, SyncLocalDatasetsInput, IncrementalSyncResult, and DataFoundationPort sync methods", () => {
    expect(DOWNLOAD_RANGE_PRESETS).toContain("incremental");
    expect(DownloadRangePresetSchema.parse("incremental")).toBe("incremental");

    const gapWindow = BarGapWindowSchema.parse({
      startTs: 1_700_000_060_000,
      endTs: 1_700_000_180_000,
    });
    expect(gapWindow.endTs).toBe(1_700_000_180_000);

    const tfSummary = TimeframeCoverageSummarySchema.parse({
      timeframe: "1m",
      earliestBarTs: 1_700_000_000_000,
      latestBarTs: 1_700_000_300_000,
      barCount: 3,
      gapWindows: [gapWindow],
    });
    expect(tfSummary.gapWindows).toHaveLength(1);

    const dataset = LocalDatasetSummarySchema.parse({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      venue: "binance_usdm",
      contractType: "perpetual",
      timeframes: [tfSummary],
      hasDerivatives: true,
      earliestDerivativeTs: 1_700_000_000_000,
      latestDerivativeTs: 1_700_000_300_000,
      bytesOnDisk: 4096,
      hasGaps: true,
    });
    expect(dataset.hasGaps).toBe(true);
    expect(dataset.timeframes[0]?.timeframe).toBe("1m");

    expect(() =>
      LocalDatasetSummarySchema.parse({
        instrumentId: "",
        venue: "binance_usdm",
        contractType: "perpetual",
        timeframes: [],
        hasDerivatives: false,
        bytesOnDisk: -1,
        hasGaps: false,
      }),
    ).toThrow();

    const syncInputAll = SyncLocalDatasetsInputSchema.parse({});
    expect(syncInputAll).toEqual({});

    const syncInputOne = SyncLocalDatasetsInputSchema.parse({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      endTs: 1_700_000_600_000,
    });
    expect(syncInputOne.instrumentId).toBe("binance_usdm:BTC/USDT:USDT");

    const syncResult = IncrementalSyncResultSchema.parse({
      enqueuedJobs: [
        {
          jobId: "job-inc-1",
          venue: "binance_usdm",
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          timeframes: ["1m"],
          includeDerivatives: true,
          rangePreset: "incremental",
          startTs: 1_700_000_060_000,
          endTs: 1_700_000_600_000,
          state: "QUEUED",
          progressPct: 0,
          barsDownloaded: 0,
          derivativesDownloaded: 0,
          coverage: {
            bytesOnDisk: 4096,
          },
          createdTs: 1_700_000_600_100,
          updatedTs: 1_700_000_600_100,
        },
      ],
      skippedUpToDate: ["okx:ETH/USDT:USDT"],
    });
    expect(syncResult.enqueuedJobs[0]?.rangePreset).toBe("incremental");
    expect(syncResult.skippedUpToDate).toEqual(["okx:ETH/USDT:USDT"]);

    const checkSyncPorts = (data: DataFoundationPort | null) => ({
      listLocalDatasets: data?.listLocalDatasets,
      syncLocalDatasets: data?.syncLocalDatasets,
      listVenueCapabilities: data?.listVenueCapabilities,
      getVenueCapability: data?.getVenueCapability,
    });
    expect(checkSyncPorts(null).listLocalDatasets).toBeUndefined();
    expect(checkSyncPorts(null).syncLocalDatasets).toBeUndefined();
    expect(checkSyncPorts(null).listVenueCapabilities).toBeUndefined();
    expect(checkSyncPorts(null).getVenueCapability).toBeUndefined();
  });

  it("validates VenueDataCapability and LocalDatasetSummary per-kind DerivativeCoverageSummary", () => {
    const cap = VenueDataCapabilitySchema.parse({
      venue: "okx",
      displayName: "OKX",
      status: "ACTIVE",
      supportedContractTypes: ["perpetual", "spot"],
      bars: {
        supportedTimeframes: ["1m", "5m", "15m", "1h", "4h", "1d"],
        earliestPerpHistoryTs: 1_567_296_000_000,
        earliestSpotHistoryTs: 1_514_764_800_000,
        supportsTakerBuyInBars: false,
        note: "Multi-year native klines",
      },
      derivatives: [
        {
          kind: "funding_rate",
          downloadable: true,
          tier: "FULL_HISTORY",
          granularities: [{ granularity: "settlement" }],
          earliestHistoryTs: 1_567_296_000_000,
          summaryNote: "Multi-year settlement funding",
        },
        {
          kind: "open_interest",
          downloadable: true,
          tier: "BOUNDED_LOOKBACK",
          granularities: [
            { granularity: "5m", earliestHistoryTs: 1_598_918_400_000, maxLookbackDays: 5, maxPoints: 1440 },
            { granularity: "1h", maxLookbackDays: 60, maxPoints: 1440 },
            { granularity: "1d", maxLookbackDays: 1460, maxPoints: 1440 },
          ],
          maxLookbackDays: 1460,
          summaryNote: "1,440-point Rubik cap",
        },
      ],
      summaryNote: "OKX venue capability",
    });
    expect(cap.venue).toBe("okx");

    const cov = DerivativeCoverageSummarySchema.parse({
      kind: "open_interest",
      earliestTs: 1_700_000_000_000,
      latestTs: 1_700_086_400_000,
      recordCount: 288,
      availability: "AVAILABLE",
      granularities: ["5m", "1h"],
      venueTier: "BOUNDED_LOOKBACK",
      venueMaxLookbackDays: 1460,
    });
    expect(cov.availability).toBe("AVAILABLE");
    expect(cov.granularities).toEqual(["5m", "1h"]);

    const derivWithGran = DerivativeRecordSchema.parse({
      instrumentId: "OKX:BTC-USDT-PERP",
      kind: "open_interest",
      granularity: "1h",
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_000_100,
      value: "12345.67",
    });
    expect(derivWithGran.granularity).toBe("1h");

    const createDl = CreateDownloadJobInputSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframes: ["15m", "1h"],
      includeDerivatives: true,
      derivativeGranularities: ["settlement", "15m", "1h"],
    });
    expect(createDl.derivativeGranularities).toEqual(["settlement", "15m", "1h"]);

    const dsWithCoverages = LocalDatasetSummarySchema.parse({
      instrumentId: "OKX:BTC-USDT-PERP",
      venue: "okx",
      contractType: "perpetual",
      timeframes: [
        {
          timeframe: "1m",
          earliestBarTs: 1_700_000_000_000,
          latestBarTs: 1_700_000_060_000,
          barCount: 2,
          gapWindows: [],
        },
      ],
      hasDerivatives: true,
      earliestDerivativeTs: 1_700_000_000_000,
      latestDerivativeTs: 1_700_086_400_000,
      derivativeCoverages: [
        cov,
        {
          kind: "taker_buy_volume",
          recordCount: 0,
          availability: "MISSING",
          venueTier: "BOUNDED_LOOKBACK",
          venueMaxLookbackDays: 5,
        },
      ],
      bytesOnDisk: 2048,
      hasGaps: false,
    });
    expect(dsWithCoverages.derivativeCoverages).toHaveLength(2);
    expect(dsWithCoverages.derivativeCoverages?.[1]?.availability).toBe("MISSING");
  });

  it("validates ViewingCacheStats, ClearViewingCacheResult, and DeleteArchivedDatasetResult contracts", () => {
    const stats = ViewingCacheStatsSchema.parse({
      instrumentIds: ["BINANCE:SOL-USDT-PERP"],
      instrumentCount: 1,
      barCount: 200,
      derivativeCount: 12,
      totalRowCount: 212,
      bytesOnDisk: 32768,
      maxRetentionDays: 7,
      maxBarsPerInstrument: 1000,
    });
    expect(stats.maxRetentionDays).toBe(7);
    expect(stats.maxBarsPerInstrument).toBe(1000);

    const cleared = ClearViewingCacheResultSchema.parse({
      clearedInstrumentIds: ["BINANCE:SOL-USDT-PERP"],
      clearedRowCount: 212,
      remainingStats: {
        instrumentIds: [],
        instrumentCount: 0,
        barCount: 0,
        derivativeCount: 0,
        totalRowCount: 0,
        bytesOnDisk: 4096,
        maxRetentionDays: 7,
        maxBarsPerInstrument: 1000,
      },
    });
    expect(cleared.clearedRowCount).toBe(212);

    const deleted = DeleteArchivedDatasetResultSchema.parse({
      instrumentId: "OKX:BTC-USDT-PERP",
      deletedColdPartitions: 2,
      deletedColdFiles: 2,
      deletedHotRows: 10,
      freedBytesOnDisk: 65536,
      removed: true,
    });
    expect(deleted.removed).toBe(true);
    expect(deleted.freedBytesOnDisk).toBe(65536);

    const checkStoragePorts = (data: DataFoundationPort | null) => ({
      isArchivedInstrument: data?.isArchivedInstrument,
      promoteToArchivedDataset: data?.promoteToArchivedDataset,
      getViewingCacheStats: data?.getViewingCacheStats,
      clearViewingCache: data?.clearViewingCache,
      deleteArchivedDataset: data?.deleteArchivedDataset,
    });
    expect(checkStoragePorts(null).isArchivedInstrument).toBeUndefined();
    expect(checkStoragePorts(null).clearViewingCache).toBeUndefined();
    expect(checkStoragePorts(null).deleteArchivedDataset).toBeUndefined();
  });

  it("validates ResearchCoverageWarning schema with zero floats", () => {
    const warning = ResearchCoverageWarningSchema.parse({
      code: "VENUE_DERIVATIVE_HISTORY_BOUND",
      severity: "warning",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      dataKind: "open_interest",
      pluginIds: ["structure.liquidation-clusters", "indicator.perp-derivatives"],
      requestedStartTs: 1_598_000_000_000,
      requestedEndTs: 1_600_000_000_000,
      localEarliestTs: 1_598_918_400_000,
      localLatestTs: 1_600_000_000_000,
      venueEarliestTs: 1_598_918_400_000,
      message: "Binance open_interest starts at 2020-09-01.",
    });
    expect(warning.code).toBe("VENUE_DERIVATIVE_HISTORY_BOUND");
    expect(warning.pluginIds).toHaveLength(2);
  });

  // Provenance: Ticket 01 (Part 3), spec.md §3.1 | Scale: small | Kind: spec
  it("validates PluginSignalSpec, PluginManifest, and PluginDescriptor with optional signalsSchema", () => {
    const spec = PluginSignalSpecSchema.parse({
      label: "Structure Break Up",
      direction: "bullish",
      description: "Price closes above confirmed swing high.",
    });
    expect(spec.direction).toBe("bullish");

    expect(() =>
      PluginSignalSpecSchema.parse({
        label: "",
        direction: "bullish",
      }),
    ).toThrow();
    expect(() =>
      PluginSignalSpecSchema.parse({
        label: "Bad",
        direction: "sideways",
      }),
    ).toThrow();

    const manifest = PluginManifestSchema.parse({
      id: "signal.structure-touch",
      version: "0.1.0",
      kind: "signal",
      displayName: "Structure Touch & Break",
      paramsSchema: {},
      signalsSchema: {
        structure_break_up: spec,
      },
    });
    expect(manifest.signalsSchema?.structure_break_up?.label).toBe("Structure Break Up");

    const descriptor = PluginDescriptorSchema.parse({
      manifest,
      config: null,
    });
    expect(descriptor.manifest.signalsSchema?.structure_break_up?.direction).toBe("bullish");

    const mtfView: PointInTimeView = {
      instrument: {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        venue: "binance_usdm",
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
      timeframe: "15m",
      cutoffTs: 1_700_000_900_000,
      bars: [],
      derivatives: [],
      extraTimeframeBars: {
        "4h": [],
      },
    };
    expect(mtfView.extraTimeframeBars?.["4h"]).toEqual([]);
  });

  // Provenance: Ticket 01 (Part 3), spec.md §3.3 | Scale: small | Kind: spec
  it("validates SnapshotPluginContextEntrySchema and optional EvidenceSnapshot.pluginContext", () => {
    const entry = SnapshotPluginContextEntrySchema.parse({
      pluginId: "indicator.orderflow-cvd",
      version: "0.1.0",
      enabled: true,
      params: { resetWindowBars: 0 },
    });
    expect(entry.pluginId).toBe("indicator.orderflow-cvd");

    const snapWithCtx = EvidenceSnapshotSchema.parse({
      snapshotId: "snap-ctx-1",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      cutoffTs: 1_700_000_900_000,
      reason: "ALERT_TRIGGER",
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      createdTs: 1_700_000_901_000,
      barCount: 10,
      derivativeCount: 0,
      pluginContext: [entry],
    });
    expect(snapWithCtx.pluginContext).toEqual([entry]);

    const multiInstanceEntries = [
      SnapshotPluginContextEntrySchema.parse({
        pluginId: "classic.ema",
        instanceId: "ema-20",
        version: "1.0.0",
        enabled: true,
        params: { length: 20, source: "close" },
        classic: true,
        displayName: "EMA (20)",
        source: "HUMAN",
      }),
      SnapshotPluginContextEntrySchema.parse({
        pluginId: "classic.ema",
        instanceId: "ema-50",
        version: "1.0.0",
        enabled: true,
        params: { length: 50, source: "close" },
        classic: true,
        displayName: "EMA (50)",
        source: "HUMAN",
      }),
    ];
    expect(multiInstanceEntries[0]?.instanceId).toBe("ema-20");
    expect(multiInstanceEntries[1]?.instanceId).toBe("ema-50");

    const instanceDesc = PluginInstanceDescriptorSchema.parse({
      pluginId: "classic.ema",
      instanceId: "ema-20",
      params: { length: 20 },
      classic: true,
      source: "HUMAN",
    });
    expect(instanceDesc.instanceId).toBe("ema-20");

    const freezeOpts = FreezeEvidenceSnapshotOptionsSchema.parse({
      pluginInstances: [instanceDesc],
      instanceParams: { "ema-20": { length: 21 } },
    });
    expect(freezeOpts.pluginInstances).toHaveLength(1);
    expect(freezeOpts.instanceParams?.["ema-20"]).toEqual({ length: 21 });
  });

  // Provenance: Ticket 04 (Part 4), spec.md §2, ADR-0009 | Scale: small | Kind: spec
  it("validates WakeupEventSchema, TriggerWakeupInputSchema, and Webhook schemas", () => {
    const wakeup = WakeupEventSchema.parse({
      wakeupId: "wk-1",
      seq: 1,
      source: "HUMAN",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      snapshotId: "snap-1",
      cutoffTs: 1_700_000_900_000,
      analysisMode: "BACKTEST",
      anchor: {
        kind: "bar_range",
        startTs: 1_700_000_000_000,
        endTs: 1_700_000_900_000,
        barCount: 2,
        label: "12-08 00:00 ~ 12-08 00:15 (2)",
      },
      note: "Check sweep and liquidity",
      status: "WAITING_AGENT",
      createdTs: 1_700_000_901_000,
      updatedTs: 1_700_000_901_000,
    });
    expect(wakeup.source).toBe("HUMAN");
    expect(wakeup.analysisMode).toBe("BACKTEST");

    expect(() =>
      WakeupEventSchema.parse({
        ...wakeup,
        source: "AI",
      }),
    ).toThrow();

    const triggerInput = TriggerWakeupInputSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      analysisMode: "LIVE",
      anchor: {
        kind: "overlay",
        overlayId: "ov-1",
        overlayTitle: "Support",
        overlaySource: "HUMAN",
        overlayKind: "key_level",
        startTs: 1_700_000_000_000,
        endTs: 1_700_000_900_000,
        price: assertDecimalStr("95000.0"),
        label: "[HUMAN] Support @ 95000.0",
      },
    });
    expect(triggerInput.anchor.kind).toBe("overlay");

    const statusUpdate = UpdateWakeupStatusInputSchema.parse({
      status: "COMPLETED",
      resultSummary: "Drew confirmation support level",
    });
    expect(statusUpdate.status).toBe("COMPLETED");

    const whConfig = WebhookConfigSchema.parse({
      enabled: true,
      targetUrl: "http://127.0.0.1:8787/webhook",
      timeoutMs: 5000,
      updatedTs: 1_700_000_901_000,
    });
    expect(whConfig.enabled).toBe(true);

    const whInput = SetWebhookConfigInputSchema.parse({
      enabled: false,
      targetUrl: "",
    });
    expect(whInput.enabled).toBe(false);

    const delivery = WebhookDeliveryRecordSchema.parse({
      deliveryId: "whd-1",
      wakeupId: "wk-1",
      targetUrl: "http://127.0.0.1:8787/webhook",
      status: "DELIVERED",
      statusCode: 200,
      attemptedTs: 1_700_000_901_000,
      durationMs: 12,
    });
    expect(delivery.status).toBe("DELIVERED");
  });

  // Provenance: Ticket 02 (Part 4), ADR-0009 | Scale: small | Kind: spec
  it("validates AlertRule 3-source lifecycle, attribution, and ObservationWatchlistSchema", () => {
    expect(AlertRuleStatusSchema.options).toEqual(["active", "paused", "deactivated"]);

    const legacyRule = AlertRuleSchema.parse({
      alertId: "alert-legacy",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      name: "Legacy rule",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("50000") },
      enabled: false,
      cooldownMs: 60_000,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });
    expect(resolveAlertSource(legacyRule)).toBe("HUMAN");
    expect(resolveAlertStatus(legacyRule)).toBe("paused");

    const aiRule = AlertRuleSchema.parse({
      alertId: "alert-ai-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      name: "AI Support Touch",
      condition: { kind: "overlay_touch", overlayId: "ov-ai-1" },
      source: "AI",
      status: "active",
      enabled: true,
      cooldownMs: 30_000,
      snapshotId: "snap-123",
      actorId: "antigravity",
      traceRef: "trace-456",
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });
    expect(resolveAlertSource(aiRule)).toBe("AI");
    expect(resolveAlertStatus(aiRule)).toBe("active");
    expect(aiRule.traceRef).toBe("trace-456");

    const watchlist = ObservationWatchlistSchema.parse({
      watchlistId: "wl-ai-1",
      name: "Momentum Candidates",
      source: "AI",
      instrumentIds: ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
      description: "High OI expansion",
      snapshotId: "snap-123",
      actorId: "antigravity",
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
      active: true,
    });
    expect(watchlist.source).toBe("AI");
    expect(watchlist.instrumentIds).toHaveLength(2);
  });

  // Provenance: Ticket 03 & Ticket 04, ADR-0011 | Scale: small | Kind: spec
  it("validates IndicatorOperandSchema, IndicatorAlertConditionSchema, and ResearchScanJobRequestSchema.indicatorConditions", () => {
    const constantOp = IndicatorOperandSchema.parse({
      kind: "constant",
      value: assertDecimalStr("70"),
    });
    const priceOp = IndicatorOperandSchema.parse({
      kind: "price",
      field: "close",
    });
    const ema20Op = IndicatorOperandSchema.parse({
      kind: "series",
      pluginId: "classic.ema",
      seriesKey: "ema",
      params: { length: 20, source: "Close" },
    });
    const ema50Op = IndicatorOperandSchema.parse({
      kind: "series",
      pluginId: "classic.ema",
      seriesKey: "ema",
      params: { length: 50, source: "Close" },
    });
    expect(constantOp.kind).toBe("constant");
    expect(priceOp.kind).toBe("price");

    const crossCondition = AlertConditionSchema.parse({
      kind: "indicator_condition",
      lhs: ema20Op,
      op: "cross_above",
      rhs: ema50Op,
      evaluationMode: "on_bar_close",
    });
    expect(crossCondition.kind).toBe("indicator_condition");

    // Must reject non-closed-bar evaluationMode
    expect(() =>
      IndicatorAlertConditionSchema.parse({
        kind: "indicator_condition",
        lhs: ema20Op,
        op: "gt",
        rhs: constantOp,
        evaluationMode: "on_tick",
      }),
    ).toThrow();

    const scanReq = ResearchScanJobRequestSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_086_400_000,
      indicatorConditions: [
        {
          kind: "indicator_condition",
          lhs: ema20Op,
          op: "cross_above",
          rhs: ema50Op,
          evaluationMode: "on_bar_close",
        },
      ],
      parameterSets: [
        {
          label: "Fast 10/30",
          indicatorConditions: [
            {
              kind: "indicator_condition",
              lhs: {
                kind: "series",
                pluginId: "classic.ema",
                seriesKey: "ema",
                params: { length: 10 },
              },
              op: "cross_above",
              rhs: {
                kind: "series",
                pluginId: "classic.ema",
                seriesKey: "ema",
                params: { length: 30 },
              },
              evaluationMode: "on_bar_close",
            },
          ],
        },
      ],
    });
    expect(scanReq.indicatorConditions).toHaveLength(1);
    expect(scanReq.parameterSets?.[0]?.indicatorConditions).toHaveLength(1);
  });

  it("allows ANONYMOUS in AuditRecordSchema without adding it to PrincipalSchema", () => {
    expect(PrincipalSchema.safeParse("ANONYMOUS").success).toBe(false);
    const audit = AuditRecordSchema.parse({
      requestId: "req-anon-1",
      tsUtc: 1_700_000_000_000,
      principal: "ANONYMOUS",
      actorId: "unauthenticated",
      action: "http.auth",
      resource: "http:GET:/api/instruments",
      snapshotId: null,
      decision: "DENY",
      reason: "Missing or invalid bearer token",
    });
    expect(audit.principal).toBe("ANONYMOUS");
  });

  it("replaces alert_rule with position_round in ARCHIVE_PROMOTION_REASONS and accepts optional sourceTsAvailable", () => {
    expect(ARCHIVE_PROMOTION_REASONS).toContain("position_round");
    expect(ARCHIVE_PROMOTION_REASONS).not.toContain("alert_rule");
    expect(ArchivePromotionReasonSchema.safeParse("position_round").success).toBe(true);
    expect(ArchivePromotionReasonSchema.safeParse("alert_rule").success).toBe(false);

    const barWithSourceTs = BarRecordSchema.parse({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_900_120,
      sourceTsAvailable: 1_700_000_900_050,
      open: "50000",
      high: "50100",
      low: "49900",
      close: "50050",
      volume: "100",
      isClosed: true,
    });
    expect(barWithSourceTs.sourceTsAvailable).toBe(1_700_000_900_050);

    const barLegacy = BarRecordSchema.parse({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_900_120,
      open: "50000",
      high: "50100",
      low: "49900",
      close: "50050",
      volume: "100",
      isClosed: true,
    });
    expect(barLegacy.sourceTsAvailable).toBeUndefined();

    expect(() =>
      BarRecordSchema.parse({
        ...barLegacy,
        sourceTsAvailable: -1,
      }),
    ).toThrow();

    const derivWithSourceTs = DerivativeRecordSchema.parse({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      kind: "funding_rate",
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_005_200,
      sourceTsAvailable: 1_700_000_005_000,
      value: "0.0001",
    });
    expect(derivWithSourceTs.sourceTsAvailable).toBe(1_700_000_005_000);
    expect(() =>
      DerivativeRecordSchema.parse({
        ...derivWithSourceTs,
        sourceTsAvailable: 1.5,
      }),
    ).toThrow();
  });

  it("validates IndependentMarketQuote, optional extraTimeframeBars on freeze options, and Core projection contracts", () => {
    const quote: IndependentMarketQuote = IndependentMarketQuoteSchema.parse({
      instrumentId: "okx:BTC/USDT:USDT",
      price: "50123.4",
      source: "mark_price",
      tsAvailable: 1_700_000_900_000,
    });
    expect(quote.price).toBe("50123.4");
    expect(() =>
      IndependentMarketQuoteSchema.parse({
        ...quote,
        source: "",
      }),
    ).toThrow();

    const htfBar = BarRecordSchema.parse({
      instrumentId: "okx:BTC/USDT:USDT",
      timeframe: "4h",
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_014_400_000,
      open: "50000",
      high: "50500",
      low: "49800",
      close: "50200",
      volume: "500",
      isClosed: true,
    });
    const parsedFreezeOpts = FreezeEvidenceSnapshotOptionsSchema.parse({
      extraTimeframeBars: { "4h": [htfBar] },
    });
    expect(parsedFreezeOpts.extraTimeframeBars?.["4h"]).toHaveLength(1);

    const view: PointInTimeView = {
      instrument: InstrumentSchema.parse({
        instrumentId: "okx:BTC/USDT:USDT",
        venue: "okx",
        symbol: "BTC/USDT:USDT",
        baseAsset: "BTC",
        quoteAsset: "USDT",
        contractType: "perpetual",
        priceTick: "0.1",
        qtyStep: "0.01",
        priceScale: 1,
        qtyScale: 2,
        active: true,
      }),
      timeframe: "15m",
      cutoffTs: 1_700_014_400_000,
      bars: [htfBar],
      derivatives: [],
      extraTimeframeBars: { "4h": [htfBar] },
    };
    const portFreezeOpts: FreezeEvidenceSnapshotOptions = {
      evaluatedView: view,
      extraTimeframeBars: { "4h": [htfBar] },
    };
    expect(portFreezeOpts.evaluatedView?.cutoffTs).toBe(1_700_014_400_000);

    const climateSummary: ClimateSummaryProjection = {
      instrumentId: view.instrument.instrumentId,
      cutoffTs: view.cutoffTs,
      pairedSpotInstrumentId: "okx:BTC/USDT",
      rows: [
        {
          timeframe: "4h",
          ema20: assertDecimalStr("50100"),
          ema50: assertDecimalStr("49900"),
          maSpreadPct: assertDecimalStr("0.4008"),
          bftr: assertDecimalStr("0.62"),
          volRatio: assertDecimalStr("1.1"),
          regimeCode: 1,
          climate: "bullish",
          volState: "normal",
          driver: "spot",
          asOfTs: 1_700_014_400_000,
        },
      ],
    };
    const aggregatedSignals: readonly AggregatedSignalCluster[] = [
      {
        id: "agg-sig:1700014400000:bullish",
        tsEvent: 1_700_014_400_000,
        direction: "bullish",
        tier: 3,
        signalCount: 2,
        familyCount: 2,
        families: ["structure", "momentum"],
        anchorPrice: assertDecimalStr("50200"),
        items: [
          {
            pluginId: "structure.bos-choch",
            signalName: "bos_bullish",
            direction: "bullish",
            family: "structure",
            price: assertDecimalStr("50200"),
          },
          {
            pluginId: "classic.rsi",
            signalName: "rsi_cross_50",
            direction: "bullish",
            family: "momentum",
            price: assertDecimalStr("50200"),
          },
        ],
      },
    ];
    const marketDataSeries: MarketDataSeriesProjection = {
      pairedSpotInstrumentId: "okx:BTC/USDT",
      cvdMode: "paired",
      points: [
        {
          tsEvent: 1_700_014_400_000,
          cvdUsd: assertDecimalStr("12345.67"),
          spotCvdUsd: assertDecimalStr("8000"),
          perpCvdUsd: assertDecimalStr("4345.67"),
          basis: assertDecimalStr("0.0005"),
          basisBps: assertDecimalStr("5"),
        },
      ],
    };
    const replayPayload: SnapshotReplayPayload = {
      snapshot: EvidenceSnapshotSchema.parse({
        snapshotId: "snap-1",
        instrumentId: view.instrument.instrumentId,
        timeframe: "15m",
        cutoffTs: view.cutoffTs,
        reason: "MANUAL_VIEW",
        sha256: "a".repeat(64),
        createdTs: view.cutoffTs,
        barCount: 1,
        derivativeCount: 0,
      }),
      parameterSource: "SNAPSHOT_CONTEXT",
      bars: [htfBar],
      derivatives: [],
      extraTimeframeBars: { "4h": [htfBar] },
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      climateSummary,
      aggregatedSignals,
      marketDataSeries,
    };
    expect(replayPayload.climateSummary?.rows[0]?.climate).toBe("bullish");
    expect(replayPayload.aggregatedSignals?.[0]?.tier).toBe(3);
    expect(replayPayload.marketDataSeries?.points[0]?.cvdUsd).toBe("12345.67");
  });

  it("parses new optional remediation fields on range query, quote, and snapshot contracts", () => {
    const rangeOpts = HistoricalRangeQueryOptionsSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_003_600_000,
      cutoffTs: 1_700_003_600_000,
      includeExecutionBars1m: true,
      includeAllBarRevisions: true,
      useSourceTsAvailable: true,
    });
    expect(rangeOpts.useSourceTsAvailable).toBe(true);

    const quote = IndependentMarketQuoteSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      price: "50123.4",
      source: "bar_close",
      tsAvailable: 1_700_000_900_000,
      tsEvent: 1_700_000_000_000,
      timeframe: "15m",
    });
    expect(quote.tsEvent).toBe(1_700_000_000_000);
    expect(quote.timeframe).toBe("15m");

    const spotBar = BarRecordSchema.parse({
      instrumentId: "BINANCE:BTC-USDT",
      timeframe: "15m",
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_900_000,
      open: "50000",
      high: "50100",
      low: "49900",
      close: "50050",
      volume: "100",
      isClosed: true,
    });
    const freezeOpts = FreezeEvidenceSnapshotOptionsSchema.parse({
      frozenExtraTimeframes: ["1h", "4h"],
      pairedSpotInstrumentId: "BINANCE:BTC-USDT",
      pairedSpotBars: [spotBar],
    });
    expect(freezeOpts.frozenExtraTimeframes).toEqual(["1h", "4h"]);
    expect(freezeOpts.pairedSpotInstrumentId).toBe("BINANCE:BTC-USDT");
    expect(freezeOpts.pairedSpotBars).toHaveLength(1);

    const typedFreezeOpts: FreezeEvidenceSnapshotOptions = freezeOpts;
    expect(typedFreezeOpts.pairedSpotInstrumentId).toBe("BINANCE:BTC-USDT");

    const snap = EvidenceSnapshotSchema.parse({
      snapshotId: "snap-remediation-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTs: 1_700_000_900_000,
      reason: "RESEARCH_AUDIT",
      sha256: "b".repeat(64),
      createdTs: 1_700_000_900_000,
      barCount: 0,
      derivativeCount: 0,
      frozenExtraTimeframes: ["1h"],
      pairedSpotInstrumentId: "BINANCE:BTC-USDT",
      pairedSpotBars: [spotBar],
    });
    expect(snap.frozenExtraTimeframes).toEqual(["1h"]);
    expect(snap.pairedSpotBars).toHaveLength(1);

    const datasetCheck: HistoricalRangeDataset = {
      instrument: InstrumentSchema.parse({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        venue: "binance_usdm",
        symbol: "BTC/USDT:USDT",
        baseAsset: "BTC",
        quoteAsset: "USDT",
        contractType: "perpetual",
        priceTick: "0.1",
        qtyStep: "0.001",
        priceScale: 1,
        qtyScale: 3,
        active: true,
      }),
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_003_600_000,
      cutoffTs: 1_700_003_600_000,
      bars: [],
      executionBars1m: [],
      executionBarRevisions1m: [spotBar],
      fundingRates: [],
      markPrices: [],
      indexPrices: [],
    };
    expect(datasetCheck.executionBarRevisions1m).toHaveLength(1);
  });
});
