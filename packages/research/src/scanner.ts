import { existsSync } from "node:fs";
import path from "node:path";
import {
  NOOP_HEALTH_REPORTER,
  assertDecimalStr,
  liquidationDedupKey,
  type BarRecord,
  type DataFoundationPort,
  type DecimalStr,
  type DerivativeRecord,
  type HealthReporter,
  type Instrument,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
  type PluginDescriptor,
  type PluginKind,
  type PointInTimeView,
  type Timeframe,
} from "@talaria/types";
import { PluginRegistry } from "@talaria/core";
import {
  TalariaDataFoundation,
  barCloseTs,
  getVenueCapability,
  timeframeToMs,
  type HistoricalQueryOptions,
  type MarketFeed,
} from "@talaria/data-foundation";
import {
  computeBarCloseTs,
  createPluginReadonlyContext,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
} from "@talaria/plugin-sdk";
import {
  attachExtraTimeframeBars,
  executeFutureAppendInvariance,
  executeLookAheadAudit,
  findPitViolations,
  resolveSelectedPlugins,
  type SelectedAuditPlugin,
} from "./audit.js";
import { evaluateScanCoverage, resolvePluginDataRequirements } from "./coverage-guard.js";
import { toFinDecimal } from "./decimal-stats.js";
import {
  evaluateIndicatorConditionReaction,
  evaluateSignalEmissionReaction,
  evaluateStructureOverlayReaction,
  hasForwardStructureProjection,
  isEvaluableStructureKind,
  summarizeHits,
} from "./evaluator.js";
import {
  evaluateIndicatorConditionsOnBar,
  resolveIndicatorConditionsPlan,
  seriesInstanceCacheKey,
} from "./indicator-condition.js";
import type {
  FutureAppendInvarianceRequest,
  HistoricalScanReport,
  HistoricalScanRequest,
  LookAheadAuditReport,
  LookAheadAuditRequest,
  PluginScanBreakdown,
  ResearchScanExecutionOptions,
  ResearchScannerOptions,
  ScanHitRecord,
} from "./types.js";

const DEFAULT_HORIZON_BARS = 10;
const DEFAULT_WARMUP_BARS = 100;
const DEFAULT_TOUCH_TOLERANCE_PCT = assertDecimalStr("0.001");
const DEFAULT_DISCOVERY_PAGE_SIZE = 10_000;
const DEFAULT_MAX_DISCOVERY_BARS = 2_000_000;
const SCAN_YIELD_INTERVAL_BARS = 32;

export class ResearchScanCancelledError extends Error {
  constructor(message = "Historical scan cancelled") {
    super(message);
    this.name = "ResearchScanCancelledError";
  }
}

function overlayDedupSignature(overlay: ChartOverlayPrimitive): string {
  switch (overlay.geometry.kind) {
    case "key_level":
      return `${overlay.key}|${overlay.geometry.price}|${overlay.geometry.startTs ?? ""}`;
    case "zone":
      return `${overlay.key}|${overlay.geometry.lowerPrice}|${overlay.geometry.upperPrice}|${overlay.geometry.startTs}`;
    default:
      return overlay.key;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ResearchScanCancelledError("Historical scan cancelled");
  }
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function computeHorizonBeforeTs(endTs: number, timeframe: Timeframe, horizonBars: number): number {
  if (timeframe !== "1M") {
    const tfMs = timeframeToMs(timeframe);
    const offset = (horizonBars + 1) * tfMs;
    return Number.MAX_SAFE_INTEGER - endTs < offset ? Number.MAX_SAFE_INTEGER : endTs + offset;
  }
  let cursor = endTs;
  for (let i = 0; i < horizonBars + 1; i += 1) {
    cursor = barCloseTs(cursor, timeframe);
  }
  return cursor;
}

function filterCausalItems<T extends { readonly tsEvent: number; readonly tsAvailable: number }>(
  items: readonly T[],
  cutoffTs: number,
  maxEventTs: number,
  extraCheck?: (item: T) => boolean,
): readonly T[] {
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (
      item.tsAvailable > cutoffTs ||
      item.tsEvent > maxEventTs ||
      (extraCheck !== undefined && !extraCheck(item))
    ) {
      return items.filter(
        (entry) =>
          entry.tsAvailable <= cutoffTs &&
          entry.tsEvent <= maxEventTs &&
          (extraCheck === undefined || extraCheck(entry)),
      );
    }
  }
  return items;
}

function applyCausalViewBounds(
  view: PointInTimeView,
  barTsEvent: number,
  maxEventTs: number,
  cutoffTs: number,
): PointInTimeView {
  const bars = filterCausalItems(view.bars, cutoffTs, barTsEvent, (b) => b.isClosed);
  const derivatives = filterCausalItems(view.derivatives, cutoffTs, maxEventTs);
  const liquidations = view.liquidations
    ? filterCausalItems(view.liquidations, cutoffTs, maxEventTs)
    : undefined;
  const orderBookSummaries = view.orderBookSummaries
    ? filterCausalItems(view.orderBookSummaries, cutoffTs, maxEventTs)
    : undefined;
  let extraTimeframeBars = view.extraTimeframeBars;
  let extraChanged = false;
  if (view.extraTimeframeBars) {
    const causalCloseLimit = Math.min(cutoffTs, maxEventTs + 1);
    const boundedExtra: Partial<Record<Timeframe, readonly BarRecord[]>> = {};
    for (const [tfKey, extraBars] of Object.entries(view.extraTimeframeBars)) {
      if (!extraBars) {
        continue;
      }
      const tf = tfKey as Timeframe;
      const filtered = filterCausalItems(
        extraBars,
        cutoffTs,
        maxEventTs,
        (b) => b.isClosed && computeBarCloseTs(b.tsEvent, tf) <= causalCloseLimit,
      );
      if (filtered !== extraBars) {
        extraChanged = true;
      }
      boundedExtra[tf] = filtered;
    }
    if (extraChanged) {
      extraTimeframeBars = boundedExtra;
    }
  }

  if (
    bars === view.bars &&
    derivatives === view.derivatives &&
    liquidations === view.liquidations &&
    orderBookSummaries === view.orderBookSummaries &&
    !extraChanged
  ) {
    return view;
  }

  return {
    ...view,
    bars,
    derivatives,
    ...(liquidations !== undefined ? { liquidations } : {}),
    ...(orderBookSummaries !== undefined ? { orderBookSummaries } : {}),
    ...(extraTimeframeBars !== undefined ? { extraTimeframeBars } : {}),
  };
}

/**
 * Guard feed that guarantees a DataFoundation opened by ResearchScanner never initiates
 * any network requests or historical exchange fetches.
 */
const READONLY_NOOP_FEED: MarketFeed = {
  async fetchHistoricalBars(_inst, _tf, _opts: HistoricalQueryOptions) {
    throw new Error("Read-only ResearchScanner cannot fetch historical bars from live feeds");
  },
  async fetchHistoricalDerivatives() {
    throw new Error("Read-only ResearchScanner cannot fetch derivatives from live feeds");
  },
  async *streamBars() {
    throw new Error("Read-only ResearchScanner cannot open live bar streams");
  },
  async *streamDerivatives() {
    throw new Error("Read-only ResearchScanner cannot open live derivative streams");
  },
  async close() {},
};

export function assertPitViewIntegrity(view: PointInTimeView, cutoffTs: number): void {
  const violations = findPitViolations(view, cutoffTs);
  if (violations.length > 0) {
    throw new Error(`Look-ahead violation in PointInTimeView: ${violations[0]}`);
  }
}

export class ResearchScanner {
  private readonly dataFoundation: DataFoundationPort;
  private readonly ownsDataFoundation: boolean;
  private readonly healthReporter: HealthReporter;
  private readonly now: () => number;
  private readonly discoveryPageSize: number;
  private readonly maxDiscoveryBars: number;
  readonly registry: PluginRegistry;
  private initialized = false;

  constructor(options: ResearchScannerOptions) {
    this.healthReporter = options.healthReporter ?? NOOP_HEALTH_REPORTER;
    this.now = options.now ?? (() => Date.now());
    this.discoveryPageSize = options.discoveryPageSize ?? DEFAULT_DISCOVERY_PAGE_SIZE;
    this.maxDiscoveryBars = options.maxDiscoveryBars ?? DEFAULT_MAX_DISCOVERY_BARS;
    if (!Number.isInteger(this.discoveryPageSize) || this.discoveryPageSize < 1) {
      throw new RangeError(
        `discoveryPageSize must be a positive integer, got: ${this.discoveryPageSize}`,
      );
    }
    if (!Number.isInteger(this.maxDiscoveryBars) || this.maxDiscoveryBars < 1) {
      throw new RangeError(
        `maxDiscoveryBars must be a positive integer, got: ${this.maxDiscoveryBars}`,
      );
    }

    if (options.dataFoundation) {
      this.dataFoundation = options.dataFoundation;
      this.ownsDataFoundation = false;
    } else if (options.dataDir) {
      const resolvedDir = path.resolve(options.dataDir);
      if (!existsSync(resolvedDir)) {
        throw new Error(`Data directory does not exist: ${resolvedDir}`);
      }
      this.dataFoundation = new TalariaDataFoundation({
        dataDir: resolvedDir,
        feed: READONLY_NOOP_FEED,
        readOnly: true,
        now: options.now,
      });
      this.ownsDataFoundation = true;
    } else {
      throw new TypeError("ResearchScanner requires either dataDir or dataFoundation");
    }

    if (options.registry) {
      this.registry = options.registry;
      if (options.includeClassicIndicators === true) {
        this.registry.registerClassicPlugins();
      }
    } else {
      this.registry = new PluginRegistry({
        ...(options.pluginsDir ? { pluginsDir: options.pluginsDir } : {}),
        includeClassic: options.includeClassicIndicators !== false,
      });
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    if (this.registry.getPluginsDir()) {
      await this.registry.reload();
    }
    this.initialized = true;
  }

  /**
   * Lists all mounted plugins (both classic `classic.<type>` indicators and custom `Plugin`s).
   */
  async listPlugins(): Promise<readonly PluginDescriptor[]> {
    await this.initialize();
    return this.registry.listWithMetadata().map(({ plugin, origin, removable }) => {
      const manifestClassic = (plugin.manifest as { readonly classic?: boolean }).classic;
      return {
        manifest: plugin.manifest,
        config: null,
        origin,
        removable,
        ...(manifestClassic !== undefined ? { classic: manifestClassic } : {}),
      };
    });
  }

  async close(): Promise<void> {
    if (this.ownsDataFoundation) {
      const candidate = this.dataFoundation as { close?: () => Promise<void> };
      if (typeof candidate.close === "function") {
        await candidate.close();
      }
    }
  }

  private async loadDiscoveryData(params: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly startTs: number;
    readonly endTs: number;
    readonly horizonBars: number;
    readonly warmupBars: number;
    readonly includeDerivatives: boolean;
    readonly includeLiquidations: boolean;
    readonly includeOrderBookSummaries: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly instrument: Instrument;
    readonly bars: readonly BarRecord[];
    readonly derivatives: readonly DerivativeRecord[];
    readonly liquidations: readonly LiquidationRecord[];
    readonly orderBookSummaries: readonly OrderBookSummaryRecord[];
    readonly truncated: boolean;
  }> {
    const {
      instrumentId,
      timeframe,
      startTs,
      endTs,
      horizonBars,
      warmupBars,
      includeDerivatives,
      includeLiquidations,
      includeOrderBookSummaries,
    } = params;
    const instrument = this.dataFoundation.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }

    const barsByTs = new Map<number, BarRecord>();
    const derivsByKey = new Map<string, DerivativeRecord>();
    const liqsByKey = new Map<string, LiquidationRecord>();
    const obsByKey = new Map<string, OrderBookSummaryRecord>();

    const minWarmupNeeded = Math.max(1, warmupBars);
    let beforeTs = computeHorizonBeforeTs(endTs, timeframe, horizonBars);
    let warmupCount = 0;
    let truncated = false;
    let pageIdx = 0;

    while (true) {
      throwIfAborted(params.signal);
      const remainingBudget = this.maxDiscoveryBars - barsByTs.size;
      if (remainingBudget <= 0) {
        truncated = true;
        break;
      }
      const pageLimit = Math.min(this.discoveryPageSize, remainingBudget);

      if (pageIdx > 0) {
        await yieldToEventLoop();
        throwIfAborted(params.signal);
      }
      pageIdx += 1;

      const pageView = await this.dataFoundation.queryPit({
        instrumentId,
        timeframe,
        cutoffTs: Number.MAX_SAFE_INTEGER,
        limitBars: pageLimit,
        beforeTs,
        ...(beforeTs > 0 ? { maxEventTs: beforeTs - 1 } : {}),
        includeDerivatives,
        includeLiquidations,
        includeOrderBookSummaries,
      });

      if (pageView.bars.length === 0) {
        break;
      }

      let oldestRawTs = Number.POSITIVE_INFINITY;
      for (const bar of pageView.bars) {
        if (bar.tsEvent < oldestRawTs) {
          oldestRawTs = bar.tsEvent;
        }
        if (!bar.isClosed || bar.tsEvent >= beforeTs) {
          continue;
        }
        const existing = barsByTs.get(bar.tsEvent);
        if (!existing) {
          barsByTs.set(bar.tsEvent, bar);
          if (bar.tsEvent < startTs) {
            warmupCount += 1;
          }
        } else if (
          bar.tsAvailable > existing.tsAvailable ||
          (bar.tsAvailable === existing.tsAvailable &&
            (bar.revision ?? 0) >= (existing.revision ?? 0))
        ) {
          barsByTs.set(bar.tsEvent, bar);
        }
      }

      for (const d of pageView.derivatives) {
        const key = `${d.instrumentId}:${d.kind}:${d.granularity ?? ""}:${d.tsEvent}`;
        const existing = derivsByKey.get(key);
        if (
          !existing ||
          d.tsAvailable > existing.tsAvailable ||
          (d.tsAvailable === existing.tsAvailable &&
            (d.revision ?? 0) >= (existing.revision ?? 0))
        ) {
          derivsByKey.set(key, d);
        }
      }

      for (const l of pageView.liquidations ?? []) {
        const key = liquidationDedupKey(l);
        const existing = liqsByKey.get(key);
        if (
          !existing ||
          l.tsAvailable > existing.tsAvailable ||
          (l.tsAvailable === existing.tsAvailable &&
            (l.revision ?? 0) >= (existing.revision ?? 0))
        ) {
          liqsByKey.set(key, l);
        }
      }

      for (const o of pageView.orderBookSummaries ?? []) {
        const key = `${o.instrumentId}|${o.tsEvent}`;
        const existing = obsByKey.get(key);
        if (
          !existing ||
          o.tsAvailable > existing.tsAvailable ||
          (o.tsAvailable === existing.tsAvailable &&
            (o.revision ?? 0) >= (existing.revision ?? 0))
        ) {
          obsByKey.set(key, o);
        }
      }

      if (warmupCount >= minWarmupNeeded) {
        break;
      }
      if (pageView.bars.length < pageLimit) {
        break;
      }
      if (!Number.isFinite(oldestRawTs) || oldestRawTs >= beforeTs || oldestRawTs <= 0) {
        break;
      }
      if (barsByTs.size >= this.maxDiscoveryBars) {
        truncated = true;
        break;
      }
      beforeTs = oldestRawTs;
    }

    return {
      instrument,
      bars: Array.from(barsByTs.values()).sort((a, b) => a.tsEvent - b.tsEvent),
      derivatives: Array.from(derivsByKey.values()).sort((a, b) => a.tsEvent - b.tsEvent),
      liquidations: Array.from(liqsByKey.values()).sort((a, b) => a.tsEvent - b.tsEvent),
      orderBookSummaries: Array.from(obsByKey.values()).sort((a, b) => a.tsEvent - b.tsEvent),
      truncated,
    };
  }

  async scan(
    request: HistoricalScanRequest,
    executionOptions?: ResearchScanExecutionOptions,
  ): Promise<HistoricalScanReport> {
    const signal = executionOptions?.signal;
    const onProgress = executionOptions?.onProgress;
    const scanStreamKey = `research:scan:${request.instrumentId}:${request.timeframe}`;
    throwIfAborted(signal);
    await this.initialize();
    throwIfAborted(signal);

    try {
      return await this.executeScan(request, scanStreamKey, signal, onProgress);
    } catch (error) {
      if (!(error instanceof ResearchScanCancelledError)) {
        const msg = error instanceof Error ? error.message : String(error);
        const nowTs = this.now();
        this.healthReporter.reportAnomaly({
          code: "RESEARCH_SCAN_FAILED",
          category: "plugin",
          severity: "error",
          sourceLayer: "research",
          instrumentId: request.instrumentId,
          streamKey: scanStreamKey,
          ts: nowTs,
          message: `Research scan failed for ${request.instrumentId} (${request.timeframe}): ${msg}`,
          metadata: { componentId: "research:scanner", timeframe: request.timeframe },
        });
        this.healthReporter.recordComponentCheck({
          componentId: "research:scanner",
          sourceLayer: "research",
          status: "fail",
          checkedTs: nowTs,
          instrumentId: request.instrumentId,
          streamKey: scanStreamKey,
          message: msg,
        });
      }
      throw error;
    }
  }

  private async executeScan(
    request: HistoricalScanRequest,
    scanStreamKey: string,
    signal: AbortSignal | undefined,
    onProgress: ((progress: { readonly barsProcessed: number; readonly totalBars: number }) => void) | undefined,
  ): Promise<HistoricalScanReport> {

    const horizonBars = request.horizonBars ?? DEFAULT_HORIZON_BARS;
    const warmupBars = request.warmupBars ?? DEFAULT_WARMUP_BARS;
    const touchTolerancePct = assertDecimalStr(
      request.touchTolerancePct ?? DEFAULT_TOUCH_TOLERANCE_PCT,
    );

    if (!Number.isInteger(horizonBars) || horizonBars < 1) {
      throw new RangeError(`horizonBars must be a positive integer, got: ${horizonBars}`);
    }
    if (!Number.isInteger(warmupBars) || warmupBars < 0) {
      throw new RangeError(`warmupBars must be a non-negative integer, got: ${warmupBars}`);
    }
    const tolDec = toFinDecimal(touchTolerancePct);
    if (tolDec.lt("0") || tolDec.gt("100")) {
      throw new RangeError(
        `touchTolerancePct must be between 0 and 100, got: ${touchTolerancePct}`,
      );
    }
    if (request.endTs < request.startTs) {
      throw new RangeError(
        `endTs (${request.endTs}) must be >= startTs (${request.startTs})`,
      );
    }

    const conditionPlan = resolveIndicatorConditionsPlan(
      this.registry,
      request.indicatorConditions,
    );
    const hasConditions = conditionPlan.entries.length > 0;
    const selectedPlugins =
      request.pluginIds !== undefined || !hasConditions
        ? resolveSelectedPlugins(this.registry, request.pluginIds, request.pluginParams)
        : [];

    const requirementPluginMap = new Map<string, SelectedAuditPlugin>();
    for (const item of selectedPlugins) {
      requirementPluginMap.set(
        seriesInstanceCacheKey(item.plugin.manifest.id, item.params),
        item,
      );
    }
    for (const spec of conditionPlan.uniqueSeriesSpecs) {
      if (!requirementPluginMap.has(spec.specKey)) {
        requirementPluginMap.set(spec.specKey, {
          plugin: spec.plugin,
          params: spec.params,
        });
      }
    }
    const requirements = resolvePluginDataRequirements(
      Array.from(requirementPluginMap.values()),
      request.timeframe,
    );

    const discovery = await this.loadDiscoveryData({
      instrumentId: request.instrumentId,
      timeframe: request.timeframe,
      startTs: request.startTs,
      endTs: request.endTs,
      horizonBars,
      warmupBars,
      includeDerivatives: requirements.needsDerivatives,
      includeLiquidations: requirements.needsLiquidations,
      includeOrderBookSummaries: requirements.needsOrderBookSummaries,
      signal,
    });
    throwIfAborted(signal);
    const allBars = discovery.bars;
    const scanIndices: number[] = [];
    const scanBars: BarRecord[] = [];
    for (let i = 0; i < allBars.length; i += 1) {
      const bar = allBars[i]!;
      const ts = bar.tsEvent;
      if (ts >= request.startTs && ts <= request.endTs) {
        scanIndices.push(i);
        scanBars.push(bar);
      }
    }
    const totalBars = scanIndices.length;
    onProgress?.({ barsProcessed: 0, totalBars });

    const venueCapability = this.dataFoundation.getVenueCapability
      ? this.dataFoundation.getVenueCapability(discovery.instrument.venue)
      : getVenueCapability(discovery.instrument.venue);
    const localDatasets = this.dataFoundation.listLocalDatasets
      ? await this.dataFoundation.listLocalDatasets()
      : undefined;
    const localDataset = localDatasets?.find(
      (d) =>
        d.instrumentId === discovery.instrument.instrumentId &&
        d.venue === discovery.instrument.venue,
    );
    const isArchived = this.dataFoundation.isArchivedInstrument
      ? this.dataFoundation.isArchivedInstrument(discovery.instrument.instrumentId)
      : undefined;
    const microstructureCoverage = this.dataFoundation.getMicrostructureCoverage
      ? this.dataFoundation.getMicrostructureCoverage(discovery.instrument.instrumentId)
      : undefined;

    const latestKnownBarTs =
      localDataset?.timeframes.find((tf) => tf.timeframe === request.timeframe)?.latestBarTs ??
      (allBars.length > 0 ? allBars[allBars.length - 1]!.tsEvent : 0);
    const referenceNowTs =
      request.referenceTs ??
      Math.max(
        this.now(),
        request.endTs,
        latestKnownBarTs,
        localDataset?.latestDerivativeTs ?? 0,
      );

    const warnings = evaluateScanCoverage({
      instrument: discovery.instrument,
      timeframe: request.timeframe,
      startTs: request.startTs,
      endTs: request.endTs,
      allBars,
      scanBars,
      discoveryDerivatives: discovery.derivatives,
      discoveryLiquidations: discovery.liquidations,
      discoveryOrderBookSummaries: discovery.orderBookSummaries,
      requirements,
      venueCapability,
      localDataset,
      isArchived,
      microstructureCoverage,
      referenceNowTs,
    });
    if (discovery.truncated) {
      warnings.push({
        code: "PARTIAL_BAR_COVERAGE",
        severity: "warning",
        instrumentId: discovery.instrument.instrumentId,
        venue: discovery.instrument.venue,
        dataKind: "bars",
        pluginIds:
          requirements.allPluginIds.length > 0 ? [...requirements.allPluginIds] : ["*"],
        requestedStartTs: request.startTs,
        requestedEndTs: request.endTs,
        ...(allBars.length > 0 ? { localEarliestTs: allBars[0]!.tsEvent } : {}),
        ...(allBars.length > 0 ? { localLatestTs: allBars[allBars.length - 1]!.tsEvent } : {}),
        message: `Discovery bar loading was truncated after reaching the safety cap of ${this.maxDiscoveryBars} bars; earlier bars in [${request.startTs}..${request.endTs}] may be omitted.`,
      });
    }

    const seenOverlayKeysByPlugin = new Map<string, Set<string>>();
    const seenSignalKeysByPlugin = new Map<string, Set<string>>();
    const hitsByPlugin = new Map<string, ScanHitRecord[]>();
    const barsEvaluatedByPlugin = new Map<string, number>();
    const pluginKindById = new Map<string, PluginKind>();

    for (const { plugin } of selectedPlugins) {
      seenOverlayKeysByPlugin.set(plugin.manifest.id, new Set());
      seenSignalKeysByPlugin.set(plugin.manifest.id, new Set());
      hitsByPlugin.set(plugin.manifest.id, []);
      barsEvaluatedByPlugin.set(plugin.manifest.id, 0);
      pluginKindById.set(plugin.manifest.id, plugin.manifest.kind);
    }
    for (const entry of conditionPlan.entries) {
      if (!hitsByPlugin.has(entry.primaryPluginId)) {
        hitsByPlugin.set(entry.primaryPluginId, []);
        barsEvaluatedByPlugin.set(entry.primaryPluginId, 0);
        pluginKindById.set(entry.primaryPluginId, entry.primaryPluginKind);
      }
    }

    // Prime seen overlay/signal keys from the bar immediately preceding [startTs, endTs]
    // so pre-window warmup structures are not attributed to the first scanned bar.
    if (selectedPlugins.length > 0 && scanIndices.length > 0 && scanIndices[0]! > 0) {
      const preBar = allBars[scanIndices[0]! - 1]!;
      const preMaxEventTs = barCloseTs(preBar.tsEvent, request.timeframe) - 1;
      const preLimitBars = Math.max(1, warmupBars);
      const preBaseView = await this.dataFoundation.queryPit({
        instrumentId: request.instrumentId,
        timeframe: request.timeframe,
        cutoffTs: preBar.tsAvailable,
        maxEventTs: preMaxEventTs,
        limitBars: preLimitBars,
        includeDerivatives: requirements.needsDerivatives,
        includeLiquidations: requirements.needsLiquidations,
        includeOrderBookSummaries: requirements.needsOrderBookSummaries,
      });
      const preView = await attachExtraTimeframeBars({
        dataFoundation: this.dataFoundation,
        view: preBaseView,
        extraTimeframes: requirements.extraTimeframes,
        limitBars: preLimitBars,
        maxCloseTs: preMaxEventTs + 1,
      });
      assertPitViewIntegrity(preView, preBar.tsAvailable);
      const causalPreView = applyCausalViewBounds(
        preView,
        preBar.tsEvent,
        preMaxEventTs,
        preBar.tsAvailable,
      );
      const preCtx = createPluginReadonlyContext(causalPreView);

      for (const { plugin, params } of selectedPlugins) {
        const result = plugin.compute(preCtx, params);
        const overlays = plugin.describeChartOverlays
          ? plugin.describeChartOverlays(result)
          : (result.overlays ?? []);
        const seenOverlays = seenOverlayKeysByPlugin.get(plugin.manifest.id)!;
        for (const ov of overlays) {
          seenOverlays.add(overlayDedupSignature(ov));
        }
        const seenSignals = seenSignalKeysByPlugin.get(plugin.manifest.id)!;
        for (const sig of result.signals ?? []) {
          if (sig.tsEvent > preMaxEventTs) {
            continue;
          }
          const structKey =
            typeof sig.metadata?.structureKey === "string" ? sig.metadata.structureKey : "";
          seenSignals.add(`${sig.signalName}:${sig.tsEvent}:${sig.direction}:${structKey}`);
        }
      }
    }

    const allHits: ScanHitRecord[] = [];
    const progressStep =
      totalBars > 0
        ? Math.max(1, Math.min(SCAN_YIELD_INTERVAL_BARS, Math.floor(totalBars / 4) || 1))
        : 1;

    for (let stepIdx = 0; stepIdx < scanIndices.length; stepIdx += 1) {
      throwIfAborted(signal);
      if (stepIdx > 0 && stepIdx % SCAN_YIELD_INTERVAL_BARS === 0) {
        await yieldToEventLoop();
        throwIfAborted(signal);
      }
      const pos = scanIndices[stepIdx]!;
      const bar = allBars[pos]!;
      const barMaxEventTs = barCloseTs(bar.tsEvent, request.timeframe) - 1;
      const stepLimitBars = warmupBars + stepIdx + 1;
      const basePitView = await this.dataFoundation.queryPit({
        instrumentId: request.instrumentId,
        timeframe: request.timeframe,
        cutoffTs: bar.tsAvailable,
        maxEventTs: barMaxEventTs,
        limitBars: stepLimitBars,
        includeDerivatives: requirements.needsDerivatives,
        includeLiquidations: requirements.needsLiquidations,
        includeOrderBookSummaries: requirements.needsOrderBookSummaries,
      });
      const pitView = await attachExtraTimeframeBars({
        dataFoundation: this.dataFoundation,
        view: basePitView,
        extraTimeframes: requirements.extraTimeframes,
        limitBars: stepLimitBars,
        maxCloseTs: barMaxEventTs + 1,
      });
      assertPitViewIntegrity(pitView, bar.tsAvailable);
      const causalPitView = applyCausalViewBounds(
        pitView,
        bar.tsEvent,
        barMaxEventTs,
        bar.tsAvailable,
      );

      const ctx = createPluginReadonlyContext(causalPitView);
      const forwardBars = allBars.slice(pos + 1, pos + 1 + horizonBars);
      const computedCache = new Map<string, PluginComputedResult>();
      const evaluatedPluginsThisBar = new Set<string>();

      for (const { plugin, params } of selectedPlugins) {
        const pluginId = plugin.manifest.id;
        evaluatedPluginsThisBar.add(pluginId);

        const cacheKey = seriesInstanceCacheKey(pluginId, params);
        let result = computedCache.get(cacheKey);
        if (!result) {
          result = plugin.compute(ctx, params);
          computedCache.set(cacheKey, result);
        }
        const overlays = plugin.describeChartOverlays
          ? plugin.describeChartOverlays(result)
          : (result.overlays ?? []);

        const seenOverlays = seenOverlayKeysByPlugin.get(pluginId)!;
        const pluginHits = hitsByPlugin.get(pluginId)!;

        for (const overlay of overlays) {
          const overlaySig = overlayDedupSignature(overlay);
          if (seenOverlays.has(overlaySig)) {
            continue;
          }
          seenOverlays.add(overlaySig);
          if (
            !isEvaluableStructureKind(overlay.kind) ||
            !hasForwardStructureProjection(overlay.geometry, bar.tsEvent)
          ) {
            continue;
          }
          const hit = evaluateStructureOverlayReaction({
            pluginId,
            pluginKind: plugin.manifest.kind,
            overlay,
            activationBar: bar,
            forwardBars,
            touchTolerancePct,
          });
          pluginHits.push(hit);
          allHits.push(hit);
        }

        const seenSignals = seenSignalKeysByPlugin.get(pluginId)!;
        for (const signal of result.signals ?? []) {
          if (signal.tsEvent > barMaxEventTs) {
            continue;
          }
          const structKey =
            typeof signal.metadata?.structureKey === "string"
              ? signal.metadata.structureKey
              : "";
          const sigKey = `${signal.signalName}:${signal.tsEvent}:${signal.direction}:${structKey}`;
          if (seenSignals.has(sigKey)) {
            continue;
          }
          seenSignals.add(sigKey);
          if (signal.tsEvent < request.startTs || signal.tsEvent > request.endTs) {
            continue;
          }
          const hit = evaluateSignalEmissionReaction({
            pluginId,
            pluginKind: plugin.manifest.kind,
            signal,
            activationBar: bar,
            forwardBars,
            touchTolerancePct,
          });
          pluginHits.push(hit);
          allHits.push(hit);
        }
      }

      if (hasConditions) {
        const currIdx = ctx.bars.findIndex((b) => b.tsEvent === bar.tsEvent);
        if (currIdx >= 0) {
          const currBar = ctx.bars[currIdx]!;
          const prevBar = currIdx > 0 ? ctx.bars[currIdx - 1] : undefined;
          for (const entry of conditionPlan.entries) {
            evaluatedPluginsThisBar.add(entry.primaryPluginId);
          }
          const matchedConditions = evaluateIndicatorConditionsOnBar({
            plan: conditionPlan,
            ctx,
            currBar,
            prevBar,
            computedCache,
          });
          for (const matched of matchedConditions) {
            const hit = evaluateIndicatorConditionReaction({
              pluginId: matched.entry.primaryPluginId,
              pluginKind: matched.entry.primaryPluginKind,
              conditionKey: matched.entry.conditionKey,
              title: matched.entry.title,
              condition: matched.entry.condition,
              activationBar: bar,
              forwardBars,
            });
            hitsByPlugin.get(matched.entry.primaryPluginId)!.push(hit);
            allHits.push(hit);
          }
        }
      }

      for (const pluginId of evaluatedPluginsThisBar) {
        barsEvaluatedByPlugin.set(pluginId, (barsEvaluatedByPlugin.get(pluginId) ?? 0) + 1);
      }

      const barsProcessed = stepIdx + 1;
      if (barsProcessed % progressStep === 0 || barsProcessed === totalBars) {
        onProgress?.({ barsProcessed, totalBars });
      }
    }

    throwIfAborted(signal);
    if (totalBars === 0) {
      onProgress?.({ barsProcessed: 0, totalBars: 0 });
    }

    const byPlugin: Record<string, PluginScanBreakdown> = {};
    for (const [pluginId, pluginHits] of hitsByPlugin.entries()) {
      byPlugin[pluginId] = {
        pluginId,
        pluginKind: pluginKindById.get(pluginId) ?? "indicator",
        barsEvaluated: barsEvaluatedByPlugin.get(pluginId) ?? 0,
        summary: summarizeHits(pluginHits),
      };
    }

    const nowTs = this.now();
    this.healthReporter.resolveAnomaly({
      code: "RESEARCH_SCAN_FAILED",
      venue: discovery.instrument.venue,
      instrumentId: request.instrumentId,
      streamKey: scanStreamKey,
      immediate: true,
      reason: "scan_completed",
      ts: nowTs,
    });
    if (warnings.length > 0) {
      this.healthReporter.reportAnomaly({
        code: "RESEARCH_COVERAGE_GAP",
        category: "data_integrity",
        severity: "warn",
        sourceLayer: "research",
        venue: discovery.instrument.venue,
        instrumentId: request.instrumentId,
        streamKey: scanStreamKey,
        ts: nowTs,
        message: warnings[0]!.message,
        metadata: {
          componentId: "research:scanner",
          warningCount: warnings.length,
          warningCodes: warnings.map((w) => w.code),
        },
      });
      this.healthReporter.recordComponentCheck({
        componentId: "research:scanner",
        sourceLayer: "research",
        status: "warn",
        checkedTs: nowTs,
        venue: discovery.instrument.venue,
        instrumentId: request.instrumentId,
        streamKey: scanStreamKey,
        message: warnings[0]!.message,
      });
    } else {
      this.healthReporter.resolveAnomaly({
        code: "RESEARCH_COVERAGE_GAP",
        venue: discovery.instrument.venue,
        instrumentId: request.instrumentId,
        streamKey: scanStreamKey,
        immediate: true,
        reason: "coverage_complete",
        ts: nowTs,
      });
      this.healthReporter.recordComponentCheck({
        componentId: "research:scanner",
        sourceLayer: "research",
        status: "pass",
        checkedTs: nowTs,
        venue: discovery.instrument.venue,
        instrumentId: request.instrumentId,
        streamKey: scanStreamKey,
        message: `Scan completed cleanly for ${request.instrumentId} (${request.timeframe})`,
      });
    }

    return {
      instrumentId: request.instrumentId,
      timeframe: request.timeframe,
      startTs: request.startTs,
      endTs: request.endTs,
      barsScanned: scanIndices.length,
      horizonBars,
      warmupBars,
      touchTolerancePct,
      summary: summarizeHits(allHits),
      byPlugin,
      hits: allHits,
      warnings,
      truncated: discovery.truncated,
    };
  }

  async runLookAheadAudit(request: LookAheadAuditRequest): Promise<LookAheadAuditReport> {
    await this.initialize();
    const instrument = this.dataFoundation.instruments.get(request.instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${request.instrumentId}`);
    }
    const plugins = resolveSelectedPlugins(
      this.registry,
      request.pluginIds,
      request.pluginParams,
    );
    return executeLookAheadAudit({
      dataFoundation: this.dataFoundation,
      plugins,
      request,
    });
  }

  async auditFutureAppendInvariance(
    request: FutureAppendInvarianceRequest,
  ): Promise<LookAheadAuditReport> {
    await this.initialize();
    const plugins = resolveSelectedPlugins(
      this.registry,
      request.pluginIds,
      request.pluginParams,
    );
    return executeFutureAppendInvariance({
      pastDataFoundation: request.pastDataFoundation,
      extendedDataFoundation: request.extendedDataFoundation,
      plugins,
      instrumentId: request.instrumentId,
      timeframe: request.timeframe,
      cutoffTimestamps: request.cutoffTimestamps,
      ...(request.warmupBars !== undefined ? { warmupBars: request.warmupBars } : {}),
    });
  }
}

export function createResearchScanner(options: ResearchScannerOptions): ResearchScanner {
  return new ResearchScanner(options);
}
