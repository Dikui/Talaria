import { expectedBarCloseTs as barCloseTs } from "./chart-analytics.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Decimal } from "decimal.js";
import {
  DEFAULT_OVERLAY_EXTEND_RIGHT,
  MAX_PINNED_COLLECTORS,
  NOOP_HEALTH_READER,
  NOOP_HEALTH_REPORTER,
  OverlayLifecycleSchema,
  ScannerConfigSchema,
  UpdateScannerConfigInputSchema,
  addDec,
  assertDecimalStr,
  cmpDec,
  mulDec,
  resolveAlertStatus,
  resolveAlertTriggerOnce,
  resolveWatchlistAlertStatus,
  subDec,
  thesisAt,
  type AggregatedSignalCluster,
  type AlertCondition,
  type AlertRule,
  type AlertRuleStatus,
  type AlertTriggerEvent,
  type BarRecord,
  type ChartOverlay,
  type ChartOverlayGeometry,
  type ClimateSummaryProjection,
  type CoreEventStream,
  type CoreIndicatorPoint,
  type DataFoundationPort,
  type DecimalStr,
  type DeterministicCorePort,
  type DynamicCandidateEntry,
  type DynamicCandidatePool,
  type EvidenceSnapshot,
  type ExecutionSeam,
  type FreezeEvidenceSnapshotOptions,
  type HealthReader,
  type HealthReporter,
  type Instrument,
  type MarketBriefing,
  type MarketDataSeriesProjection,
  type MarketTickEvent,
  type MarketTickerSnapshot,
  type ObservationWatchlist,
  type OutputSource,
  type PitQueryOptions,
  type PluginConfig,
  type PluginInstanceDescriptor,
  type PluginSeriesRenderMeta,
  type PointInTimeView,
  type RealtimeSubscriptionOptions,
  type ScannerConfig,
  type SnapshotPluginContextEntry,
  type SnapshotReason,
  type SnapshotReplayInstance,
  type SnapshotReplayParameterSource,
  type SnapshotReplayPayload,
  type SnapshotReplaySignal,
  type SubAccountConfig,
  type SystemTradingModeInterval,
  type SystemTradingModeIntervalQuery,
  type SystemTradingModeTransition,
  type Timeframe,
  type UpdateScannerConfigInput,
  type WatchlistAlertBatchEvent,
  type WatchlistAlertCondition,
  type WatchlistAlertHit,
  type WatchlistAlertRule,
} from "@talaria/types";
import {
  createPluginReadonlyContext,
  resolveEffectivePluginDataRequirements,
  type PluginComputedResult,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";
import { resolveVerifiedInstrumentsFromVenues } from "./catalog-discovery.js";
import {
  CLIMATE_HUD_TIMEFRAMES,
  computeAggregatedSignals,
  computeClimateSummary,
  computeMarketDataSeries,
  resolvePairedCounterpartInstrument,
  type ClimateTimeframeInput,
} from "./chart-analytics.js";
import {
  isClassicPlugin,
  type ClassicAdaptedPlugin,
} from "./classic-adapter.js";
import {
  evaluateIndicatorAlertRules,
  type IndicatorRuleEvaluationMatch,
} from "./indicator-alert-evaluator.js";
import {
  createEmptyDynamicCandidatePool,
  evaluateDynamicCandidatePool,
} from "./market-scanner.js";
import {
  CoreStateStore,
  type AlertRuleListFilter,
  type BriefingListFilter,
  type HumanOverlayEditPatch,
  type OverlayListFilter,
  type WatchlistAlertRuleListFilter,
} from "./core-state-store.js";
import { WatchlistAlertAggregator } from "./watchlist-alert-aggregator.js";
import type { WatchlistListFilter } from "./watchlist-store.js";
import { CoreEventStreamImpl } from "./event-stream.js";
import { DisabledExecutionSeam } from "./execution-seam.js";
import {
  ExecutionEngine,
  type PaperExecutionAdapter,
} from "./execution/index.js";
import { PluginRegistry, type PluginReloadSummary } from "./plugin-registry.js";

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const TIMEFRAME_DURATION_MS: Record<Timeframe, number> = {
  "1m": 60_000,
  "3m": 3 * 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 3_600_000,
  "2h": 2 * 3_600_000,
  "4h": 4 * 3_600_000,
  "6h": 6 * 3_600_000,
  "8h": 8 * 3_600_000,
  "12h": 12 * 3_600_000,
  "1d": 86_400_000,
  "3d": 3 * 86_400_000,
  "1w": 7 * 86_400_000,
  "1M": 30 * 86_400_000,
};

export { MAX_PINNED_COLLECTORS };
export const PINNED_COLLECTOR_TIMEFRAMES: readonly Timeframe[] = ["1m", "15m", "1h", "4h", "1d"];

export interface DeterministicCoreExecutionOptions {
  readonly enabled?: boolean;
  readonly ledgerDbPath?: string;
  readonly defaultSubAccount?: SubAccountConfig;
  readonly paperAdapter?: PaperExecutionAdapter;
  readonly allowLiveTrading?: boolean;
}

export interface DeterministicCoreOptions {
  readonly dataFoundation: DataFoundationPort;
  readonly registry?: PluginRegistry;
  readonly pluginsDir?: string;
  readonly userPluginsDir?: string;
  readonly includeClassicIndicators?: boolean;
  readonly dbPath?: string;
  readonly defaultLimitBars?: number;
  readonly defaultPluginEnabled?: boolean;
  readonly now?: () => number;
  readonly streamRetryBaseMs?: number;
  readonly maxStreamRetries?: number;
  readonly healthReporter?: HealthReporter;
  readonly healthReader?: HealthReader;
  readonly health?: HealthReporter & Partial<HealthReader>;
  readonly execution?: DeterministicCoreExecutionOptions;
  readonly enableMarketScanner?: boolean;
}

function resolveHealthReader(
  explicitReader?: HealthReader,
  combinedHealth?: HealthReporter & Partial<HealthReader>,
): HealthReader {
  if (explicitReader) {
    return explicitReader;
  }
  if (!combinedHealth) {
    return NOOP_HEALTH_READER;
  }
  if (
    typeof combinedHealth.getSummary === "function" &&
    typeof combinedHealth.listAnomalies === "function" &&
    typeof combinedHealth.getInstrumentHealth === "function" &&
    typeof combinedHealth.subscribe === "function"
  ) {
    return combinedHealth as HealthReader;
  }
  return {
    getSummary: () =>
      combinedHealth.getSummary ? combinedHealth.getSummary() : NOOP_HEALTH_READER.getSummary(),
    listAnomalies: (filter) =>
      combinedHealth.listAnomalies
        ? combinedHealth.listAnomalies(filter)
        : NOOP_HEALTH_READER.listAnomalies(filter),
    getInstrumentHealth: (instrumentId) =>
      combinedHealth.getInstrumentHealth
        ? combinedHealth.getInstrumentHealth(instrumentId)
        : NOOP_HEALTH_READER.getInstrumentHealth(instrumentId),
    subscribe: (listener) =>
      combinedHealth.subscribe
        ? combinedHealth.subscribe(listener)
        : NOOP_HEALTH_READER.subscribe(listener),
  };
}

export interface ChartStateOptions {
  readonly limitBars?: number;
  readonly includeDerivatives?: boolean;
  readonly persistOverlays?: boolean;
  readonly strictCutoff?: boolean;
  readonly localOnly?: boolean;
  readonly pluginIds?: readonly string[];
  readonly instances?: readonly PluginInstanceDescriptor[];
  /** When false, skips extra local 1d/4h/1h + paired spot queries for HUD climate summary (defaults to true on standalone read calls, false on persistOverlays ticks). */
  readonly includeClimate?: boolean;
}

export interface EmittedPluginSignal {
  readonly pluginId: string;
  readonly instanceId?: string;
  readonly signal: PluginSignalEmission;
}

export interface ChartStateProjection {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly cutoffTs: number;
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByPlugin?: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly instances?: readonly SnapshotReplayInstance[];
  readonly seriesByInstance?: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByInstance?: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly overlays: readonly ChartOverlay[];
  readonly signals: readonly EmittedPluginSignal[];
  readonly climateSummary?: ClimateSummaryProjection;
  readonly aggregatedSignals?: readonly AggregatedSignalCluster[];
  readonly marketDataSeries?: MarketDataSeriesProjection;
}

function stableJsonForSort(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonForSort(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `{${keys
      .filter((k) => rec[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableJsonForSort(rec[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sortSnapshotPluginContextEntries(
  entries: SnapshotPluginContextEntry[],
): SnapshotPluginContextEntry[] {
  return entries.sort((a, b) => {
    if (a.pluginId !== b.pluginId) {
      return a.pluginId < b.pluginId ? -1 : 1;
    }
    const ia = a.instanceId ?? "";
    const ib = b.instanceId ?? "";
    if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
    const pa = stableJsonForSort(a.params);
    const pb = stableJsonForSort(b.params);
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });
}

function resolvePluginSeriesMeta(
  plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>,
  params: Readonly<Record<string, unknown>>,
): Readonly<Record<string, PluginSeriesRenderMeta>> | undefined {
  const classicPlugin = plugin as Partial<ClassicAdaptedPlugin>;
  if (typeof classicPlugin.resolveSeriesSchema === "function") {
    const schema = classicPlugin.resolveSeriesSchema(params);
    return Object.keys(schema).length > 0 ? schema : undefined;
  }
  return plugin.manifest.seriesSchema;
}

function buildCoreSeriesPoints(result: PluginComputedResult): readonly CoreIndicatorPoint[] {
  const seriesMap = result.series;
  if (!seriesMap) {
    return [];
  }
  const byTs = new Map<number, Record<string, DecimalStr | null>>();
  for (const [seriesName, points] of Object.entries(seriesMap)) {
    for (const pt of points) {
      let row = byTs.get(pt.tsEvent);
      if (!row) {
        row = {};
        byTs.set(pt.tsEvent, row);
      }
      row[seriesName] = pt.value;
    }
  }
  return Array.from(byTs.entries())
    .sort(([a], [b]) => a - b)
    .map(([tsEvent, values]) => ({ tsEvent, values }));
}

function interpolateLinePrice(
  startTs: number,
  startPrice: DecimalStr,
  endTs: number,
  endPrice: DecimalStr,
  targetTs: number,
  extendRight: boolean,
  priceScaleMode: "linear" | "log" = "linear",
): DecimalStr | null {
  if (targetTs < startTs) return null;
  if (!extendRight && targetTs > endTs) return null;
  if (endTs === startTs) {
    return targetTs === startTs || extendRight ? startPrice : null;
  }

  const pStart = new FinDecimal(assertDecimalStr(startPrice));
  const pEnd = new FinDecimal(assertDecimalStr(endPrice));
  const dx = new FinDecimal(String(endTs - startTs));
  const dt = new FinDecimal(String(targetTs - startTs));

  let price: InstanceType<typeof FinDecimal>;
  if (priceScaleMode === "log" && pStart.gt("0") && pEnd.gt("0")) {
    const lnStart = pStart.ln();
    const lnEnd = pEnd.ln();
    price = lnStart.plus(lnEnd.minus(lnStart).times(dt).dividedBy(dx)).exp();
  } else {
    price = pStart.plus(pEnd.minus(pStart).times(dt).dividedBy(dx));
  }
  return assertDecimalStr(price.isZero() ? "0" : price.toFixed());
}

function isTsInRange(ts: number, startTs: number, endTs?: number): boolean {
  return ts >= startTs && (endTs === undefined || ts <= endTs);
}

function doesBarTouchBand(
  barLow: DecimalStr,
  barHigh: DecimalStr,
  bandLow: DecimalStr,
  bandHigh: DecimalStr,
  tolerance: DecimalStr,
): boolean {
  const lower = subDec(bandLow, tolerance);
  const upper = addDec(bandHigh, tolerance);
  return cmpDec(barLow, upper) <= 0 && cmpDec(barHigh, lower) >= 0;
}

function doesBarTouchOverlay(
  tick: MarketTickEvent,
  geometry: ChartOverlayGeometry,
  tolerance: DecimalStr,
  effectiveRange?: { readonly low: DecimalStr; readonly high: DecimalStr },
): boolean {
  const barLow = effectiveRange?.low ?? assertDecimalStr(tick.bar.low);
  const barHigh = effectiveRange?.high ?? assertDecimalStr(tick.bar.high);

  switch (geometry.kind) {
    case "key_level":
      if (!isTsInRange(tick.tsEvent, geometry.startTs, geometry.endTs)) return false;
      return doesBarTouchBand(barLow, barHigh, geometry.price, geometry.price, tolerance);
    case "zone":
    case "confluence_band":
      if (!isTsInRange(tick.tsEvent, geometry.startTs, geometry.endTs)) return false;
      return doesBarTouchBand(barLow, barHigh, geometry.lowerPrice, geometry.upperPrice, tolerance);
    case "annotation":
      if (tick.tsEvent < geometry.anchor.ts) return false;
      return doesBarTouchBand(
        barLow,
        barHigh,
        geometry.anchor.price,
        geometry.anchor.price,
        tolerance,
      );
    case "trendline": {
      const projected = interpolateLinePrice(
        geometry.start.ts,
        geometry.start.price,
        geometry.end.ts,
        geometry.end.price,
        tick.tsEvent,
        geometry.extendRight ?? DEFAULT_OVERLAY_EXTEND_RIGHT,
        geometry.priceScaleMode ?? "linear",
      );
      if (projected === null) return false;
      return doesBarTouchBand(barLow, barHigh, projected, projected, tolerance);
    }
    case "channel": {
      const mode = geometry.priceScaleMode ?? "linear";
      const extend = geometry.extendRight ?? DEFAULT_OVERLAY_EXTEND_RIGHT;
      const upper = interpolateLinePrice(
        geometry.upperStart.ts,
        geometry.upperStart.price,
        geometry.upperEnd.ts,
        geometry.upperEnd.price,
        tick.tsEvent,
        extend,
        mode,
      );
      const lower = interpolateLinePrice(
        geometry.lowerStart.ts,
        geometry.lowerStart.price,
        geometry.lowerEnd.ts,
        geometry.lowerEnd.price,
        tick.tsEvent,
        extend,
        mode,
      );
      if (upper === null || lower === null) return false;
      const bandLow = cmpDec(lower, upper) <= 0 ? lower : upper;
      const bandHigh = cmpDec(lower, upper) <= 0 ? upper : lower;
      return doesBarTouchBand(barLow, barHigh, bandLow, bandHigh, tolerance);
    }
    case "drawing":
      return false;
  }
}

export class DeterministicCore implements DeterministicCorePort {
  private readonly dataFoundation: DataFoundationPort;
  readonly registry: PluginRegistry;
  private readonly store: CoreStateStore;
  private readonly eventStreamImpl: CoreEventStreamImpl;
  readonly eventStream: CoreEventStream;
  readonly executionSeam: ExecutionSeam;
  readonly executionEngine: ExecutionEngine | null;
  private readonly defaultLimitBars: number;
  private readonly defaultPluginEnabled: boolean;
  private readonly now: () => number;
  private readonly streamRetryBaseMs: number;
  private readonly maxStreamRetries: number;
  private readonly healthReporter: HealthReporter;
  private readonly healthReader: HealthReader;

  private isClosed = false;
  private healthUnsubscribe: (() => void) | null = null;
  private readonly failingPluginKeys = new Set<string>();
  private readonly alertPausedInstruments = new Set<string>();
  private queueTail: Promise<void> = Promise.resolve();
  private readonly lastCloseByStream = new Map<string, DecimalStr>();
  private readonly lastCloseTsByStream = new Map<string, number>();
  private readonly lastBarExtremeByStream = new Map<
    string,
    { readonly tsEvent: number; readonly high: DecimalStr; readonly low: DecimalStr }
  >();
  private readonly lastTriggerTsByAlert: Map<string, number>;
  private readonly executionTickTimeframeByInstrument = new Map<string, Timeframe>();
  private readonly trackedViews = new Map<
    string,
    { readonly instrumentId: string; readonly timeframe: Timeframe; readonly cutoffTs: number }
  >();
  private readonly activeStreams = new Set<{ abort: () => void; done: Promise<void> }>();
  private readonly streamRetryTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly managedBarStreams = new Map<
    string,
    { readonly stop: () => void; readonly modeKey: string }
  >();
  private readonly managedDerivStreams = new Map<
    string,
    { readonly ac: AbortController; readonly modeKey: "auto" | "viewing" }
  >();
  private focusedStreamTargets: readonly {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
  }[] = [];
  private readonly lazyWarmupInFlight = new Map<string, Promise<number>>();
  private watchlistDirectStreamTargets = new Map<
    string,
    { readonly instrumentId: string; readonly timeframe: Timeframe }
  >();
  private readonly watchlistAlertAggregator: WatchlistAlertAggregator;
  private activeWatchlistAlertsByStreamKey = new Map<string, readonly WatchlistAlertRule[]>();
  private watchlistSyncVersion = 0;
  private readonly foundationUnsubscribers: Array<() => void> = [];
  private executionRoundUnsubscribe: (() => void) | null = null;
  private lastActiveRoundInstrumentKey = "";
  private readonly archivedRoundInstruments = new Set<string>();
  private readonly enableMarketScanner: boolean;
  private scannerConfig: ScannerConfig;
  private latestCandidatePool: DynamicCandidatePool;
  private previousTickerBaseline = new Map<string, MarketTickerSnapshot>();
  private scannerTimer: ReturnType<typeof setInterval> | null = null;
  private readonly queuedTicks = new Set<{ readonly tsAvailable: number }>();
  private readonly queuedTickTokens = new Map<
    MarketTickEvent,
    Array<{ readonly tsAvailable: number }>
  >();
  private scannerTickerAbort: AbortController | null = null;
  private scannerTickerVenuesKey = "";
  private scannerFirstRefreshDone = false;

  constructor(options: DeterministicCoreOptions) {
    this.dataFoundation = options.dataFoundation;
    this.registry =
      options.registry ??
      new PluginRegistry({
        pluginsDir: options.pluginsDir,
        userPluginsDir: options.userPluginsDir,
      });
    if (options.includeClassicIndicators !== false) {
      this.registry.registerClassicPlugins();
    }
    this.store = new CoreStateStore({ dbPath: options.dbPath });
    this.eventStreamImpl = new CoreEventStreamImpl();
    this.eventStream = this.eventStreamImpl;
    this.now = options.now ?? (() => Date.now());
    this.streamRetryBaseMs = options.streamRetryBaseMs ?? 100;
    this.maxStreamRetries = options.maxStreamRetries ?? 5;
    this.healthReporter = options.healthReporter ?? options.health ?? NOOP_HEALTH_REPORTER;
    this.healthReader = resolveHealthReader(options.healthReader, options.health);
    this.enableMarketScanner = options.enableMarketScanner === true;
    this.scannerConfig = this.store.getScannerConfig();
    this.latestCandidatePool = createEmptyDynamicCandidatePool(this.scannerConfig, this.now());
    this.watchlistAlertAggregator = new WatchlistAlertAggregator({
      now: this.now,
      onFlushBatch: (batch, remainingCarry) =>
        this.handleWatchlistAlertBatchFlushed(batch, remainingCarry),
      getMinPendingQueuedTickTs: () => {
        let minTs: number | null = null;
        for (const entry of this.queuedTicks) {
          if (minTs === null || entry.tsAvailable < minTs) {
            minTs = entry.tsAvailable;
          }
        }
        return minTs;
      },
      onCarriedSuppressedChanged: (watchlistAlertId, persistedCount) => {
        if (!this.isClosed) {
          this.store.setWatchlistAlertSuppressedCarry(
            watchlistAlertId,
            persistedCount,
            this.now(),
          );
        }
      },
      loadRateLimitHistory: (watchlistAlertId, minTsExclusive, maxTsInclusive) =>
        this.store.getWatchlistAlertTriggerTimestampsInRange(
          watchlistAlertId,
          minTsExclusive,
          maxTsInclusive,
        ),
    });
    const executionEnabled = options.execution?.enabled !== false;
    if (executionEnabled) {
      const ledgerDbPath =
        options.execution?.ledgerDbPath ??
        (options.dbPath && options.dbPath !== ":memory:"
          ? path.join(path.dirname(options.dbPath), "execution_ledger.sqlite")
          : ":memory:");
      this.executionEngine = new ExecutionEngine({
        eventStream: this.eventStreamImpl,
        ledgerDbPath,
        instrumentCatalog: this.dataFoundation.instruments,
        initialMode: this.store.getSystemTradingMode(),
        now: this.now,
        onModeChange: (mode, tsUtc, meta) => {
          this.store.setSystemTradingMode(mode, tsUtc, meta);
        },
        healthReporter: this.healthReporter,
        healthReader: this.healthReader,
        defaultSubAccount: options.execution?.defaultSubAccount,
        paperAdapter: options.execution?.paperAdapter,
        allowLiveTrading: options.execution?.allowLiveTrading,
      });
      this.executionSeam = this.executionEngine;
      this.lastActiveRoundInstrumentKey = [...this.executionEngine.listActiveRoundInstruments()]
        .sort()
        .join(",");
      this.executionRoundUnsubscribe = this.eventStreamImpl.subscribe((event) => {
        if (this.isClosed || event.type !== "execution.round_updated" || !this.executionEngine) {
          return;
        }
        const activeInstruments = [...this.executionEngine.listActiveRoundInstruments()].sort();
        const nextKey = activeInstruments.join(",");
        const hasUnpromoted = activeInstruments.some(
          (id) =>
            this.dataFoundation.instruments.get(id) !== null &&
            (!this.archivedRoundInstruments.has(id) ||
              this.dataFoundation.isArchivedInstrument?.(id) === false),
        );
        if (nextKey !== this.lastActiveRoundInstrumentKey || hasUnpromoted) {
          queueMicrotask(() => {
            if (!this.isClosed) {
              void this.promoteActiveRoundInstruments()
                .then(async (result) => {
                  const shouldRefresh =
                    nextKey !== this.lastActiveRoundInstrumentKey || result.promoted.length > 0;
                  if (shouldRefresh) {
                    await this.refreshManagedStreams();
                    this.lastActiveRoundInstrumentKey = nextKey;
                  }
                })
                .catch((error) => {
                  this.healthReporter.reportAnomaly({
                    code: "ACTIVE_ROUND_STREAM_REFRESH_FAILED",
                    category: "storage",
                    severity: "warn",
                    sourceLayer: "core",
                    message: `Failed to promote/refresh active round streams: ${error instanceof Error ? error.message : String(error)}`,
                    ts: this.now(),
                  });
                });
            }
          });
        }
      });
    } else {
      this.executionEngine = null;
      this.executionSeam = new DisabledExecutionSeam({
        eventStream: this.eventStreamImpl,
        initialMode: this.store.getSystemTradingMode(),
        now: this.now,
        onModeChange: (mode, tsUtc, meta) => {
          this.store.setSystemTradingMode(mode, tsUtc, meta);
        },
      });
    }
    this.defaultLimitBars = options.defaultLimitBars ?? 500;
    this.defaultPluginEnabled = options.defaultPluginEnabled ?? false;
    this.lastTriggerTsByAlert = this.store.getLatestTriggerTsByAlert();

    if (this.dataFoundation.onDerivativeTick) {
      this.foundationUnsubscribers.push(
        this.dataFoundation.onDerivativeTick((record) => {
          this.eventStreamImpl.emit({
            type: "market.derivative",
            tsUtc: this.now(),
            record,
          });
          if (this.executionEngine) {
            void this.enqueue(() => this.executionEngine!.processDerivativeRecord(record));
          }
        }),
      );
    }
    if (this.dataFoundation.onFeedStatus) {
      this.foundationUnsubscribers.push(
        this.dataFoundation.onFeedStatus((status) => {
          this.eventStreamImpl.emit({
            type: "feed.status",
            tsUtc: this.now(),
            status,
          });
        }),
      );
    }
    if (this.dataFoundation.onDownloadJobUpdated) {
      this.foundationUnsubscribers.push(
        this.dataFoundation.onDownloadJobUpdated((job) => {
          this.eventStreamImpl.emit({
            type: "download.updated",
            tsUtc: this.now(),
            job,
          });
        }),
      );
    }
    if (this.dataFoundation.onBarsBackfilled) {
      this.foundationUnsubscribers.push(
        this.dataFoundation.onBarsBackfilled((payload) => {
          this.eventStreamImpl.emit({
            type: "market.bars_backfilled",
            tsUtc: this.now(),
            ...payload,
          });
        }),
      );
    }
    if (this.dataFoundation.onDerivativesBackfilled) {
      this.foundationUnsubscribers.push(
        this.dataFoundation.onDerivativesBackfilled((payload) => {
          this.eventStreamImpl.emit({
            type: "market.derivatives_backfilled",
            tsUtc: this.now(),
            ...payload,
          });
        }),
      );
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queueTail.then(task);
    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Starts health event forwarding from `HealthReader` onto `CoreEventStream`.
   * Idempotent; safe to call multiple times or via `initialize()`.
   */
  start(): void {
    if (this.isClosed || this.healthUnsubscribe !== null) {
      return;
    }
    this.healthUnsubscribe = this.healthReader.subscribe((event) => {
      if (this.isClosed) {
        return;
      }
      try {
        if (event.type === "system.anomaly") {
          this.eventStreamImpl.emit({
            type: "system.anomaly",
            tsUtc: event.tsUtc,
            action: event.action,
            anomaly: event.anomaly,
          });
          if (event.action !== "resolved" && event.anomaly.severity === "critical") {
            void this.executionSeam.onCriticalHealthAnomaly?.(event.anomaly).catch(() => {});
          }
        } else if (event.type === "system.health") {
          this.eventStreamImpl.emit({
            type: "system.health",
            tsUtc: event.tsUtc,
            summary: event.summary,
          });
        }
      } catch {
        // Health forwarding must never block or disrupt the core loop.
      }
    });
  }

  /**
   * Stops health event forwarding without closing the core state store.
   */
  stop(): void {
    this.stopMarketScannerLoop();
    if (this.healthUnsubscribe !== null) {
      try {
        this.healthUnsubscribe();
      } finally {
        this.healthUnsubscribe = null;
      }
    }
  }

  close(): void {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;
    for (const timer of this.thesisTimers.values()) clearTimeout(timer);
    this.thesisTimers.clear();
    this.stop();
    if (this.executionRoundUnsubscribe !== null) {
      try {
        this.executionRoundUnsubscribe();
      } finally {
        this.executionRoundUnsubscribe = null;
      }
    }
    for (const timer of this.streamRetryTimers) {
      clearTimeout(timer);
    }
    this.streamRetryTimers.clear();
    for (const unsub of this.foundationUnsubscribers) {
      unsub();
    }
    this.foundationUnsubscribers.length = 0;
    for (const entry of this.managedBarStreams.values()) {
      entry.stop();
    }
    this.managedBarStreams.clear();
    for (const entry of this.managedDerivStreams.values()) {
      entry.ac.abort();
    }
    this.managedDerivStreams.clear();
    for (const stream of this.activeStreams) {
      stream.abort();
    }
    this.activeStreams.clear();
    this.lazyWarmupInFlight.clear();
    this.activeWatchlistAlertsByStreamKey.clear();
    this.lastCloseByStream.clear();
    this.lastCloseTsByStream.clear();
    this.lastBarExtremeByStream.clear();
    this.executionTickTimeframeByInstrument.clear();
    this.queuedTickTokens.clear();
    this.queuedTicks.clear();
    this.watchlistSyncVersion += 1;
    this.watchlistAlertAggregator.close();
    this.executionEngine?.close();
    this.store.close();
  }

  async initialize(): Promise<void> {
    this.start();
    if (this.registry.getPluginsDir() || this.registry.getUserPluginsDir()) {
      await this.registry.reload();
    }
    const initTs = this.now();
    for (const plugin of this.registry.list()) {
      if (!this.isPluginEffectivelyEnabled(plugin)) {
        this.store.deactivateAllOverlaysForPlugin(plugin.manifest.id, initTs);
      }
    }
    const pinned = this.store.listPinnedCollectors();
    for (const instrumentId of pinned) {
      if (this.dataFoundation.instruments.get(instrumentId)) {
        await this.dataFoundation.promoteToArchivedDataset?.(instrumentId, "pinned_collector");
      }
    }
    const activeRoundPromotion = await this.promoteActiveRoundInstruments();
    if (pinned.length > 0 || activeRoundPromotion.active.length > 0) {
      await this.refreshManagedStreams();
    }
    this.scannerConfig = this.store.getScannerConfig();
    this.latestCandidatePool = createEmptyDynamicCandidatePool(this.scannerConfig, initTs);
    this.watchlistAlertAggregator.loadInitialCooldowns(
      this.store.getLatestTriggerTsByWatchlistAlertInstrument(),
    );
    this.watchlistAlertAggregator.loadInitialCarriedSuppressed(
      this.store.getWatchlistAlertSuppressedCarry(),
    );
    await this.syncWatchlistAlertSubscriptions();
    for (const rule of this.store.listAlertRules()) {
      this.triggerAlertWarmupIfNeeded(rule);
    }
    if (this.enableMarketScanner && this.scannerConfig.enabled) {
      this.startMarketScannerLoop();
    }
  }

  getScannerConfig(): ScannerConfig {
    return this.scannerConfig;
  }

  getDynamicCandidatePool(): DynamicCandidatePool {
    return this.latestCandidatePool;
  }

  getMarketTickers(venue?: string): readonly MarketTickerSnapshot[] {
    return this.dataFoundation.getLatestMarketTickers?.(venue) ?? [];
  }

  refreshMarketScannerNow(): DynamicCandidatePool {
    const nowTs = this.now();
    const snapshots = this.getMarketTickers();
    const evaluated = evaluateDynamicCandidatePool({
      snapshots,
      config: this.scannerConfig,
      previousPool: this.latestCandidatePool,
      previousBaseline: this.previousTickerBaseline,
      nowTs,
    });
    const monoRefreshedTs = Math.max(
      evaluated.refreshedTs,
      this.latestCandidatePool.refreshedTs + 1,
    );
    const nextPool: DynamicCandidatePool =
      monoRefreshedTs === evaluated.refreshedTs
        ? evaluated
        : {
            ...evaluated,
            refreshedTs: monoRefreshedTs,
            nextRefreshTs: monoRefreshedTs + this.scannerConfig.refreshIntervalMs,
          };
    this.latestCandidatePool = nextPool;
    const venueSet = new Set(this.scannerConfig.venues.map((v) => v.trim().toLowerCase()));
    const maxAgeMs = Math.max(this.scannerConfig.refreshIntervalMs * 2, 120_000);
    const nextBaseline = new Map<string, MarketTickerSnapshot>();
    for (const snap of snapshots) {
      if (
        snap.contractType === "perpetual" &&
        venueSet.has(snap.venue.trim().toLowerCase()) &&
        nowTs - snap.tsEvent <= maxAgeMs
      ) {
        nextBaseline.set(snap.instrumentId, snap);
      }
    }
    this.previousTickerBaseline = nextBaseline;
    this.eventStreamImpl.emit({
      type: "scanner.pool_updated",
      tsUtc: nowTs,
      pool: nextPool,
    });
    if (!this.isClosed) {
      void this.syncWatchlistAlertSubscriptions().catch(() => {});
    }
    return nextPool;
  }

  updateScannerConfig(
    patch: UpdateScannerConfigInput,
    updatedBy?: string,
  ): { readonly config: ScannerConfig; readonly pool: DynamicCandidatePool } {
    const parsedPatch = UpdateScannerConfigInputSchema.parse(patch);
    const nowTs = this.now();
    const nextUpdatedTs = Math.max(nowTs, this.scannerConfig.updatedTs + 1);
    const merged: ScannerConfig = ScannerConfigSchema.parse({
      ...this.scannerConfig,
      ...(parsedPatch.enabled !== undefined ? { enabled: parsedPatch.enabled } : {}),
      ...(parsedPatch.venues !== undefined
        ? {
            venues: Array.from(
              new Set(parsedPatch.venues.map((v) => v.trim().toLowerCase()).filter(Boolean)),
            ),
          }
        : {}),
      ...(parsedPatch.refreshIntervalMs !== undefined
        ? { refreshIntervalMs: parsedPatch.refreshIntervalMs }
        : {}),
      ...(parsedPatch.topVolumeCount !== undefined
        ? { topVolumeCount: parsedPatch.topVolumeCount }
        : {}),
      ...(parsedPatch.anomalyCount !== undefined ? { anomalyCount: parsedPatch.anomalyCount } : {}),
      ...(parsedPatch.maxPoolSize !== undefined ? { maxPoolSize: parsedPatch.maxPoolSize } : {}),
      ...(parsedPatch.minQuoteVolume24h !== undefined
        ? { minQuoteVolume24h: parsedPatch.minQuoteVolume24h }
        : {}),
      ...(parsedPatch.minAbsPriceChangePct24h !== undefined
        ? { minAbsPriceChangePct24h: parsedPatch.minAbsPriceChangePct24h }
        : {}),
      ...(parsedPatch.minAbsFundingRate !== undefined
        ? { minAbsFundingRate: parsedPatch.minAbsFundingRate }
        : {}),
      updatedTs: nextUpdatedTs,
      ...(updatedBy !== undefined && updatedBy.trim().length > 0
        ? { updatedBy: updatedBy.trim() }
        : this.scannerConfig.updatedBy !== undefined
          ? { updatedBy: this.scannerConfig.updatedBy }
          : {}),
    });
    const prevVenuesKey = [...this.scannerConfig.venues].sort().join(",");
    const prevIntervalMs = this.scannerConfig.refreshIntervalMs;
    const prevEnabled = this.scannerConfig.enabled;
    this.scannerConfig = this.store.setScannerConfig(merged);
    this.eventStreamImpl.emit({
      type: "scanner.config_updated",
      tsUtc: nowTs,
      config: this.scannerConfig,
    });
    const nextVenuesKey = [...this.scannerConfig.venues].sort().join(",");
    if (this.enableMarketScanner && this.scannerConfig.enabled) {
      if (
        !prevEnabled ||
        prevVenuesKey !== nextVenuesKey ||
        prevIntervalMs !== this.scannerConfig.refreshIntervalMs
      ) {
        this.startMarketScannerLoop();
      }
    } else {
      this.stopMarketScannerLoop();
    }
    const pool = this.refreshMarketScannerNow();
    return { config: this.scannerConfig, pool };
  }

  private startMarketScannerLoop(): void {
    if (this.isClosed || !this.enableMarketScanner || !this.scannerConfig.enabled) {
      return;
    }
    const venues = [...this.scannerConfig.venues].map((v) => v.trim().toLowerCase()).filter(Boolean);
    const venuesKey = [...venues].sort().join(",");
    if (this.scannerTimer !== null) {
      clearInterval(this.scannerTimer);
      this.scannerTimer = null;
    }
    this.scannerTimer = setInterval(() => {
      if (this.isClosed || !this.scannerConfig.enabled) return;
      this.refreshMarketScannerNow();
    }, this.scannerConfig.refreshIntervalMs);
    this.scannerTimer.unref?.();

    if (this.scannerTickerAbort === null || this.scannerTickerVenuesKey !== venuesKey) {
      this.scannerTickerAbort?.abort();
      this.scannerTickerVenuesKey = venuesKey;
      this.scannerFirstRefreshDone = false;
      const ac = new AbortController();
      this.scannerTickerAbort = ac;
      if (this.dataFoundation.subscribeMarketTickers) {
        void (async () => {
          try {
            for await (const batch of this.dataFoundation.subscribeMarketTickers!(
              venues,
              ac.signal,
            )) {
              if (ac.signal.aborted || this.isClosed) break;
              if (!this.scannerFirstRefreshDone && batch.length > 0) {
                this.scannerFirstRefreshDone = true;
                this.refreshMarketScannerNow();
              }
            }
          } catch {
            // Supervisor inside DataFoundation handles reconnects; ignore abort errors
          }
        })();
      }
    }
  }

  private stopMarketScannerLoop(): void {
    if (this.scannerTimer !== null) {
      clearInterval(this.scannerTimer);
      this.scannerTimer = null;
    }
    if (this.scannerTickerAbort !== null) {
      this.scannerTickerAbort.abort();
      this.scannerTickerAbort = null;
      this.scannerTickerVenuesKey = "";
    }
    this.scannerFirstRefreshDone = false;
  }

  async listPluginConfigs(): Promise<readonly PluginConfig[]> {
    return this.store.listPluginConfigs();
  }

  async listPluginInstanceConfigs(pluginId?: string): Promise<readonly PluginConfig[]> {
    return this.store.listPluginInstanceConfigs(pluginId);
  }

  async removePluginInstanceConfig(instanceId: string): Promise<void> {
    this.store.deletePluginInstanceConfig(instanceId);
    if (this.trackedViews.size > 0) {
      for (const view of this.trackedViews.values()) {
        await this.enqueue(() =>
          this.computeChartStateInternal(view.instrumentId, view.timeframe, view.cutoffTs, {
            persistOverlays: true,
          }),
        );
      }
    }
  }

  collectPluginContext(
    options?: FreezeEvidenceSnapshotOptions,
  ): readonly SnapshotPluginContextEntry[] {
    if (options?.pluginContext !== undefined) {
      return sortSnapshotPluginContextEntries([...options.pluginContext]);
    }

    const entries: SnapshotPluginContextEntry[] = [];
    for (const plugin of this.registry.list()) {
      const isClassic = isClassicPlugin(plugin);
      const instanceConfigs = this.store.listPluginInstanceConfigs(plugin.manifest.id);
      const singleConfig = this.store.getPluginConfig(plugin.manifest.id);

      for (const inst of instanceConfigs) {
        // Inactive classic instances are omitted so unused classic studies do not bloat snapshots.
        if (isClassic && !inst.enabled) {
          continue;
        }
        let params: Record<string, unknown>;
        try {
          params = this.registry.validateParams(plugin.manifest.id, inst.params);
        } catch {
          params = { ...inst.params };
        }
        entries.push({
          pluginId: plugin.manifest.id,
          ...(inst.instanceId !== undefined ? { instanceId: inst.instanceId } : {}),
          version: plugin.manifest.version,
          enabled: inst.enabled,
          params,
          ...(isClassic
            ? {
                classic: true,
                displayName: plugin.manifest.displayName,
                source: "SCRIPT" as const,
              }
            : {}),
        });
      }

      if (isClassic) {
        if (singleConfig && singleConfig.enabled) {
          let params: Record<string, unknown>;
          try {
            params = this.registry.validateParams(plugin.manifest.id, singleConfig.params);
          } catch {
            params = { ...singleConfig.params };
          }
          entries.push({
            pluginId: plugin.manifest.id,
            version: plugin.manifest.version,
            enabled: true,
            params,
            classic: true,
            displayName: plugin.manifest.displayName,
            source: "SCRIPT",
          });
        }
      } else if (instanceConfigs.length === 0 || singleConfig !== null) {
        const enabled = singleConfig ? singleConfig.enabled : this.defaultPluginEnabled;
        let params: Record<string, unknown>;
        try {
          params = this.registry.validateParams(plugin.manifest.id, singleConfig?.params ?? {});
        } catch {
          params = { ...(singleConfig?.params ?? {}) };
        }
        entries.push({
          pluginId: plugin.manifest.id,
          version: plugin.manifest.version,
          enabled,
          params,
        });
      }
    }

    if (options?.pluginInstances !== undefined) {
      const overriddenPlugins = new Set(options.pluginInstances.map((d) => d.pluginId));
      const overriddenInstances = new Set(
        options.pluginInstances
          .filter((d) => d.instanceId !== undefined)
          .map((d) => `${d.pluginId}#${d.instanceId!}`),
      );
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const existing = entries[i]!;
        if (!overriddenPlugins.has(existing.pluginId)) continue;
        if (
          existing.instanceId === undefined ||
          overriddenInstances.has(`${existing.pluginId}#${existing.instanceId}`)
        ) {
          entries.splice(i, 1);
        }
      }
      for (const desc of options.pluginInstances) {
        const plugin = this.registry.get(desc.pluginId);
        let params: Record<string, unknown>;
        if (plugin) {
          try {
            params = this.registry.validateParams(desc.pluginId, desc.params ?? {});
          } catch {
            params = { ...(desc.params ?? {}) };
          }
        } else {
          params = { ...(desc.params ?? {}) };
        }
        const classic = desc.classic ?? (plugin ? isClassicPlugin(plugin) : undefined);
        const displayName = desc.displayName ?? plugin?.manifest.displayName;
        entries.push({
          pluginId: desc.pluginId,
          ...(desc.instanceId !== undefined ? { instanceId: desc.instanceId } : {}),
          version: desc.version ?? plugin?.manifest.version ?? "1.0.0",
          enabled: desc.enabled ?? true,
          params,
          ...(classic !== undefined ? { classic } : {}),
          ...(displayName !== undefined ? { displayName } : {}),
          ...(desc.source !== undefined ? { source: desc.source } : {}),
        });
      }
    }

    if (options?.instanceParams !== undefined) {
      for (const [key, patch] of Object.entries(options.instanceParams)) {
        const idx = entries.findIndex(
          (entry) =>
            entry.instanceId === key ||
            (entry.instanceId === undefined && entry.pluginId === key),
        );
        if (idx >= 0) {
          const existing = entries[idx]!;
          const merged = { ...existing.params, ...patch };
          const plugin = this.registry.get(existing.pluginId);
          let resolvedParams: Record<string, unknown>;
          if (plugin) {
            try {
              resolvedParams = this.registry.validateParams(existing.pluginId, merged);
            } catch {
              resolvedParams = merged;
            }
          } else {
            resolvedParams = merged;
          }
          entries[idx] = { ...existing, params: resolvedParams };
        }
      }
    }

    return sortSnapshotPluginContextEntries(entries);
  }

  private isPluginEffectivelyEnabled(
    plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>,
  ): boolean {
    const isClassic = isClassicPlugin(plugin);
    const instanceConfigs = this.store.listPluginInstanceConfigs(plugin.manifest.id);
    if (instanceConfigs.some((inst) => inst.enabled)) {
      return true;
    }
    const singleConfig = this.store.getPluginConfig(plugin.manifest.id);
    if (singleConfig) {
      return singleConfig.enabled;
    }
    return !isClassic && instanceConfigs.length === 0 && this.defaultPluginEnabled;
  }

  async setPluginConfig(config: PluginConfig): Promise<void> {
    const plugin = this.registry.get(config.pluginId);
    const validatedParams = plugin
      ? this.registry.validateParams(config.pluginId, config.params)
      : config.params;
    this.store.setPluginConfig({
      ...config,
      params: validatedParams,
    });
    const isEffectivelyEnabled = plugin
      ? this.isPluginEffectivelyEnabled(plugin)
      : Boolean(this.store.getPluginConfig(config.pluginId)?.enabled) ||
        this.store.listPluginInstanceConfigs(config.pluginId).some((inst) => inst.enabled);
    if (!isEffectivelyEnabled) {
      this.store.deactivateAllOverlaysForPlugin(config.pluginId, config.updatedTs);
    }

    if (this.trackedViews.size > 0) {
      for (const view of this.trackedViews.values()) {
        await this.enqueue(() =>
          this.computeChartStateInternal(view.instrumentId, view.timeframe, view.cutoffTs, {
            persistOverlays: true,
          }),
        );
      }
    }
  }

  async reloadPlugins(meta?: {
    readonly origin?: "HUMAN" | "AI";
    readonly savedPluginId?: string;
    readonly savedPluginDisplayName?: string;
  }): Promise<PluginReloadSummary> {
    return this.enqueue(async () => {
      const summary = await this.registry.reload();
      const tsUtc = this.now();
      for (const removedId of summary.removed) {
        this.store.deactivateAllOverlaysForPlugin(removedId, tsUtc);
        this.store.deletePluginConfig(removedId);
        this.resolveRemovedPluginErrors(removedId, tsUtc);
      }
      if (this.trackedViews.size > 0) {
        for (const view of this.trackedViews.values()) {
          await this.computeChartStateInternal(view.instrumentId, view.timeframe, view.cutoffTs, {
            persistOverlays: true,
          });
        }
      }
      this.eventStreamImpl.emit({
        type: "plugin.reloaded",
        tsUtc,
        loaded: summary.loaded,
        removed: summary.removed,
        builtinCount: summary.builtinCount,
        userCount: summary.userCount,
        ...(meta?.origin !== undefined ? { origin: meta.origin } : {}),
        ...(meta?.savedPluginId !== undefined ? { savedPluginId: meta.savedPluginId } : {}),
        ...(meta?.savedPluginDisplayName !== undefined
          ? { savedPluginDisplayName: meta.savedPluginDisplayName }
          : {}),
      });
      return summary;
    });
  }

  getOverlay(overlayId: string): ChartOverlay | null {
    return this.store.getOverlay(overlayId);
  }

  private readonly thesisTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private thesisInfo(item: ChartOverlay | MarketBriefing, fallback?: Timeframe) {
    const overlay = "overlayId" in item;
    const rule = overlay ? item.lifecycle : item;
    if (!rule || item.source !== "AI" || !item.active || (rule.status && rule.status !== "active")) return;
    const { invalidation, validUntilTs } = rule;
    if (!invalidation && validUntilTs === undefined) return;
    const parent = overlay ? undefined : item.inheritedOverlay;
    const updated = overlay ? item.updatedTs : parent?.updatedTs ?? item.contentUpdatedTs ?? item.updatedTs;
    const id = overlay ? item.overlayId : item.briefingId;
    const tf = invalidation?.timeframe ?? item.timeframe ?? fallback ??
      this.focusedStreamTargets.find(t => t.instrumentId === item.instrumentId)?.timeframe;
    const key = JSON.stringify([item.instrumentId, overlay || !!parent, parent?.id ?? id,
      updated, tf, invalidation?.kind, invalidation?.price]);
    return { key, id, updated, tf, invalidation, validUntilTs };
  }

  private observeCrossing(info: NonNullable<ReturnType<DeterministicCore["thesisInfo"]>>, bar: BarRecord,
    replay?: Map<string, {barTs: number; closeTs: number; availableTs: number}>) {
    const { key, tf, invalidation, updated } = info;
    if (!tf || !invalidation || !bar.isClosed || tf !== bar.timeframe) return;
    const close = barCloseTs(bar.tsEvent, tf);
    if (close <= updated || close > bar.tsAvailable) return;
    const cmp = cmpDec(bar.close, invalidation.price);
    if (invalidation.kind === "close_below" ? cmp < 0 : cmp > 0) {
      if (!replay) this.store.recordBreach(key, bar.tsEvent, close, bar.tsAvailable);
      else if ((replay.get(key)?.closeTs ?? Infinity) > close)
        replay.set(key, {barTs: bar.tsEvent, closeTs: close, availableTs: bar.tsAvailable});
      return true;
    }
  }

  // Projection time is separate from the candle coordinate. Never mutate an alert's geometry.
  private projectThesis<T extends ChartOverlay | MarketBriefing>(
    item: T, timeframe?: Timeframe, cutoff?: number,
    replay?: Map<string, {barTs: number; closeTs: number; availableTs: number}>,
  ): T {
    const info = this.thesisInfo(item, timeframe);
    if (!info) return item;
    const { key, id, validUntilTs, invalidation } = info;
    const now = cutoff ?? this.now();
    const breaches = invalidation ? this.store.breaches(key).filter(b => b.availableTs <= now) : [];
    const observed = replay?.get(key);
    if (observed && observed.closeTs < (breaches[0]?.closeTs ?? Infinity)) breaches.unshift(observed);
    const first = breaches[0];
    const overlay = "overlayId" in item;
    const scoped = !item.timeframe && !invalidation?.timeframe && !!invalidation;
    const timerKey = JSON.stringify([overlay, id, item.updatedTs, validUntilTs, scoped ? info.tf : undefined]);
    if (scoped && cutoff === undefined && timeframe === undefined && validUntilTs !== undefined) {
      for (const target of this.focusedStreamTargets) {
        if (target.instrumentId === item.instrumentId && target.timeframe !== info.tf)
          this.projectThesis(item, target.timeframe);
      }
    }
    if (!first && (validUntilTs === undefined || validUntilTs > now)) {
      if (cutoff === undefined && validUntilTs !== undefined && !this.thesisTimers.has(timerKey)) {
        const timer = setTimeout(() => {
          this.thesisTimers.delete(timerKey);
          const current = overlay ? this.store.getOverlay(id) : this.store.getBriefing(id);
          if (current?.active && current.updatedTs === item.updatedTs) {
            this.notifyThesis(current, info.tf);
            void this.refreshManagedStreams();
          }
        }, Math.min(2_147_483_647, validUntilTs - now));
        timer.unref();
        this.thesisTimers.set(timerKey, timer);
      }
      return item;
    }
    const timer = this.thesisTimers.get(timerKey);
    if (cutoff === undefined && timer) {
      clearTimeout(timer);
      this.thesisTimers.delete(timerKey);
    }
    const state = { ...(scoped && info.tf ? { evaluationTimeframe: info.tf } : {}), status: "dormant" as const, dormantAtTs: first?.closeTs ?? validUntilTs!,
      dormantReason: first ? invalidation!.kind : "expired" as const, breaches };
    return thesisAt(overlay ? { ...item, lifecycle: { ...item.lifecycle!, ...state } } : { ...item, ...state }, now);
  }

  private notifyThesis(item: ChartOverlay | MarketBriefing, tf?: Timeframe): void {
    const projected = this.projectThesis(item, tf);
    if (projected === item) return;
    const tsUtc = this.now();
    if ("overlayId" in projected) {
      this.eventStreamImpl.emit({ type: "overlay.updated", tsUtc, overlay: projected });
    } else {
      this.eventStreamImpl.emit({ type: "briefing.updated", tsUtc, briefing: projected });
    }
  }

  private observeTheses(bar: BarRecord) {
    if (!bar.isClosed) return;
    const changed: (ChartOverlay | MarketBriefing)[] = [];
    const items = this.store.priceTheses(bar.instrumentId).filter(item =>
      item.timeframe || ("overlayId" in item ? item.lifecycle : item)?.invalidation?.timeframe ||
      this.focusedStreamTargets.some(t => t.instrumentId === item.instrumentId && t.timeframe === bar.timeframe));
    for (const item of items) {
      const info = this.thesisInfo(item, bar.timeframe);
      if (!info || info.tf !== bar.timeframe) continue;
      const first = this.store.breaches(info.key)[0];
      if (first && first.barTs <= bar.tsEvent) continue;
      this.observeCrossing(info, bar);
      if (this.store.breaches(info.key)[0]?.barTs === bar.tsEvent) changed.push(item);
    }
    if (changed.length) {
      // A briefing and its overlay can share the same revision.
      for (const item of items) {
        const info = this.thesisInfo(item, bar.timeframe);
        if (info?.tf === bar.timeframe && this.store.breaches(info.key)[0]?.barTs === bar.tsEvent)
          this.notifyThesis(item, bar.timeframe);
      }
      void this.refreshManagedStreams();
    }
  }

  private async projectTheses<T extends ChartOverlay | MarketBriefing>(
    items: readonly T[], timeframe?: Timeframe, cutoff?: number,
  ): Promise<readonly T[]> {
    type Info = NonNullable<ReturnType<DeterministicCore["thesisInfo"]>>;
    const grouped = new Map<string, { instrumentId: string; tf: Timeframe; rules: Map<string, Info> }>();
    const cutoffTs = cutoff ?? this.now();
    const replay = cutoff === undefined ? undefined : new Map<string, {barTs: number; closeTs: number; availableTs: number}>();
    for (const item of items) {
      const info = this.thesisInfo(item, timeframe);
      if (!info?.invalidation || !info.tf) continue;
      const { instrumentId } = item;
      const key = JSON.stringify([instrumentId, info.tf]);
      const group = grouped.get(key) ?? { instrumentId, tf: info.tf, rules: new Map<string, Info>() };
      group.rules.set(info.key, info);
      grouped.set(key, group);
    }
    for (const { instrumentId, tf, rules } of grouped.values()) {
      // Earlier candles may have arrived since the last read, even for dormant rules.
      const since = Math.min(...Array.from(rules.values(), r => r.updated));
      let beforeTs = cutoffTs;
      while (beforeTs > since) {
        const view = await this.dataFoundation.queryPit({
          instrumentId, timeframe: tf, cutoffTs, beforeTs,
          limitBars: 1000, includeDerivatives: false, strictCutoff: true, localOnly: true,
        }).catch(() => null);
        if (this.isClosed) return [];
        if (!view?.bars.length) break;
        const bars = view.bars.filter(b => b.isClosed && b.tsAvailable <= cutoffTs &&
          barCloseTs(b.tsEvent, tf) <= cutoffTs);
        for (const info of rules.values()) {
          let available = Infinity;
          for (const bar of bars) {
            if (bar.tsAvailable >= available) continue;
            if (this.observeCrossing(info, bar, replay)) available = bar.tsAvailable;
          }
        }
        const earliest = view.bars[0]!.tsEvent;
        if (view.bars.length < 1000 || earliest >= beforeTs) break;
        beforeTs = earliest;
      }
    }
    return items.map(item => this.projectThesis(item, timeframe, cutoff, replay));
  }

  async replayBriefings(instrumentId: string, timeframe: Timeframe, cutoff: number) {
    const rows = this.store.listBriefings({ instrumentId, timeframe, includeInactive: true });
    const visible = rows.flatMap(b => {
      const updatedTs = b.contentUpdatedTs ?? b.updatedTs;
      if (b.createdTs > cutoff || updatedTs > cutoff || (b.cutoffTs ?? 0) > cutoff) return [];
      if (b.active) return [b];
      if (!b.deactivatedTs || b.deactivatedTs <= cutoff) return [];
      const { deactivatedTs, ...version } = b;
      return [{ ...version, updatedTs, active: true }];
    });
    return this.projectTheses(visible, timeframe, cutoff);
  }

  async replayOverlays(instrumentId: string, timeframe: Timeframe, cutoff: number) {
    const items = this.store.listOverlays(instrumentId, timeframe, { includeInactive: true })
      .flatMap(o => {
        if (o.createdTs > cutoff) return [];
        if (o.updatedTs <= cutoff) return o.active ? [o] : [];
        if (o.source !== "AI") return [];
        const history = o.history?.filter(h => h.updatedTs <= cutoff) ?? [];
        const revision = history.pop();
        if (!revision?.active) return [];
        return [{ ...o, ...revision, timeframe: revision.timeframe, lifecycle: revision.lifecycle, snapshotId: revision.snapshotId,
          kind: revision.geometry.kind, lineage: [], history }];
      });
    return this.projectTheses(items, timeframe, cutoff);
  }

  async listOverlays(
    instrumentId: string,
    timeframe?: Timeframe,
    filter?: OverlayListFilter,
  ): Promise<readonly ChartOverlay[]> {
    return this.projectTheses(this.store.listOverlays(instrumentId, timeframe, filter), timeframe);
  }

  async upsertOverlay(overlay: ChartOverlay, editedBy = "human"): Promise<ChartOverlay> {
    const old = this.store.getOverlay(overlay.overlayId);
    const saved = this.projectThesis(this.store.upsertOverlay(overlay, editedBy));
    if (old?.lifecycle?.invalidation || saved.lifecycle?.invalidation) await this.refreshManagedStreams();
    this.eventStreamImpl.emit({
      type: "overlay.updated",
      tsUtc: this.now(),
      overlay: saved,
    });
    return saved;
  }

  async editOverlayAsHuman(
    targetOverlayId: string,
    patch: HumanOverlayEditPatch,
  ): Promise<ChartOverlay> {
    const { newOverlayId: _ignoredNewOverlayId, ...serverSafePatch } = patch;
    const saved = this.store.editOverlayAsHuman(targetOverlayId, serverSafePatch);
    this.eventStreamImpl.emit({
      type: "overlay.updated",
      tsUtc: this.now(),
      overlay: saved,
    });
    return saved;
  }

  /**
   * Soft-deactivates a non-SCRIPT overlay and broadcasts an `overlay.updated` event.
   */
  async deactivateOverlay(
    overlayId: string,
    allowedSources?: readonly OutputSource[],
    reason?: string,
  ): Promise<ChartOverlay> {
    const deactivated = this.store.deactivateOverlay(overlayId, this.now(), allowedSources, reason);
    this.eventStreamImpl.emit({
      type: "overlay.updated",
      tsUtc: this.now(),
      overlay: deactivated,
    });
    if (deactivated.lifecycle?.invalidation) await this.refreshManagedStreams();
    return deactivated;
  }

  getBriefing(briefingId: string): MarketBriefing | null {
    return this.store.getBriefing(briefingId);
  }

  async listBriefings(
    instrumentId?: string,
    timeframe?: Timeframe,
    filter?: Omit<BriefingListFilter, "instrumentId" | "timeframe">,
  ): Promise<readonly MarketBriefing[]> {
    return this.projectTheses(this.store.listBriefings({
      ...(instrumentId !== undefined ? { instrumentId } : {}),
      ...(timeframe !== undefined ? { timeframe } : {}),
      ...filter,
    }), timeframe);
  }

  async upsertBriefing(briefing: MarketBriefing): Promise<MarketBriefing> {
    const old = this.store.getBriefing(briefing.briefingId);
    const saved = this.projectThesis(this.store.upsertBriefing(briefing));
    if (old?.invalidation || saved.invalidation) await this.refreshManagedStreams();
    this.eventStreamImpl.emit({
      type: "briefing.updated",
      tsUtc: this.now(),
      briefing: saved,
    });
    return saved;
  }

  async deactivateBriefing(
    briefingId: string,
    allowedSources?: readonly OutputSource[],
  ): Promise<MarketBriefing> {
    const deactivated = this.store.deactivateBriefing(briefingId, this.now(), allowedSources);
    this.eventStreamImpl.emit({
      type: "briefing.updated",
      tsUtc: this.now(),
      briefing: deactivated,
    });
    if (deactivated.invalidation) await this.refreshManagedStreams();
    return deactivated;
  }

  async deactivateAiOutputs(instrumentId?: string): Promise<{
    readonly overlays: readonly ChartOverlay[];
    readonly briefings: readonly MarketBriefing[];
  }> {
    const nowTs = this.now();
    const res = this.store.deactivateAiOutputs(nowTs, instrumentId);
    await this.refreshManagedStreams();
    for (const overlay of res.overlays) {
      this.eventStreamImpl.emit({
        type: "overlay.updated",
        tsUtc: nowTs,
        overlay,
      });
    }
    for (const briefing of res.briefings) {
      this.eventStreamImpl.emit({
        type: "briefing.updated",
        tsUtc: nowTs,
        briefing,
      });
    }
    return res;
  }

  getAlertRule(alertId: string): AlertRule | null {
    return this.store.getAlertRule(alertId);
  }

  async listAlertRules(
    instrumentId?: string,
    filter?: AlertRuleListFilter,
  ): Promise<readonly AlertRule[]> {
    return this.store.listAlertRules(instrumentId, filter);
  }

  private triggerAlertWarmupIfNeeded(rule: AlertRule): void {
    if (
      resolveAlertStatus(rule) === "active" &&
      rule.enabled &&
      this.conditionNeedsHistoricalWarmup(rule.condition) &&
      Boolean(this.dataFoundation.instruments.get(rule.instrumentId))
    ) {
      void this.requestLazyWarmup(rule.instrumentId, rule.timeframe, 250).catch(() => {});
    }
  }

  async upsertAlertRule(rule: AlertRule): Promise<AlertRule> {
    const saved = this.store.upsertAlertRule(rule);
    this.eventStreamImpl.emit({
      type: "alert.updated",
      tsUtc: this.now(),
      alert: saved,
    });
    await this.refreshManagedStreams();
    this.triggerAlertWarmupIfNeeded(saved);
    return saved;
  }

  async setAlertRuleStatus(
    alertId: string,
    status: AlertRuleStatus,
    allowedSources?: readonly OutputSource[],
  ): Promise<AlertRule> {
    const updated = this.store.setAlertRuleStatus(alertId, status, this.now(), allowedSources);
    this.eventStreamImpl.emit({
      type: "alert.updated",
      tsUtc: this.now(),
      alert: updated,
    });
    await this.refreshManagedStreams();
    this.triggerAlertWarmupIfNeeded(updated);
    return updated;
  }

  getWatchlist(watchlistId: string): ObservationWatchlist | null {
    return this.store.getWatchlist(watchlistId);
  }

  async listWatchlists(filter?: WatchlistListFilter): Promise<readonly ObservationWatchlist[]> {
    return this.store.listWatchlists(filter);
  }

  async upsertWatchlist(watchlist: ObservationWatchlist): Promise<ObservationWatchlist> {
    const saved = this.store.upsertWatchlist(watchlist);
    this.eventStreamImpl.emit({
      type: "watchlist.updated",
      tsUtc: this.now(),
      watchlist: saved,
    });
    await this.syncWatchlistAlertSubscriptions();
    return saved;
  }

  async deactivateWatchlist(
    watchlistId: string,
    allowedSources?: readonly OutputSource[],
  ): Promise<ObservationWatchlist> {
    const deactivated = this.store.deactivateWatchlist(watchlistId, this.now(), allowedSources);
    this.eventStreamImpl.emit({
      type: "watchlist.updated",
      tsUtc: this.now(),
      watchlist: deactivated,
    });
    await this.syncWatchlistAlertSubscriptions();
    return deactivated;
  }

  getWatchlistAlertRule(watchlistAlertId: string): WatchlistAlertRule | null {
    return this.store.getWatchlistAlertRule(watchlistAlertId);
  }

  async listWatchlistAlertRules(
    filter?: WatchlistAlertRuleListFilter,
  ): Promise<readonly WatchlistAlertRule[]> {
    return this.store.listWatchlistAlertRules(filter);
  }

  async upsertWatchlistAlertRule(rule: WatchlistAlertRule): Promise<WatchlistAlertRule> {
    const saved = this.store.upsertWatchlistAlertRule(rule);
    if (resolveWatchlistAlertStatus(saved) !== "active" || !saved.enabled) {
      this.watchlistAlertAggregator.clearRule(saved.watchlistAlertId);
    }
    this.eventStreamImpl.emit({
      type: "watchlist_alert.updated",
      tsUtc: this.now(),
      watchlistAlert: saved,
    });
    await this.syncWatchlistAlertSubscriptions();
    return saved;
  }

  async setWatchlistAlertRuleStatus(
    watchlistAlertId: string,
    status: AlertRuleStatus,
    allowedSources?: readonly OutputSource[],
  ): Promise<WatchlistAlertRule> {
    const updated = this.store.setWatchlistAlertRuleStatus(
      watchlistAlertId,
      status,
      this.now(),
      allowedSources,
    );
    if (status !== "active") {
      this.watchlistAlertAggregator.clearRule(watchlistAlertId);
    }
    this.eventStreamImpl.emit({
      type: "watchlist_alert.updated",
      tsUtc: this.now(),
      watchlistAlert: updated,
    });
    await this.syncWatchlistAlertSubscriptions();
    return updated;
  }

  async listWatchlistAlertBatches(
    limit = 100,
    watchlistAlertId?: string,
  ): Promise<readonly WatchlistAlertBatchEvent[]> {
    return this.store.listWatchlistAlertBatches(limit, watchlistAlertId);
  }

  /**
   * Force-flushes committed watchlist alert batches for shutdown/drain verification.
   * Does not split windows that still have in-flight snapshot reservations.
   */
  flushWatchlistAlertBatches(): readonly WatchlistAlertBatchEvent[] {
    return this.watchlistAlertAggregator.flushAll();
  }

  getWatchlistAlertSuppressedCount(watchlistAlertId: string): number {
    return this.watchlistAlertAggregator.getSuppressedCount(watchlistAlertId);
  }

  private handleWatchlistAlertBatchFlushed(
    batch: WatchlistAlertBatchEvent,
    remainingSuppressedCarry = 0,
  ): void {
    if (this.isClosed) {
      return;
    }
    const nowTs = this.now();
    const saved = this.store.recordWatchlistAlertBatch(batch, {
      remainingSuppressedCarry,
      updatedTs: nowTs,
    });
    this.eventStreamImpl.emit({
      type: "watchlist_alert.triggered",
      tsUtc: nowTs,
      batch: saved,
    });
  }

  private resolveWatchlistAlertInstruments(rule: WatchlistAlertRule): readonly string[] {
    if (rule.target.kind === "dynamic_candidate_pool") {
      return this.latestCandidatePool.entries.map((entry) => entry.instrumentId);
    }
    const wl = this.store.getWatchlist(rule.target.watchlistId);
    if (!wl || !wl.active) {
      return [];
    }
    return wl.instrumentIds;
  }

  private conditionNeedsHistoricalWarmup(condition: AlertCondition | WatchlistAlertCondition): boolean {
    return condition.kind === "indicator_condition" || condition.kind === "plugin_signal";
  }

  private conditionRequiresDerivatives(
    condition: AlertCondition | WatchlistAlertCondition,
    timeframe: Timeframe,
  ): boolean {
    const pluginNeedsDerivs = (
      pluginId: string,
      params: Readonly<Record<string, unknown>>,
    ): boolean => {
      const plugin = this.registry.get(pluginId);
      if (!plugin) return false;
      if (isClassicPlugin(plugin)) return false;
      try {
        const reqs = resolveEffectivePluginDataRequirements(plugin, params, timeframe);
        return reqs === undefined || (reqs.derivativeKinds?.length ?? 0) > 0;
      } catch {
        return false;
      }
    };
    if (condition.kind === "indicator_condition") {
      if (
        condition.lhs.kind === "series" &&
        pluginNeedsDerivs(condition.lhs.pluginId, condition.lhs.params ?? {})
      ) {
        return true;
      }
      if (
        condition.rhs.kind === "series" &&
        pluginNeedsDerivs(condition.rhs.pluginId, condition.rhs.params ?? {})
      ) {
        return true;
      }
      return false;
    }
    if (condition.kind === "plugin_signal") {
      if (condition.pluginId) {
        const cfg = this.store.getPluginConfig(condition.pluginId);
        return pluginNeedsDerivs(condition.pluginId, cfg?.params ?? {});
      }
      return this.registry
        .list()
        .filter((p) => this.isPluginEffectivelyEnabled(p))
        .some((p) => {
          const cfg = this.store.getPluginConfig(p.manifest.id);
          return pluginNeedsDerivs(p.manifest.id, cfg?.params ?? {});
        });
    }
    return false;
  }

  private async ensureCandidateInstrumentsRegistered(
    entries: readonly DynamicCandidateEntry[],
  ): Promise<void> {
    if (!this.dataFoundation.registerInstrument) {
      return;
    }
    const missing = entries.filter(
      (entry) => !this.dataFoundation.instruments.get(entry.instrumentId),
    );
    if (missing.length === 0) {
      return;
    }
    const { resolved, unresolved } = await resolveVerifiedInstrumentsFromVenues(
      this.dataFoundation,
      missing.map((entry) => ({
        instrumentId: entry.instrumentId,
        venue: entry.venue,
        contractType: "perpetual" as const,
      })),
    );
    for (const inst of resolved.values()) {
      if (this.dataFoundation.instruments.get(inst.instrumentId)) {
        continue;
      }
      try {
        this.dataFoundation.registerInstrument(inst);
      } catch {
        // Ignore transient catalog registration errors for individual candidates
      }
    }
    if (unresolved.length > 0) {
      this.healthReporter.recordComponentCheck({
        componentId: "core:scanner:catalog_unresolved",
        sourceLayer: "core",
        status: "warn",
        checkedTs: this.now(),
        message: `Unresolved dynamic candidate metadata skipped (no fallback tick/step fabricated): ${unresolved.slice(0, 5).join(", ")}`,
        details: { advisory: true, unresolvedCount: unresolved.length },
      });
    }
  }

  async syncWatchlistAlertSubscriptions(): Promise<void> {
    if (this.isClosed) {
      return;
    }
    const syncVersion = ++this.watchlistSyncVersion;
    const initialRules = this.store
      .listWatchlistAlertRules()
      .filter((r) => resolveWatchlistAlertStatus(r) === "active" && r.enabled);
    if (initialRules.some((r) => r.target.kind === "dynamic_candidate_pool")) {
      await this.ensureCandidateInstrumentsRegistered(this.latestCandidatePool.entries);
    }
    if (this.isClosed || syncVersion !== this.watchlistSyncVersion) {
      return;
    }
    // Re-read rules after awaiting discovery so concurrent deactivations are never reverted.
    const activeRules = this.store
      .listWatchlistAlertRules()
      .filter((r) => resolveWatchlistAlertStatus(r) === "active" && r.enabled);
    const nextDirect = new Map<
      string,
      { readonly instrumentId: string; readonly timeframe: Timeframe }
    >();
    const warmupPairs = new Map<
      string,
      { readonly instrumentId: string; readonly timeframe: Timeframe }
    >();
    const nextIndex = new Map<string, WatchlistAlertRule[]>();

    for (const rule of activeRules) {
      const targetIds = this.resolveWatchlistAlertInstruments(rule);
      const needsWarmup = this.conditionNeedsHistoricalWarmup(rule.condition);
      for (const instrumentId of targetIds) {
        if (!this.dataFoundation.instruments.get(instrumentId)) {
          continue;
        }
        const idxKey = `${rule.timeframe}|${instrumentId}`;
        const bucket = nextIndex.get(idxKey);
        if (bucket) {
          bucket.push(rule);
        } else {
          nextIndex.set(idxKey, [rule]);
        }
        nextDirect.set(`${instrumentId}:${rule.timeframe}`, {
          instrumentId,
          timeframe: rule.timeframe,
        });
        if (needsWarmup) {
          warmupPairs.set(`${instrumentId}|${rule.timeframe}`, {
            instrumentId,
            timeframe: rule.timeframe,
          });
        }
      }
    }

    this.activeWatchlistAlertsByStreamKey = nextIndex;
    this.watchlistDirectStreamTargets = nextDirect;
    await this.refreshManagedStreams();

    for (const pair of warmupPairs.values()) {
      void this.requestLazyWarmup(pair.instrumentId, pair.timeframe, 250).catch(() => {});
    }
  }

  getManagedStreamKeys(): readonly string[] {
    return Array.from(this.managedBarStreams.keys()).sort();
  }

  async requestLazyWarmup(
    instrumentId: string,
    timeframe: Timeframe,
    limitBars = 250,
  ): Promise<number> {
    if (this.isClosed || !this.dataFoundation.warmupViewingHistory) {
      return 0;
    }
    const key = `${instrumentId}|${timeframe}`;
    const existing = this.lazyWarmupInFlight.get(key);
    if (existing) {
      return existing;
    }
    const p = this.dataFoundation.warmupViewingHistory(instrumentId, timeframe, limitBars);
    this.lazyWarmupInFlight.set(key, p);
    try {
      return await p;
    } finally {
      if (this.lazyWarmupInFlight.get(key) === p) {
        this.lazyWarmupInFlight.delete(key);
      }
    }
  }

  async setFocusedStreams(
    targets: readonly { readonly instrumentId: string; readonly timeframe: Timeframe }[],
  ): Promise<void> {
    this.focusedStreamTargets = [...targets];
    for (const { instrumentId, timeframe } of targets) {
      for (const item of this.store.priceTheses(instrumentId)) {
        const rule = "overlayId" in item ? item.lifecycle : item;
        if (rule?.validUntilTs !== undefined && !item.timeframe && !rule.invalidation?.timeframe)
          this.projectThesis(item, timeframe);
      }
    }
    await this.refreshManagedStreams();
  }

  async listPinnedCollectors(): Promise<readonly string[]> {
    return this.store.listPinnedCollectors();
  }

  async listSystemModeHistory(filter?: {
    readonly fromTs?: number;
    readonly toTs?: number;
    readonly limit?: number;
  }): Promise<readonly SystemTradingModeTransition[]> {
    return this.store.listSystemTradingModeTransitions(filter);
  }

  async getSystemModeIntervals(
    query: SystemTradingModeIntervalQuery,
  ): Promise<readonly SystemTradingModeInterval[]> {
    return this.store.querySystemTradingModeIntervals(query.fromTs, query.toTs);
  }

  async setPinnedCollectors(instrumentIds: readonly string[]): Promise<readonly string[]> {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const instrumentId of instrumentIds) {
      if (!seen.has(instrumentId)) {
        seen.add(instrumentId);
        unique.push(instrumentId);
      }
    }

    if (unique.length > MAX_PINNED_COLLECTORS) {
      throw new RangeError(
        `Pinned collectors limit exceeded: max ${MAX_PINNED_COLLECTORS}, got ${unique.length}`,
      );
    }

    for (const instrumentId of unique) {
      const inst = this.dataFoundation.instruments.get(instrumentId);
      if (!inst) {
        throw new Error(`Unknown instrumentId for pinned collector: ${instrumentId}`);
      }
      if (inst.contractType !== "perpetual") {
        throw new Error(
          `Pinned collector must be a perpetual instrument, got ${inst.contractType} for ${instrumentId}`,
        );
      }
    }

    for (const instrumentId of unique) {
      await this.dataFoundation.promoteToArchivedDataset?.(instrumentId, "pinned_collector");
    }

    const saved = this.store.setPinnedCollectors(unique, this.now());
    this.eventStreamImpl.emit({
      type: "streams.pinned_updated",
      tsUtc: this.now(),
      instrumentIds: saved,
    });
    await this.refreshManagedStreams();
    return saved;
  }

  private reconcileInstrumentSubscriptionMap<T>(
    streamMap: Map<string, AbortController>,
    desiredInstruments: ReadonlySet<string>,
    subscribeFn?: (instrumentId: string, signal: AbortSignal) => AsyncIterable<T>,
  ): void {
    for (const [instId, ac] of streamMap.entries()) {
      if (!desiredInstruments.has(instId)) {
        ac.abort();
        streamMap.delete(instId);
      }
    }

    if (!subscribeFn) {
      return;
    }

    for (const instId of desiredInstruments) {
      if (!streamMap.has(instId)) {
        const ac = new AbortController();
        streamMap.set(instId, ac);
        void (async () => {
          try {
            for await (const _rec of subscribeFn(instId, ac.signal)) {
              if (ac.signal.aborted) break;
            }
          } catch {
            // Supervisor inside DataFoundation handles reconnects; ignore abort errors
          }
        })();
      }
    }
  }

  private computeDesiredBarTargets(): Map<
    string,
    { readonly instrumentId: string; readonly timeframe: Timeframe }
  > {
    const desiredBars = new Map<
      string,
      { readonly instrumentId: string; readonly timeframe: Timeframe }
    >();
    for (const item of this.store.priceTheses()) {
      const info = this.thesisInfo(item);
      if (!info?.tf || !this.dataFoundation.instruments.get(item.instrumentId) ||
          this.store.breaches(info.key).length || (info.validUntilTs ?? Infinity) <= this.now()) continue;
      desiredBars.set(`${item.instrumentId}:${info.tf}`, { instrumentId: item.instrumentId, timeframe: info.tf });
    }
    for (const t of this.focusedStreamTargets) {
      if (this.dataFoundation.instruments.get(t.instrumentId)) {
        desiredBars.set(`${t.instrumentId}:${t.timeframe}`, t);
      }
    }
    for (const rule of this.store.listAlertRules()) {
      if (
        resolveAlertStatus(rule) === "active" &&
        rule.enabled &&
        this.dataFoundation.instruments.get(rule.instrumentId)
      ) {
        desiredBars.set(`${rule.instrumentId}:${rule.timeframe}`, {
          instrumentId: rule.instrumentId,
          timeframe: rule.timeframe,
        });
      }
    }
    for (const instrumentId of this.store.listPinnedCollectors()) {
      const inst = this.dataFoundation.instruments.get(instrumentId);
      if (inst && inst.contractType === "perpetual") {
        for (const timeframe of PINNED_COLLECTOR_TIMEFRAMES) {
          desiredBars.set(`${instrumentId}:${timeframe}`, {
            instrumentId,
            timeframe,
          });
        }
      }
    }
    if (this.executionEngine) {
      for (const instrumentId of this.executionEngine.listActiveRoundInstruments()) {
        if (this.dataFoundation.instruments.get(instrumentId)) {
          desiredBars.set(`${instrumentId}:1m`, {
            instrumentId,
            timeframe: "1m",
          });
        }
      }
    }
    for (const [key, target] of this.watchlistDirectStreamTargets.entries()) {
      if (this.dataFoundation.instruments.get(target.instrumentId)) {
        desiredBars.set(key, target);
      }
    }
    return desiredBars;
  }

  async refreshManagedStreams(): Promise<void> {
    if (this.isClosed) {
      return;
    }
    const desiredBars = this.computeDesiredBarTargets();

    for (const [key, entry] of this.managedBarStreams.entries()) {
      if (!desiredBars.has(key)) {
        entry.stop();
        this.managedBarStreams.delete(key);
      }
    }

    for (const [key, target] of desiredBars.entries()) {
      const watchlistOnly = this.isWatchlistOnlyStream(target.instrumentId, target.timeframe);
      let subOptions: RealtimeSubscriptionOptions | undefined;
      let modeKey = "auto:1:1";
      if (watchlistOnly) {
        const directRules =
          this.activeWatchlistAlertsByStreamKey.get(`${target.timeframe}|${target.instrumentId}`) ??
          [];
        const needsDerivs = directRules.some((r) =>
          this.conditionRequiresDerivatives(r.condition, target.timeframe),
        );
        subOptions = {
          persistTarget: "viewing",
          healPreSubscriptionGap: false,
          healDerivatives: needsDerivs,
        };
        modeKey = `viewing:0:${needsDerivs ? 1 : 0}`;
      }
      const existing = this.managedBarStreams.get(key);
      if (existing && existing.modeKey !== modeKey) {
        existing.stop();
        this.managedBarStreams.delete(key);
      }
      if (!this.managedBarStreams.has(key)) {
        const stop = this.startRealtimeStream(target.instrumentId, target.timeframe, subOptions);
        this.managedBarStreams.set(key, { stop, modeKey });
      }
    }

    const finestManagedByInstrument = new Map<string, Timeframe>();
    for (const streamKey of this.managedBarStreams.keys()) {
      const lastColon = streamKey.lastIndexOf(":");
      if (lastColon <= 0) continue;
      const instId = streamKey.slice(0, lastColon);
      const tf = streamKey.slice(lastColon + 1) as Timeframe;
      if (!(tf in TIMEFRAME_DURATION_MS)) continue;
      const prevFinest = finestManagedByInstrument.get(instId);
      if (
        prevFinest === undefined ||
        TIMEFRAME_DURATION_MS[tf] < TIMEFRAME_DURATION_MS[prevFinest]
      ) {
        finestManagedByInstrument.set(instId, tf);
      }
    }
    this.executionTickTimeframeByInstrument.clear();
    for (const [instId, tf] of finestManagedByInstrument.entries()) {
      this.executionTickTimeframeByInstrument.set(instId, tf);
    }

    const nonWatchlistDerivInstruments = new Set<string>();
    const desiredDerivModes = new Map<string, "auto" | "viewing">();
    const addPerpWithMode = (instrumentId: string, modeKey: "auto" | "viewing"): void => {
      const inst = this.dataFoundation.instruments.get(instrumentId);
      if (inst && inst.contractType === "perpetual") {
        if (modeKey === "auto") {
          nonWatchlistDerivInstruments.add(inst.instrumentId);
          desiredDerivModes.set(inst.instrumentId, "auto");
        } else if (!nonWatchlistDerivInstruments.has(inst.instrumentId)) {
          desiredDerivModes.set(inst.instrumentId, "viewing");
        }
      }
    };
    for (const target of this.focusedStreamTargets) {
      addPerpWithMode(target.instrumentId, "auto");
    }
    for (const instrumentId of this.store.listPinnedCollectors()) {
      addPerpWithMode(instrumentId, "auto");
    }
    if (this.executionEngine) {
      for (const instrumentId of this.executionEngine.listActiveRoundInstruments()) {
        addPerpWithMode(instrumentId, "auto");
      }
    }
    for (const rule of this.store.listAlertRules()) {
      if (
        resolveAlertStatus(rule) === "active" &&
        rule.enabled &&
        this.conditionRequiresDerivatives(rule.condition, rule.timeframe)
      ) {
        addPerpWithMode(rule.instrumentId, "auto");
      }
    }
    for (const rules of this.activeWatchlistAlertsByStreamKey.values()) {
      for (const rule of rules) {
        if (!this.conditionRequiresDerivatives(rule.condition, rule.timeframe)) continue;
        for (const instrumentId of this.resolveWatchlistAlertInstruments(rule)) {
          addPerpWithMode(instrumentId, "viewing");
        }
      }
    }

    for (const [instId, entry] of this.managedDerivStreams.entries()) {
      const desiredMode = desiredDerivModes.get(instId);
      if (!desiredMode || entry.modeKey !== desiredMode) {
        entry.ac.abort();
        this.managedDerivStreams.delete(instId);
      }
    }
    const subDerivFn = this.dataFoundation.subscribeDerivatives;
    if (subDerivFn) {
      for (const [instId, modeKey] of desiredDerivModes.entries()) {
        if (!this.managedDerivStreams.has(instId)) {
          const ac = new AbortController();
          this.managedDerivStreams.set(instId, { ac, modeKey });
          void (async () => {
            try {
              for await (const _rec of subDerivFn.call(
                this.dataFoundation,
                instId,
                undefined,
                ac.signal,
                { persistTarget: modeKey },
              )) {
                if (ac.signal.aborted) break;
              }
            } catch {
              // Supervisor inside DataFoundation handles reconnects; ignore abort errors
            }
          })();
        }
      }
    }
  }

  async listAlertTriggers(limit = 100): Promise<readonly AlertTriggerEvent[]> {
    return this.store.listAlertTriggers(limit);
  }

  async computeChartState(
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs: number,
    options: ChartStateOptions = {},
  ): Promise<ChartStateProjection> {
    if (options.persistOverlays === true) {
      return this.enqueue(() =>
        this.computeChartStateInternal(instrumentId, timeframe, cutoffTs, options),
      );
    }
    return this.computeChartStateInternal(instrumentId, timeframe, cutoffTs, options);
  }

  /**
   * Computes a strictly read-only historical replay payload for a verified `EvidenceSnapshot`.
   * Uses `snapshot.pluginContext` when present, or falls back to current plugin configs for
   * legacy snapshots without `pluginContext`. Never mutates `store`, `trackedViews`, alerts, or events.
   */
  async computeSnapshotReplay(snapshot: EvidenceSnapshot): Promise<SnapshotReplayPayload> {
    return this.enqueue(async () => {
      const baseView = snapshot.view;
      if (!baseView) {
        throw new Error(`Snapshot ${snapshot.snapshotId} is missing frozen view data`);
      }
      const instrumentId = baseView.instrument.instrumentId;
      const timeframe = baseView.timeframe;
      const cutoffTs = snapshot.cutoffTs;

      const enabledPlugins: Array<{
        readonly plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>;
        readonly instanceKey: string;
        readonly rawInstanceId?: string;
        readonly params: Record<string, unknown>;
        readonly source?: OutputSource;
        readonly displayName?: string;
      }> = [];
      const pluginWarnings: string[] = [];
      const parameterSource: SnapshotReplayParameterSource =
        snapshot.pluginContext !== undefined ? "SNAPSHOT_CONTEXT" : "CURRENT_CONFIG_FALLBACK";
      const usedInstanceKeys = new Set<string>();
      const allocateInstanceKey = (pluginId: string, explicitInstanceId?: string): string => {
        const base = explicitInstanceId ?? pluginId;
        if (!usedInstanceKeys.has(base)) {
          usedInstanceKeys.add(base);
          return base;
        }
        let suffix = 2;
        while (usedInstanceKeys.has(`${base}#${suffix}`)) {
          suffix += 1;
        }
        const unique = `${base}#${suffix}`;
        usedInstanceKeys.add(unique);
        return unique;
      };

      if (snapshot.pluginContext !== undefined) {
        for (const entry of snapshot.pluginContext) {
          if (!entry.enabled) {
            continue;
          }
          const plugin = this.registry.get(entry.pluginId);
          if (!plugin) {
            pluginWarnings.push(
              `Plugin '${entry.pluginId}' (version ${entry.version}) is not loaded in the current registry and was skipped.`,
            );
            continue;
          }
          if (plugin.manifest.version !== entry.version) {
            pluginWarnings.push(
              `Plugin '${entry.pluginId}' version mismatch: snapshot recorded ${entry.version}, current registry has ${plugin.manifest.version}.`,
            );
          }
          let params: Record<string, unknown>;
          try {
            params = this.registry.validateParams(plugin.manifest.id, entry.params);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            pluginWarnings.push(
              `Plugin '${entry.pluginId}' recorded params failed validation (${msg}); falling back to defaults.`,
            );
            params = this.registry.validateParams(plugin.manifest.id, {});
          }
          const instanceKey = allocateInstanceKey(plugin.manifest.id, entry.instanceId);
          enabledPlugins.push({
            plugin,
            instanceKey,
            ...(entry.instanceId !== undefined ? { rawInstanceId: entry.instanceId } : {}),
            params,
            ...(entry.source !== undefined ? { source: entry.source } : {}),
            ...(entry.displayName !== undefined
              ? { displayName: entry.displayName }
              : { displayName: plugin.manifest.displayName }),
          });
        }
      } else {
        for (const plugin of this.registry.list()) {
          const isClassic = isClassicPlugin(plugin);
          const instanceConfigs = this.store.listPluginInstanceConfigs(plugin.manifest.id);
          const singleConfig = this.store.getPluginConfig(plugin.manifest.id);

          for (const inst of instanceConfigs) {
            if (!inst.enabled) continue;
            let params: Record<string, unknown>;
            try {
              params = this.registry.validateParams(plugin.manifest.id, inst.params);
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              pluginWarnings.push(
                `Plugin '${plugin.manifest.id}' current params failed validation (${msg}); falling back to defaults.`,
              );
              params = this.registry.validateParams(plugin.manifest.id, {});
            }
            const instanceKey = allocateInstanceKey(plugin.manifest.id, inst.instanceId);
            enabledPlugins.push({
              plugin,
              instanceKey,
              ...(inst.instanceId !== undefined ? { rawInstanceId: inst.instanceId } : {}),
              params,
              displayName: plugin.manifest.displayName,
            });
          }

          const singleEnabled = singleConfig
            ? singleConfig.enabled
            : !isClassic && instanceConfigs.length === 0 && this.defaultPluginEnabled;
          if (!singleEnabled) {
            continue;
          }
          let params: Record<string, unknown>;
          try {
            params = this.registry.validateParams(plugin.manifest.id, singleConfig?.params ?? {});
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            pluginWarnings.push(
              `Plugin '${plugin.manifest.id}' current params failed validation (${msg}); falling back to defaults.`,
            );
            params = this.registry.validateParams(plugin.manifest.id, {});
          }
          const instanceKey = allocateInstanceKey(plugin.manifest.id);
          enabledPlugins.push({
            plugin,
            instanceKey,
            params,
            displayName: plugin.manifest.displayName,
          });
        }
      }

      const extraTimeframesSet = new Set<Timeframe>();
      const validReplayPlugins: Array<(typeof enabledPlugins)[number]> = [];
      for (const entry of enabledPlugins) {
        try {
          const reqs = resolveEffectivePluginDataRequirements(
            entry.plugin,
            entry.params,
            timeframe,
          );
          for (const extraTf of reqs?.extraTimeframes ?? []) {
            if (extraTf !== timeframe) {
              extraTimeframesSet.add(extraTf);
            }
          }
          validReplayPlugins.push(entry);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          pluginWarnings.push(
            `Plugin '${entry.plugin.manifest.id}' failed data requirements resolution during snapshot replay: ${msg}`,
          );
        }
      }

      const persistedFrozenTfs = new Set<Timeframe>([
        ...(snapshot.frozenExtraTimeframes ?? []),
        ...(baseView.frozenExtraTimeframes ?? []),
      ]);
      for (const frozenTf of persistedFrozenTfs) {
        if (frozenTf !== timeframe) {
          extraTimeframesSet.add(frozenTf);
        }
      }

      const limitBars = Math.max(baseView.bars.length, this.defaultLimitBars);
      const view = await this.attachExtraTimeframeBars(
        baseView,
        instrumentId,
        cutoffTs,
        limitBars,
        extraTimeframesSet,
        true,
        true,
        true,
      );
      for (const extraTf of extraTimeframesSet) {
        const persisted = baseView.extraTimeframeBars?.[extraTf];
        const resolved = view.extraTimeframeBars?.[extraTf];
        if (persisted === undefined && (!resolved || resolved.length === 0)) {
          pluginWarnings.push(
            `Incomplete reproducibility: multi-timeframe snapshot '${snapshot.snapshotId}' lacks persisted '${extraTf}' bars and no local bars were available at cutoffTs=${cutoffTs}.`,
          );
        }
      }
      const ctx = createPluginReadonlyContext(view);

      const seriesByPlugin: Record<string, readonly CoreIndicatorPoint[]> = {};
      const seriesMetaByPlugin: Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>> =
        {};
      const seriesByInstance: Record<string, readonly CoreIndicatorPoint[]> = {};
      const seriesMetaByInstance: Record<
        string,
        Readonly<Record<string, PluginSeriesRenderMeta>>
      > = {};
      const instances: SnapshotReplayInstance[] = [];
      const overlays: ChartOverlay[] = (await this.replayOverlays(snapshot.instrumentId, snapshot.timeframe, snapshot.cutoffTs))
        .filter(o => o.source === "AI");
      const signals: SnapshotReplaySignal[] = [];

      for (const entry of validReplayPlugins) {
        const { plugin, params, instanceKey, rawInstanceId, source, displayName } = entry;
        try {
          const result = plugin.compute(ctx, params);
          const series = buildCoreSeriesPoints(result);
          const seriesMeta = resolvePluginSeriesMeta(plugin, params);
          const candidateOverlays = this.buildPluginCandidateOverlays(
            plugin,
            result,
            instrumentId,
            timeframe,
            cutoffTs,
            rawInstanceId,
          );
          const instanceSignals: SnapshotReplaySignal[] = (result.signals ?? []).map((signal) => ({
            pluginId: plugin.manifest.id,
            ...(rawInstanceId !== undefined ? { instanceId: rawInstanceId } : {}),
            signal,
          }));

          if (seriesByPlugin[plugin.manifest.id] === undefined) {
            seriesByPlugin[plugin.manifest.id] = series;
            if (seriesMeta) {
              seriesMetaByPlugin[plugin.manifest.id] = seriesMeta;
            }
          }
          seriesByInstance[instanceKey] = series;
          if (seriesMeta) {
            seriesMetaByInstance[instanceKey] = seriesMeta;
          }

          const classic = isClassicPlugin(plugin);
          instances.push({
            pluginId: plugin.manifest.id,
            instanceId: instanceKey,
            version: plugin.manifest.version,
            params,
            ...(classic ? { classic: true } : {}),
            ...(displayName !== undefined ? { displayName } : {}),
            ...(source !== undefined ? { source } : {}),
            series,
            ...(seriesMeta ? { seriesMeta } : {}),
            overlays: candidateOverlays,
            signals: instanceSignals,
          });
          overlays.push(...candidateOverlays);
          signals.push(...instanceSignals);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          pluginWarnings.push(
            `Plugin '${plugin.manifest.id}' failed during snapshot replay: ${msg}`,
          );
        }
      }

      const aggregatedSignals = computeAggregatedSignals(signals);
      const persistedPairedSpotId =
        baseView.pairedSpotInstrumentId ?? snapshot.pairedSpotInstrumentId;
      const persistedPairedSpotBars =
        baseView.pairedSpotBars ?? snapshot.pairedSpotBars;
      const activeIsSpot = baseView.instrument.contractType === "spot";
      const hasFrozenCounterpart =
        persistedPairedSpotId !== undefined ||
        (persistedPairedSpotBars !== undefined && persistedPairedSpotBars.length > 0);
      let peerId: string | undefined;
      let effectivePairedSpotId: string | undefined;
      if (hasFrozenCounterpart) {
        if (persistedPairedSpotId !== undefined) {
          if (activeIsSpot && persistedPairedSpotId === baseView.instrument.instrumentId) {
            peerId = persistedPairedSpotBars?.find(
              (bar) => bar.instrumentId !== baseView.instrument.instrumentId,
            )?.instrumentId;
            effectivePairedSpotId = baseView.instrument.instrumentId;
          } else {
            peerId = persistedPairedSpotId;
            effectivePairedSpotId = activeIsSpot
              ? baseView.instrument.instrumentId
              : persistedPairedSpotId;
          }
        } else {
          peerId = persistedPairedSpotBars?.find(
            (bar) => bar.instrumentId !== baseView.instrument.instrumentId,
          )?.instrumentId;
          effectivePairedSpotId = activeIsSpot
            ? baseView.instrument.instrumentId
            : peerId;
        }
      } else {
        const paired = resolvePairedCounterpartInstrument(
          baseView.instrument,
          this.dataFoundation.instruments.list(),
        );
        peerId = paired.peer?.instrumentId;
        effectivePairedSpotId = paired.activeIsSpot
          ? baseView.instrument.instrumentId
          : paired.pairedSpotInstrumentId;
      }
      const effectivePairedPeerBars =
        peerId !== undefined && persistedPairedSpotBars !== undefined
          ? persistedPairedSpotBars.filter(
              (bar) => bar.isClosed && bar.instrumentId === peerId,
            )
          : undefined;
      const primaryPeerBars =
        effectivePairedPeerBars !== undefined
          ? effectivePairedPeerBars.filter((bar) => bar.timeframe === timeframe)
          : undefined;
      const effectiveSpotBars = activeIsSpot ? view.bars : primaryPeerBars;
      if (peerId !== undefined) {
        if (persistedPairedSpotBars === undefined) {
          pluginWarnings.push(
            `Incomplete reproducibility: snapshot '${snapshot.snapshotId}' lacks persisted pairedSpotBars for '${peerId}'.`,
          );
        } else {
          const requiredTfs = new Set<Timeframe>([timeframe, ...CLIMATE_HUD_TIMEFRAMES]);
          const missingPeerTfs: Timeframe[] = [];
          for (const tf of requiredTfs) {
            const hasTfBars = (effectivePairedPeerBars ?? []).some((bar) => bar.timeframe === tf);
            if (!hasTfBars) {
              missingPeerTfs.push(tf);
            }
          }
          if (missingPeerTfs.length > 0) {
            pluginWarnings.push(
              `Missing local paired bars for '${peerId}' on snapshot '${snapshot.snapshotId}' timeframe(s): ${missingPeerTfs.join(", ")}.`,
            );
          }
        }
      }
      const marketDataSeries = computeMarketDataSeries({
        bars: view.bars,
        ...(effectiveSpotBars !== undefined ? { spotBars: effectiveSpotBars } : {}),
        ...(effectivePairedSpotId !== undefined
          ? { pairedSpotInstrumentId: effectivePairedSpotId }
          : {}),
        derivatives: view.derivatives,
        timeframe,
        contractType: baseView.instrument.contractType,
      });
      const climateSummary = this.computeReplayClimateSummary(
        view,
        seriesByPlugin["indicator.market-regime"],
        effectivePairedSpotId,
        effectivePairedPeerBars,
        peerId,
      );
      const hasExtraBars =
        view.extraTimeframeBars !== undefined &&
        Object.keys(view.extraTimeframeBars).length > 0;

      return {
        snapshot,
        parameterSource,
        bars: baseView.bars,
        derivatives: baseView.derivatives,
        ...(hasExtraBars ? { extraTimeframeBars: view.extraTimeframeBars } : {}),
        seriesByPlugin,
        seriesMetaByPlugin,
        instances,
        seriesByInstance,
        seriesMetaByInstance,
        overlays,
        briefings: await this.replayBriefings(instrumentId, timeframe, cutoffTs),
        signals,
        climateSummary,
        aggregatedSignals,
        marketDataSeries,
        ...(pluginWarnings.length > 0 ? { pluginWarnings } : {}),
      };
    });
  }

  private reportPluginComputeError(
    pluginId: string,
    instrumentId: string,
    error: unknown,
    contextLabel: string,
  ): void {
    const errorMessage = error instanceof Error ? error.message : String(error);
    this.failingPluginKeys.add(`${pluginId}|${instrumentId}`);
    this.healthReporter.reportAnomaly({
      code: "PLUGIN_COMPUTE_ERROR",
      category: "plugin",
      severity: "error",
      sourceLayer: "core",
      pluginId,
      instrumentId,
      ts: this.now(),
      message: `Plugin '${pluginId}' failed during ${contextLabel}: ${errorMessage}`,
    });
  }

  private resolvePluginComputeErrorIfNeeded(
    pluginId: string,
    instrumentId: string,
    reason: string,
    ts?: number,
  ): void {
    const key = `${pluginId}|${instrumentId}`;
    if (!this.failingPluginKeys.delete(key)) {
      return;
    }
    this.healthReporter.resolveAnomaly({
      code: "PLUGIN_COMPUTE_ERROR",
      pluginId,
      instrumentId,
      immediate: true,
      reason,
      ts: ts ?? this.now(),
    });
  }

  private resolveRemovedPluginErrors(pluginId: string, ts: number): void {
    const prefix = `${pluginId}|`;
    for (const key of Array.from(this.failingPluginKeys)) {
      if (key.startsWith(prefix)) {
        const instrumentId = key.slice(prefix.length);
        this.failingPluginKeys.delete(key);
        this.healthReporter.resolveAnomaly({
          code: "PLUGIN_COMPUTE_ERROR",
          pluginId,
          instrumentId,
          immediate: true,
          reason: "plugin_removed",
          ts,
        });
      }
    }
  }

  private recordAlertEvaluatorCheck(
    instrumentId: string,
    paused: boolean,
    degradedNotice?: string | null,
  ): void {
    this.healthReporter.recordComponentCheck({
      componentId: `core:alerts:${instrumentId}`,
      sourceLayer: "core",
      status: paused ? "warn" : "pass",
      checkedTs: this.now(),
      message: paused
        ? (degradedNotice ??
          `Alert evaluation paused for ${instrumentId} due to active health anomaly`)
        : `Alert evaluation active for ${instrumentId}`,
      // Keep instrumentId in details rather than top-level field so health check scope
      // never interferes with Data Foundation's network/freshness auto-resolve timers.
      details: {
        instrumentId,
        paused,
      },
    });
  }

  private async promoteActiveRoundInstruments(): Promise<{
    readonly active: readonly string[];
    readonly promoted: readonly string[];
    readonly failed: readonly string[];
  }> {
    const activeRoundInstruments = this.executionEngine?.listActiveRoundInstruments() ?? [];
    const promoted: string[] = [];
    const failed: string[] = [];
    for (const instrumentId of activeRoundInstruments) {
      if (!this.dataFoundation.instruments.get(instrumentId)) {
        continue;
      }
      const isArchivedNow = this.dataFoundation.isArchivedInstrument?.(instrumentId);
      if (isArchivedNow === true) {
        this.archivedRoundInstruments.add(instrumentId);
        continue;
      }
      if (isArchivedNow === false) {
        this.archivedRoundInstruments.delete(instrumentId);
      }
      if (this.archivedRoundInstruments.has(instrumentId)) {
        continue;
      }
      try {
        const ok = await this.dataFoundation.promoteToArchivedDataset?.(
          instrumentId,
          "position_round",
        );
        if (ok === true || (ok === undefined && this.dataFoundation.promoteToArchivedDataset === undefined)) {
          this.archivedRoundInstruments.add(instrumentId);
          promoted.push(instrumentId);
        } else if (this.dataFoundation.isArchivedInstrument?.(instrumentId) === true) {
          this.archivedRoundInstruments.add(instrumentId);
          promoted.push(instrumentId);
        }
      } catch (error) {
        failed.push(instrumentId);
        this.healthReporter.reportAnomaly({
          code: "ARCHIVE_PROMOTION_FAILED",
          category: "storage",
          severity: "warn",
          sourceLayer: "core",
          instrumentId,
          message: `Failed to promote active round instrument '${instrumentId}' to archived dataset: ${error instanceof Error ? error.message : String(error)}`,
          ts: this.now(),
        });
      }
    }
    return { active: activeRoundInstruments, promoted, failed };
  }

  /**
   * Unified evidence snapshot freeze entrypoint shared by manual freezes and alert triggers.
   * Freezes active HUD timeframes and counterpart peer bars (perp<->spot) across all required
   * timeframes so replay reproduces the full HUD and market data series offline.
   */
  async freezeEvidenceSnapshot(
    options: PitQueryOptions,
    reason: SnapshotReason,
    freezeOptions?: FreezeEvidenceSnapshotOptions,
  ): Promise<EvidenceSnapshot> {
    const freezeView = freezeOptions?.evaluatedView ?? null;
    const limitBars =
      freezeView && freezeView.bars.length > 0
        ? Math.max(options.limitBars, freezeView.bars.length)
        : options.limitBars;
    const analyticsFreezeOpts = await this.buildSnapshotAnalyticsFreezeOptions({
      instrumentId: options.instrumentId,
      timeframe: options.timeframe,
      cutoffTs: freezeView?.cutoffTs ?? options.cutoffTs,
      limitBars,
      freezeView,
    });
    const mergedExtraTimeframeBars: Partial<Record<Timeframe, readonly BarRecord[]>> = {
      ...(analyticsFreezeOpts.extraTimeframeBars ?? {}),
      ...(freezeOptions?.extraTimeframeBars ?? {}),
    };
    const mergedFrozenTfs = Array.from(
      new Set<Timeframe>([
        ...(analyticsFreezeOpts.frozenExtraTimeframes ?? []),
        ...(freezeOptions?.frozenExtraTimeframes ?? []),
      ]),
    );
    const mergedFreezeOptions: FreezeEvidenceSnapshotOptions = {
      ...(freezeOptions ?? {}),
      ...(Object.keys(mergedExtraTimeframeBars).length > 0
        ? { extraTimeframeBars: mergedExtraTimeframeBars }
        : {}),
      ...(mergedFrozenTfs.length > 0 ? { frozenExtraTimeframes: mergedFrozenTfs } : {}),
      ...(freezeOptions?.pairedSpotInstrumentId !== undefined
        ? { pairedSpotInstrumentId: freezeOptions.pairedSpotInstrumentId }
        : analyticsFreezeOpts.pairedSpotInstrumentId !== undefined
          ? { pairedSpotInstrumentId: analyticsFreezeOpts.pairedSpotInstrumentId }
          : {}),
      ...(freezeOptions?.pairedSpotBars !== undefined
        ? { pairedSpotBars: freezeOptions.pairedSpotBars }
        : analyticsFreezeOpts.pairedSpotBars !== undefined
          ? { pairedSpotBars: analyticsFreezeOpts.pairedSpotBars }
          : {}),
    };
    return this.dataFoundation.freezeEvidenceSnapshot(
      {
        ...options,
        limitBars,
      },
      reason,
      mergedFreezeOptions,
    );
  }

  private async buildSnapshotAnalyticsFreezeOptions(params: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly cutoffTs: number;
    readonly limitBars: number;
    readonly freezeView: PointInTimeView | null;
  }): Promise<
    Pick<
      FreezeEvidenceSnapshotOptions,
      "extraTimeframeBars" | "frozenExtraTimeframes" | "pairedSpotInstrumentId" | "pairedSpotBars"
    >
  > {
    const { instrumentId, timeframe, cutoffTs, limitBars, freezeView } = params;
    const activeInstrument =
      freezeView?.instrument ?? this.dataFoundation.instruments.get(instrumentId) ?? null;
    const extraTimeframeBars: Partial<Record<Timeframe, readonly BarRecord[]>> = {
      ...(freezeView?.extraTimeframeBars ?? {}),
    };
    const requiredTfs = new Set<Timeframe>([timeframe, ...CLIMATE_HUD_TIMEFRAMES]);
    const frozenTfSet = new Set<Timeframe>(Object.keys(extraTimeframeBars) as Timeframe[]);
    for (const hudTf of CLIMATE_HUD_TIMEFRAMES) {
      if (hudTf !== timeframe) {
        frozenTfSet.add(hudTf);
      }
    }
    for (const extraTf of frozenTfSet) {
      if (extraTf === timeframe || extraTimeframeBars[extraTf] !== undefined) {
        continue;
      }
      try {
        const res = await this.dataFoundation.queryPit({
          instrumentId,
          timeframe: extraTf,
          cutoffTs,
          limitBars: Math.max(limitBars, 120),
          includeDerivatives: false,
          strictCutoff: true,
          localOnly: true,
        });
        extraTimeframeBars[extraTf] = res.bars;
      } catch (error) {
        extraTimeframeBars[extraTf] = [];
        this.healthReporter.reportAnomaly({
          code: "SNAPSHOT_EXTRA_TF_QUERY_FAILED",
          category: "storage",
          severity: "warn",
          sourceLayer: "core",
          instrumentId,
          message: `Failed to query local ${extraTf} bars while freezing snapshot for ${instrumentId}: ${error instanceof Error ? error.message : String(error)}`,
          ts: this.now(),
        });
      }
    }
    const frozenExtraTimeframes = Array.from(frozenTfSet).filter((tf) => tf !== timeframe);

    let pairedSpotInstrumentId: string | undefined;
    let pairedSpotBars: readonly BarRecord[] | undefined;
    if (activeInstrument) {
      const paired = resolvePairedCounterpartInstrument(
        activeInstrument,
        this.dataFoundation.instruments.list(),
      );
      if (paired.peer) {
        const peerId = paired.peer.instrumentId;
        pairedSpotInstrumentId = peerId;
        const collected = new Map<string, BarRecord>();
        for (const tf of requiredTfs) {
          try {
            const peerView = await this.dataFoundation.queryPit({
              instrumentId: peerId,
              timeframe: tf,
              cutoffTs,
              limitBars: tf === timeframe ? limitBars : Math.max(limitBars, 120),
              includeDerivatives: false,
              strictCutoff: true,
              localOnly: true,
            });
            for (const bar of peerView.bars) {
              if (
                bar.isClosed &&
                bar.instrumentId === peerId &&
                bar.timeframe === tf &&
                bar.tsAvailable <= cutoffTs
              ) {
                collected.set(`${tf}|${bar.tsEvent}`, bar);
              }
            }
          } catch (error) {
            this.healthReporter.reportAnomaly({
              code: "SNAPSHOT_PAIRED_BARS_QUERY_FAILED",
              category: "storage",
              severity: "warn",
              sourceLayer: "core",
              instrumentId: peerId,
              message: `Failed to query paired counterpart bars for ${peerId} (${tf}) while freezing snapshot for ${instrumentId}: ${error instanceof Error ? error.message : String(error)}`,
              ts: this.now(),
            });
          }
        }
        pairedSpotBars = Array.from(collected.values()).sort((a, b) =>
          a.timeframe === b.timeframe
            ? a.tsEvent - b.tsEvent
            : a.timeframe.localeCompare(b.timeframe),
        );
      } else if (paired.activeIsSpot) {
        pairedSpotInstrumentId = activeInstrument.instrumentId;
      }
    }

    return {
      ...(Object.keys(extraTimeframeBars).length > 0 ? { extraTimeframeBars } : {}),
      ...(frozenExtraTimeframes.length > 0 ? { frozenExtraTimeframes } : {}),
      ...(pairedSpotInstrumentId !== undefined ? { pairedSpotInstrumentId } : {}),
      ...(pairedSpotBars !== undefined ? { pairedSpotBars } : {}),
    };
  }

  private computeReplayClimateSummary(
    view: PointInTimeView,
    activeTfRegimePoints: readonly CoreIndicatorPoint[] | undefined,
    pairedSpotInstrumentIdOverride?: string,
    pairedPeerBars?: readonly BarRecord[],
    pairedPeerInstrumentIdOverride?: string,
  ): ClimateSummaryProjection {
    const activeInstrument = view.instrument;
    const activeIsSpot = activeInstrument.contractType === "spot";
    const persistedPairedSpotId =
      pairedSpotInstrumentIdOverride ?? view.pairedSpotInstrumentId;
    const hasFrozenCounterpart =
      pairedPeerInstrumentIdOverride !== undefined ||
      persistedPairedSpotId !== undefined ||
      (pairedPeerBars !== undefined && pairedPeerBars.length > 0);
    let peerId: string | undefined;
    let effectivePairedSpotId: string | undefined;
    if (hasFrozenCounterpart) {
      if (pairedPeerInstrumentIdOverride !== undefined) {
        peerId = pairedPeerInstrumentIdOverride;
      } else if (
        persistedPairedSpotId !== undefined &&
        !(activeIsSpot && persistedPairedSpotId === activeInstrument.instrumentId)
      ) {
        peerId = persistedPairedSpotId;
      } else {
        peerId = pairedPeerBars?.find(
          (bar) => bar.instrumentId !== activeInstrument.instrumentId,
        )?.instrumentId;
      }
      effectivePairedSpotId = activeIsSpot
        ? activeInstrument.instrumentId
        : (persistedPairedSpotId ?? peerId);
    } else {
      const paired = resolvePairedCounterpartInstrument(
        activeInstrument,
        this.dataFoundation.instruments.list(),
      );
      peerId = paired.peer?.instrumentId;
      effectivePairedSpotId = paired.pairedSpotInstrumentId;
    }
    const regimePlugin = this.registry.get("indicator.market-regime");
    const timeframes: ClimateTimeframeInput[] = CLIMATE_HUD_TIMEFRAMES.map((tf) => {
      const activeBars =
        tf === view.timeframe
          ? view.bars
          : (view.extraTimeframeBars?.[tf] ?? []);
      const peerBarsForTf =
        peerId !== undefined && pairedPeerBars !== undefined
          ? pairedPeerBars.filter(
              (bar) => bar.timeframe === tf && bar.instrumentId === peerId,
            )
          : undefined;
      const spotBars = activeIsSpot ? activeBars : peerBarsForTf;
      const perpBars = activeIsSpot ? peerBarsForTf : activeBars;
      let regimePoints = tf === view.timeframe ? activeTfRegimePoints : undefined;
      if (regimePoints === undefined && regimePlugin && activeBars.length > 0) {
        try {
          const tfCtx = createPluginReadonlyContext({
            instrument: activeInstrument,
            timeframe: tf,
            cutoffTs: view.cutoffTs,
            bars: activeBars,
            derivatives: [],
          });
          regimePoints = buildCoreSeriesPoints(regimePlugin.compute(tfCtx, {}));
        } catch {
          regimePoints = undefined;
        }
      }
      return {
        timeframe: tf,
        activeBars,
        ...(spotBars !== undefined ? { spotBars } : {}),
        ...(perpBars !== undefined ? { perpBars } : {}),
        ...(regimePoints !== undefined ? { regimePoints } : {}),
      };
    });
    return computeClimateSummary({
      instrumentId: activeInstrument.instrumentId,
      cutoffTs: view.cutoffTs,
      ...(effectivePairedSpotId !== undefined
        ? { pairedSpotInstrumentId: effectivePairedSpotId }
        : {}),
      timeframes,
    });
  }

  private async computeLiveSunkenAnalytics(params: {
    readonly view: PointInTimeView;
    readonly limitBars: number;
    readonly activeTfRegimePoints: readonly CoreIndicatorPoint[] | undefined;
    readonly includeClimate: boolean;
  }): Promise<{
    readonly climateSummary?: ClimateSummaryProjection;
    readonly marketDataSeries: MarketDataSeriesProjection;
  }> {
    const { view, limitBars, activeTfRegimePoints, includeClimate } = params;
    const activeInstrument = view.instrument;
    const paired = resolvePairedCounterpartInstrument(
      activeInstrument,
      this.dataFoundation.instruments.list(),
    );
    const queryLocalBarsSafe = async (
      targetInstrumentId: string,
      tf: Timeframe,
      barsLimit: number,
    ): Promise<readonly BarRecord[]> => {
      try {
        const res = await this.dataFoundation.queryPit({
          instrumentId: targetInstrumentId,
          timeframe: tf,
          cutoffTs: view.cutoffTs,
          limitBars: barsLimit,
          includeDerivatives: false,
          strictCutoff: true,
          localOnly: true,
        });
        return res.bars;
      } catch {
        return [];
      }
    };

    const peerBarsForActiveTf = paired.peer
      ? await queryLocalBarsSafe(paired.peer.instrumentId, view.timeframe, limitBars)
      : [];
    const spotBarsForMarketData = paired.activeIsSpot ? view.bars : peerBarsForActiveTf;

    const marketDataSeries = computeMarketDataSeries({
      bars: view.bars,
      spotBars: spotBarsForMarketData,
      ...(paired.pairedSpotInstrumentId !== undefined
        ? { pairedSpotInstrumentId: paired.pairedSpotInstrumentId }
        : {}),
      derivatives: view.derivatives,
      timeframe: view.timeframe,
      contractType: activeInstrument.contractType,
    });

    if (!includeClimate) {
      return { marketDataSeries };
    }

    const regimePlugin = this.registry.get("indicator.market-regime");
    const timeframes: ClimateTimeframeInput[] = await Promise.all(
      CLIMATE_HUD_TIMEFRAMES.map(async (tf) => {
        const activeBars =
          tf === view.timeframe
            ? view.bars
            : (view.extraTimeframeBars?.[tf] ??
              (await queryLocalBarsSafe(activeInstrument.instrumentId, tf, 120)));
        const peerBars = paired.peer
          ? tf === view.timeframe
            ? peerBarsForActiveTf
            : await queryLocalBarsSafe(paired.peer.instrumentId, tf, 120)
          : [];
        const spotBars = paired.activeIsSpot ? activeBars : peerBars;
        const perpBars = paired.activeIsSpot ? peerBars : activeBars;

        let regimePoints = tf === view.timeframe ? activeTfRegimePoints : undefined;
        if (regimePoints === undefined && regimePlugin && activeBars.length > 0) {
          try {
            const tfCtx = createPluginReadonlyContext({
              instrument: activeInstrument,
              timeframe: tf,
              cutoffTs: view.cutoffTs,
              bars: activeBars,
              derivatives: [],
            });
            regimePoints = buildCoreSeriesPoints(regimePlugin.compute(tfCtx, {}));
          } catch {
            regimePoints = undefined;
          }
        }
        return {
          timeframe: tf,
          activeBars,
          spotBars,
          perpBars,
          ...(regimePoints !== undefined ? { regimePoints } : {}),
        };
      }),
    );

    const climateSummary = computeClimateSummary({
      instrumentId: activeInstrument.instrumentId,
      cutoffTs: view.cutoffTs,
      ...(paired.pairedSpotInstrumentId !== undefined
        ? { pairedSpotInstrumentId: paired.pairedSpotInstrumentId }
        : {}),
      timeframes,
    });

    return { climateSummary, marketDataSeries };
  }

  private async attachExtraTimeframeBars(
    baseView: PointInTimeView,
    instrumentId: string,
    cutoffTs: number,
    limitBars: number,
    extraTimeframesSet: ReadonlySet<Timeframe>,
    strictCutoff?: boolean,
    localOnly?: boolean,
    bestEffort = false,
  ): Promise<PointInTimeView> {
    if (extraTimeframesSet.size === 0) {
      return baseView;
    }
    const extraTimeframeBars: Partial<Record<Timeframe, readonly BarRecord[]>> = {
      ...(baseView.extraTimeframeBars ?? {}),
    };
    for (const extraTf of extraTimeframesSet) {
      if (extraTimeframeBars[extraTf] !== undefined) {
        continue;
      }
      try {
        const extraView = await this.dataFoundation.queryPit({
          instrumentId,
          timeframe: extraTf,
          cutoffTs,
          limitBars,
          includeDerivatives: false,
          ...(strictCutoff ? { strictCutoff: true } : {}),
          ...(localOnly ? { localOnly: true } : {}),
        });
        extraTimeframeBars[extraTf] = extraView.bars;
      } catch (error) {
        if (!bestEffort) {
          throw error;
        }
      }
    }
    return {
      ...baseView,
      extraTimeframeBars,
    };
  }

  private buildPluginCandidateOverlays(
    plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>,
    result: PluginComputedResult,
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs: number,
    instanceId?: string,
  ): ChartOverlay[] {
    const primitives = plugin.describeChartOverlays
      ? plugin.describeChartOverlays(result)
      : (result.overlays ?? []);

    const idPrefix =
      instanceId !== undefined
        ? `${plugin.manifest.id}:${instanceId}`
        : plugin.manifest.id;

    return primitives.map((primitive) => ({
      overlayId: `${idPrefix}:${instrumentId}:${timeframe}:${primitive.key}`,
      instrumentId,
      timeframe: primitive.timeframe ?? timeframe,
      kind: primitive.kind,
      source: "SCRIPT",
      title: primitive.title,
      geometry: primitive.geometry,
      ...(primitive.lifecycle && { lifecycle: OverlayLifecycleSchema.parse(primitive.lifecycle) }),
      lineage: [],
      pluginId: plugin.manifest.id,
      createdTs: cutoffTs,
      updatedTs: cutoffTs,
      active: primitive.lifecycle?.status !== "invalid",
    }));
  }

  private async computeChartStateInternal(
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs: number,
    options: ChartStateOptions = {},
  ): Promise<ChartStateProjection> {
    const { projection } = await this.computeChartStateWithView(
      instrumentId,
      timeframe,
      cutoffTs,
      options,
    );
    return projection;
  }

  private async buildEmptyChartStateWithAnalytics(
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs: number,
    options: ChartStateOptions,
  ): Promise<{
    readonly projection: ChartStateProjection;
    readonly evaluatedView: PointInTimeView | null;
  }> {
    const shouldComputeRichAnalytics =
      (options.pluginIds === undefined &&
        options.instances === undefined &&
        !options.persistOverlays) ||
      options.includeClimate === true;
    const includeClimate =
      options.includeClimate ?? (!options.persistOverlays && shouldComputeRichAnalytics);
    let evaluatedView: PointInTimeView | null = null;
    let richAnalytics: {
      readonly climateSummary?: ClimateSummaryProjection;
      readonly marketDataSeries: MarketDataSeriesProjection;
    } | null = null;
    if (shouldComputeRichAnalytics) {
      const limitBars = options.limitBars ?? this.defaultLimitBars;
      evaluatedView = await this.dataFoundation.queryPit({
        instrumentId,
        timeframe,
        cutoffTs,
        limitBars,
        includeDerivatives: options.includeDerivatives ?? true,
        ...(options.strictCutoff ? { strictCutoff: true } : {}),
        ...(options.localOnly ? { localOnly: true } : {}),
      });
      richAnalytics = await this.computeLiveSunkenAnalytics({
        view: evaluatedView,
        limitBars,
        activeTfRegimePoints: undefined,
        includeClimate,
      });
    }
    return {
      projection: {
        instrumentId,
        timeframe,
        cutoffTs: evaluatedView?.cutoffTs ?? cutoffTs,
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        instances: [],
        seriesByInstance: {},
        seriesMetaByInstance: {},
        overlays: [],
        signals: [],
        aggregatedSignals: [],
        ...(richAnalytics
          ? {
              ...(richAnalytics.climateSummary
                ? { climateSummary: richAnalytics.climateSummary }
                : {}),
              marketDataSeries: richAnalytics.marketDataSeries,
            }
          : {}),
      },
      evaluatedView,
    };
  }

  private async computeChartStateWithView(
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs: number,
    options: ChartStateOptions = {},
  ): Promise<{
    readonly projection: ChartStateProjection;
    readonly evaluatedView: PointInTimeView | null;
  }> {
    if (!this.dataFoundation.instruments.get(instrumentId)) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }

    const isLivePersist = options.persistOverlays === true;
    const pluginIdFilter =
      options.pluginIds !== undefined ? new Set(options.pluginIds) : null;
    if (isLivePersist && (pluginIdFilter !== null || options.instances !== undefined)) {
      throw new Error("pluginIds/instances filter cannot be combined with persistOverlays=true");
    }
    if (isLivePersist) {
      this.trackedViews.set(`${instrumentId}:${timeframe}`, {
        instrumentId,
        timeframe,
        cutoffTs,
      });
    }

    const enabledPlugins: Array<{
      readonly plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>;
      readonly instanceKey: string;
      readonly rawInstanceId?: string;
      readonly params: Record<string, unknown>;
    }> = [];
    const usedInstanceKeys = new Set<string>();
    const allocateInstanceKey = (pluginId: string, explicitInstanceId?: string): string => {
      const base = explicitInstanceId ?? pluginId;
      if (!usedInstanceKeys.has(base)) {
        usedInstanceKeys.add(base);
        return base;
      }
      let suffix = 2;
      while (usedInstanceKeys.has(`${base}#${suffix}`)) {
        suffix += 1;
      }
      const unique = `${base}#${suffix}`;
      usedInstanceKeys.add(unique);
      return unique;
    };

    if (options.instances !== undefined) {
      for (const desc of options.instances) {
        if (desc.enabled === false) continue;
        const plugin = this.registry.get(desc.pluginId);
        if (!plugin) continue;
        try {
          const params = this.registry.validateParams(desc.pluginId, desc.params ?? {});
          const instanceKey = allocateInstanceKey(desc.pluginId, desc.instanceId);
          enabledPlugins.push({
            plugin,
            instanceKey,
            ...(desc.instanceId !== undefined ? { rawInstanceId: desc.instanceId } : {}),
            params,
          });
        } catch (error) {
          this.reportPluginComputeError(
            desc.pluginId,
            instrumentId,
            error,
            `chart parameter validation (${timeframe})`,
          );
        }
      }
    } else {
      const activeOverlayPlugins = options.persistOverlays
        ? this.store.listActiveScriptOverlayPluginIds(instrumentId, timeframe)
        : null;

      for (const plugin of this.registry.list()) {
        const isClassic = isClassicPlugin(plugin);
        const instanceConfigs = this.store.listPluginInstanceConfigs(plugin.manifest.id);
        const singleConfig = this.store.getPluginConfig(plugin.manifest.id);

        if (pluginIdFilter !== null) {
          if (!pluginIdFilter.has(plugin.manifest.id)) {
            continue;
          }
          let addedForPlugin = false;
          for (const inst of instanceConfigs) {
            if (!inst.enabled) continue;
            try {
              const params = this.registry.validateParams(plugin.manifest.id, inst.params);
              const instanceKey = allocateInstanceKey(plugin.manifest.id, inst.instanceId);
              enabledPlugins.push({
                plugin,
                instanceKey,
                ...(inst.instanceId !== undefined ? { rawInstanceId: inst.instanceId } : {}),
                params,
              });
              addedForPlugin = true;
            } catch (error) {
              this.reportPluginComputeError(
                plugin.manifest.id,
                instrumentId,
                error,
                `chart parameter validation (${timeframe})`,
              );
            }
          }
          if (singleConfig?.enabled || !addedForPlugin) {
            try {
              const params = this.registry.validateParams(
                plugin.manifest.id,
                singleConfig?.params ?? {},
              );
              const instanceKey = allocateInstanceKey(plugin.manifest.id);
              enabledPlugins.push({ plugin, instanceKey, params });
            } catch (error) {
              this.reportPluginComputeError(
                plugin.manifest.id,
                instrumentId,
                error,
                `chart parameter validation (${timeframe})`,
              );
            }
          }
          continue;
        }

        let addedForPlugin = false;
        for (const inst of instanceConfigs) {
          if (!inst.enabled) continue;
          try {
            const params = this.registry.validateParams(plugin.manifest.id, inst.params);
            const instanceKey = allocateInstanceKey(plugin.manifest.id, inst.instanceId);
            enabledPlugins.push({
              plugin,
              instanceKey,
              ...(inst.instanceId !== undefined ? { rawInstanceId: inst.instanceId } : {}),
              params,
            });
            addedForPlugin = true;
          } catch (error) {
            this.reportPluginComputeError(
              plugin.manifest.id,
              instrumentId,
              error,
              `chart parameter validation (${timeframe})`,
            );
          }
        }

        const singleEnabled = singleConfig
          ? singleConfig.enabled
          : !isClassic && instanceConfigs.length === 0 && this.defaultPluginEnabled;

        if (singleEnabled) {
          try {
            const params = this.registry.validateParams(
              plugin.manifest.id,
              singleConfig?.params ?? {},
            );
            const instanceKey = allocateInstanceKey(plugin.manifest.id);
            enabledPlugins.push({ plugin, instanceKey, params });
            addedForPlugin = true;
          } catch (error) {
            this.reportPluginComputeError(
              plugin.manifest.id,
              instrumentId,
              error,
              `chart parameter validation (${timeframe})`,
            );
          }
        }

        if (!addedForPlugin) {
          if (options.persistOverlays && activeOverlayPlugins?.has(plugin.manifest.id)) {
            this.store.deactivatePluginOverlays(
              instrumentId,
              timeframe,
              plugin.manifest.id,
              cutoffTs,
            );
          }
          if (this.failingPluginKeys.has(`${plugin.manifest.id}|${instrumentId}`)) {
            this.resolvePluginComputeErrorIfNeeded(
              plugin.manifest.id,
              instrumentId,
              "plugin_disabled",
            );
          }
        }
      }
    }

    if (enabledPlugins.length === 0) {
      return this.buildEmptyChartStateWithAnalytics(instrumentId, timeframe, cutoffTs, options);
    }

    const shouldComputeRichAnalytics =
      options.pluginIds === undefined && options.instances === undefined;
    const activeInstrument = this.dataFoundation.instruments.get(instrumentId);
    const isDerivativeCapable =
      activeInstrument !== null && activeInstrument.contractType !== "spot";
    const extraTimeframesSet = new Set<Timeframe>();
    const computablePlugins: Array<(typeof enabledPlugins)[number]> = [];
    const allowAux = options.includeDerivatives ?? true;
    let needDerivatives =
      allowAux &&
      isDerivativeCapable &&
      (shouldComputeRichAnalytics || options.includeClimate === true);

    for (const entry of enabledPlugins) {
      try {
        const reqs = resolveEffectivePluginDataRequirements(entry.plugin, entry.params, timeframe);
        for (const extraTf of reqs?.extraTimeframes ?? []) {
          if (extraTf !== timeframe) {
            extraTimeframesSet.add(extraTf);
          }
        }
        if (allowAux) {
          if (reqs === undefined) {
            needDerivatives = true;
          } else if ((reqs.derivativeKinds?.length ?? 0) > 0) {
            needDerivatives = true;
          }
        }
        computablePlugins.push(entry);
      } catch (error) {
        this.reportPluginComputeError(
          entry.plugin.manifest.id,
          instrumentId,
          error,
          `chart data requirements (${timeframe})`,
        );
      }
    }

    if (computablePlugins.length === 0) {
      return this.buildEmptyChartStateWithAnalytics(instrumentId, timeframe, cutoffTs, options);
    }

    const limitBars = options.limitBars ?? this.defaultLimitBars;
    const baseView = await this.dataFoundation.queryPit({
      instrumentId,
      timeframe,
      cutoffTs,
      limitBars,
      includeDerivatives: needDerivatives,
      ...(options.strictCutoff ? { strictCutoff: true } : {}),
      ...(options.localOnly ? { localOnly: true } : {}),
    });
    const view = await this.attachExtraTimeframeBars(
      baseView,
      instrumentId,
      baseView.cutoffTs,
      limitBars,
      extraTimeframesSet,
      options.strictCutoff,
      options.localOnly,
    );
    const ctx = createPluginReadonlyContext(view);

    const seriesByPlugin: Record<string, readonly CoreIndicatorPoint[]> = {};
    const seriesMetaByPlugin: Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>> = {};
    const seriesByInstance: Record<string, readonly CoreIndicatorPoint[]> = {};
    const seriesMetaByInstance: Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>> =
      {};
    const instances: SnapshotReplayInstance[] = [];
    const candidateOverlaysByPlugin = new Map<string, ChartOverlay[]>();
    const allOverlays: ChartOverlay[] = [];
    const allSignals: EmittedPluginSignal[] = [];

    const computedEntries: Array<{
      readonly entry: (typeof computablePlugins)[number];
      readonly series: readonly CoreIndicatorPoint[];
      readonly seriesMeta?: Readonly<Record<string, PluginSeriesRenderMeta>>;
      readonly candidateOverlays: ChartOverlay[];
      readonly rawSignals: readonly PluginSignalEmission[];
    }> = [];

    for (const entry of computablePlugins) {
      const { plugin, params, rawInstanceId } = entry;
      try {
        const result = plugin.compute(ctx, params);
        const series = buildCoreSeriesPoints(result);
        const seriesMeta = resolvePluginSeriesMeta(plugin, params);
        const candidateOverlays = this.buildPluginCandidateOverlays(
          plugin,
          result,
          instrumentId,
          timeframe,
          cutoffTs,
          rawInstanceId,
        );
        let bucket = candidateOverlaysByPlugin.get(plugin.manifest.id);
        if (!bucket) {
          bucket = [];
          candidateOverlaysByPlugin.set(plugin.manifest.id, bucket);
        }
        bucket.push(...candidateOverlays);
        computedEntries.push({
          entry,
          series,
          ...(seriesMeta ? { seriesMeta } : {}),
          candidateOverlays,
          rawSignals: result.signals ?? [],
        });

        this.resolvePluginComputeErrorIfNeeded(
          plugin.manifest.id,
          instrumentId,
          "plugin_compute_succeeded",
        );
      } catch (error) {
        this.reportPluginComputeError(
          plugin.manifest.id,
          instrumentId,
          error,
          `chart evaluation (${timeframe})`,
        );
      }
    }

    const syncedOverlaysByPlugin = new Map<string, readonly ChartOverlay[]>();
    for (const [pluginId, candidates] of candidateOverlaysByPlugin.entries()) {
      const activeProjected = this.store.syncScriptOverlays(
        instrumentId,
        timeframe,
        pluginId,
        candidates,
        cutoffTs,
        options.persistOverlays ?? false,
      );
      syncedOverlaysByPlugin.set(pluginId, activeProjected);
      allOverlays.push(...activeProjected);
    }

    for (const item of computedEntries) {
      const { entry, series, seriesMeta, candidateOverlays, rawSignals } = item;
      const { plugin, instanceKey, rawInstanceId, params } = entry;
      const candidateIdSet = new Set(candidateOverlays.map((ov) => ov.overlayId));
      const syncedForPlugin = syncedOverlaysByPlugin.get(plugin.manifest.id) ?? [];
      const instanceOverlays = syncedForPlugin.filter((ov) => candidateIdSet.has(ov.overlayId));

      if (seriesByPlugin[plugin.manifest.id] === undefined) {
        seriesByPlugin[plugin.manifest.id] = series;
        if (seriesMeta) {
          seriesMetaByPlugin[plugin.manifest.id] = seriesMeta;
        }
      }
      seriesByInstance[instanceKey] = series;
      if (seriesMeta) {
        seriesMetaByInstance[instanceKey] = seriesMeta;
      }

      const instanceSignals: SnapshotReplaySignal[] = [];
      for (const signal of rawSignals) {
        allSignals.push({
          pluginId: plugin.manifest.id,
          ...(rawInstanceId !== undefined ? { instanceId: rawInstanceId } : {}),
          signal,
        });
        instanceSignals.push({
          pluginId: plugin.manifest.id,
          ...(rawInstanceId !== undefined ? { instanceId: rawInstanceId } : {}),
          signal,
        });
      }

      instances.push({
        pluginId: plugin.manifest.id,
        instanceId: instanceKey,
        version: plugin.manifest.version,
        params,
        ...(isClassicPlugin(plugin) ? { classic: true } : {}),
        displayName: plugin.manifest.displayName,
        series,
        ...(seriesMeta ? { seriesMeta } : {}),
        overlays: instanceOverlays,
        signals: instanceSignals,
      });

      if (isLivePersist) {
        this.eventStreamImpl.emit({
          type: "plugin.evaluated",
          tsUtc: this.now(),
          instrumentId,
          timeframe,
          pluginId: plugin.manifest.id,
          ...(rawInstanceId !== undefined ? { instanceId: rawInstanceId } : {}),
          cutoffTs: view.cutoffTs,
          overlays: instanceOverlays,
          series,
          ...(seriesMeta ? { seriesMeta } : {}),
        });
      }
    }

    const aggregatedSignals = computeAggregatedSignals(allSignals);
    const includeClimate =
      options.includeClimate ?? (!options.persistOverlays && shouldComputeRichAnalytics);
    const richAnalytics =
      shouldComputeRichAnalytics || options.includeClimate === true
        ? await this.computeLiveSunkenAnalytics({
            view,
            limitBars,
            activeTfRegimePoints: seriesByPlugin["indicator.market-regime"],
            includeClimate,
          })
        : null;

    return {
      projection: {
        instrumentId,
        timeframe,
        cutoffTs: view.cutoffTs,
        seriesByPlugin,
        seriesMetaByPlugin,
        instances,
        seriesByInstance,
        seriesMetaByInstance,
        overlays: allOverlays,
        signals: allSignals,
        aggregatedSignals,
        ...(richAnalytics
          ? {
              ...(richAnalytics.climateSummary
                ? { climateSummary: richAnalytics.climateSummary }
                : {}),
              marketDataSeries: richAnalytics.marketDataSeries,
            }
          : {}),
      },
      evaluatedView: view,
    };
  }

  private registerQueuedTick(tick: MarketTickEvent): { readonly tsAvailable: number } {
    const token = { tsAvailable: tick.tsAvailable };
    this.queuedTicks.add(token);
    const list = this.queuedTickTokens.get(tick);
    if (list) {
      list.push(token);
    } else {
      this.queuedTickTokens.set(tick, [token]);
    }
    return token;
  }

  private takeOrCreateQueuedTickToken(tick: MarketTickEvent): { readonly tsAvailable: number } {
    const list = this.queuedTickTokens.get(tick);
    if (list && list.length > 0) {
      const token = list.shift()!;
      if (list.length === 0) {
        this.queuedTickTokens.delete(tick);
      }
      return token;
    }
    const token = { tsAvailable: tick.tsAvailable };
    this.queuedTicks.add(token);
    return token;
  }

  private releaseQueuedTickToken(token: { readonly tsAvailable: number }): void {
    this.queuedTicks.delete(token);
    this.watchlistAlertAggregator.onQueuedTickSettled();
  }

  private releaseBufferedTick(tick: MarketTickEvent): void {
    const list = this.queuedTickTokens.get(tick);
    if (!list || list.length === 0) {
      return;
    }
    const token = list.shift()!;
    if (list.length === 0) {
      this.queuedTickTokens.delete(tick);
    }
    this.releaseQueuedTickToken(token);
  }

  async processMarketTick(tick: MarketTickEvent): Promise<readonly AlertTriggerEvent[]> {
    const token = this.takeOrCreateQueuedTickToken(tick);
    return this.enqueue(async () => {
      try {
        return await this.processSingleTickInternal(tick);
      } finally {
        this.releaseQueuedTickToken(token);
      }
    });
  }

  private hasNonWatchlistStreamOwner(instrumentId: string, timeframe: Timeframe): boolean {
    if (
      this.focusedStreamTargets.some(
        (t) => t.instrumentId === instrumentId && t.timeframe === timeframe,
      )
    ) {
      return true;
    }
    if (
      this.store
        .listAlertRules(instrumentId)
        .some(
          (r) =>
            resolveAlertStatus(r) === "active" &&
            r.enabled &&
            r.timeframe === timeframe,
        )
    ) {
      return true;
    }
    if (
      PINNED_COLLECTOR_TIMEFRAMES.includes(timeframe) &&
      this.store.listPinnedCollectors().includes(instrumentId)
    ) {
      return true;
    }
    if (timeframe === "1m") {
      if (this.executionEngine?.listActiveRoundInstruments().includes(instrumentId)) {
        return true;
      }
    }
    return false;
  }

  private isWatchlistOnlyStream(instrumentId: string, timeframe: Timeframe): boolean {
    if (this.hasNonWatchlistStreamOwner(instrumentId, timeframe)) {
      return false;
    }
    const directWl = this.activeWatchlistAlertsByStreamKey.get(`${timeframe}|${instrumentId}`);
    return Boolean(directWl && directWl.length > 0);
  }

  private shouldComputeChartStateForStream(tick: MarketTickEvent): boolean {
    if (
      this.focusedStreamTargets.some(
        (t) => t.instrumentId === tick.instrumentId && t.timeframe === tick.timeframe,
      )
    ) {
      return true;
    }
    const singleRules = this.store.listAlertRules(tick.instrumentId);
    if (
      singleRules.some(
        (r) =>
          resolveAlertStatus(r) === "active" &&
          r.enabled &&
          r.timeframe === tick.timeframe,
      )
    ) {
      return true;
    }
    const indexedWl =
      this.activeWatchlistAlertsByStreamKey.get(`${tick.timeframe}|${tick.instrumentId}`) ?? [];
    return indexedWl.some((r) => r.condition.kind === "plugin_signal");
  }

  private async processSingleTickInternal(
    tick: MarketTickEvent,
  ): Promise<readonly AlertTriggerEvent[]> {
    const isWatchlistOnly = this.isWatchlistOnlyStream(tick.instrumentId, tick.timeframe);
    const localOnlyEval = isWatchlistOnly;

    const streamKey = `${tick.instrumentId}:${tick.timeframe}`;
    const prevCloseTs = this.lastCloseTsByStream.get(streamKey);
    if (prevCloseTs !== undefined && tick.tsEvent < prevCloseTs) {
      if (tick.isBarClosed) this.observeTheses(tick.bar);
      // Late historical/out-of-order bar is persisted in Viewing Cache only; never evaluate or broadcast as live.
      return [];
    }

    this.eventStreamImpl.emit({
      type: "market.tick",
      tsUtc: this.now(),
      tick,
    });

    let projection: ChartStateProjection | null = null;
    let evaluatedView: PointInTimeView | null = null;
    if (
      tick.isBarClosed &&
      (!localOnlyEval || this.shouldComputeChartStateForStream(tick))
    ) {
      const computed = await this.computeChartStateWithView(
        tick.instrumentId,
        tick.timeframe,
        tick.tsAvailable,
        {
          persistOverlays: true,
          strictCutoff: true,
          ...(localOnlyEval ? { localOnly: true } : {}),
        },
      );
      projection = computed.projection;
      evaluatedView = computed.evaluatedView;
    }

    if (tick.isBarClosed && tick.bar.isClosed) {
      this.observeTheses(tick.bar);
    }
    const triggered = await this.evaluateAlertsForTick(tick, projection, evaluatedView);
    await this.evaluateWatchlistAlertsForTick(tick, projection, evaluatedView);
    const isFreshOrEqual = prevCloseTs === undefined || tick.tsEvent >= prevCloseTs;
    if (this.executionEngine && isFreshOrEqual) {
      const currentFinest = this.executionTickTimeframeByInstrument.get(tick.instrumentId);
      if (
        currentFinest === undefined ||
        TIMEFRAME_DURATION_MS[tick.timeframe] <= TIMEFRAME_DURATION_MS[currentFinest]
      ) {
        if (
          currentFinest === undefined ||
          TIMEFRAME_DURATION_MS[tick.timeframe] < TIMEFRAME_DURATION_MS[currentFinest]
        ) {
          this.executionTickTimeframeByInstrument.set(tick.instrumentId, tick.timeframe);
        }
        await this.executionEngine.processMarketBar(tick.bar, tick.tsAvailable);
      }
    }
    if (isFreshOrEqual) {
      const barClose = assertDecimalStr(tick.bar.close);
      const barHigh = assertDecimalStr(tick.bar.high);
      const barLow = assertDecimalStr(tick.bar.low);
      this.lastCloseByStream.set(streamKey, barClose);
      this.lastCloseTsByStream.set(streamKey, tick.tsEvent);
      if (tick.isBarClosed) {
        this.lastBarExtremeByStream.delete(streamKey);
      } else {
        const prevExtreme = this.lastBarExtremeByStream.get(streamKey);
        const sameBar = prevExtreme !== undefined && prevExtreme.tsEvent === tick.tsEvent;
        this.lastBarExtremeByStream.set(streamKey, {
          tsEvent: tick.tsEvent,
          high: sameBar && cmpDec(prevExtreme.high, barHigh) > 0 ? prevExtreme.high : barHigh,
          low: sameBar && cmpDec(prevExtreme.low, barLow) < 0 ? prevExtreme.low : barLow,
        });
      }
    }
    return triggered;
  }

  private async evaluateAlertsForTick(
    tick: MarketTickEvent,
    projection: ChartStateProjection | null,
    mainEvaluatedView: PointInTimeView | null,
  ): Promise<readonly AlertTriggerEvent[]> {
    const rules = this.store
      .listAlertRules(tick.instrumentId)
      .filter(
        (r) =>
          resolveAlertStatus(r) === "active" &&
          r.enabled &&
          r.timeframe === tick.timeframe,
      );

    if (rules.length === 0) {
      if (this.alertPausedInstruments.has(tick.instrumentId)) {
        const instrumentHealth = this.healthReader.getInstrumentHealth(tick.instrumentId);
        if (!instrumentHealth.pauseAlerts) {
          this.alertPausedInstruments.delete(tick.instrumentId);
          this.recordAlertEvaluatorCheck(tick.instrumentId, false);
        }
      }
      return [];
    }

    const instrumentHealth = this.healthReader.getInstrumentHealth(tick.instrumentId);
    if (instrumentHealth.pauseAlerts) {
      if (!this.alertPausedInstruments.has(tick.instrumentId)) {
        this.alertPausedInstruments.add(tick.instrumentId);
        this.recordAlertEvaluatorCheck(
          tick.instrumentId,
          true,
          instrumentHealth.degradedNotice,
        );
      }
      return [];
    }
    if (this.alertPausedInstruments.delete(tick.instrumentId)) {
      this.recordAlertEvaluatorCheck(tick.instrumentId, false);
    }

    const streamKey = `${tick.instrumentId}:${tick.timeframe}`;
    const prevClose = this.lastCloseByStream.get(streamKey);
    const prevExtreme = this.lastBarExtremeByStream.get(streamKey);
    const sameBarExtreme =
      prevExtreme !== undefined && prevExtreme.tsEvent === tick.tsEvent ? prevExtreme : undefined;
    const activeOverlays = this.store.listOverlays(tick.instrumentId, tick.timeframe);
    const overlayById = new Map<string, ChartOverlay>();
    for (const ov of activeOverlays) {
      overlayById.set(ov.overlayId, ov);
    }
    if (projection) {
      for (const ov of projection.overlays) {
        if (!overlayById.has(ov.overlayId)) {
          overlayById.set(ov.overlayId, ov);
        }
      }
    }

    const instrument = this.dataFoundation.instruments.get(tick.instrumentId);
    const priceTick = instrument?.priceTick ?? assertDecimalStr("0");

    const indicatorRulesToEvaluate = tick.isBarClosed
      ? rules.filter((rule) => {
          if (rule.condition.kind !== "indicator_condition") return false;
          const lastTriggered = this.lastTriggerTsByAlert.get(rule.alertId);
          return lastTriggered === undefined || tick.tsAvailable - lastTriggered >= rule.cooldownMs;
        })
      : [];
    const indicatorMatches =
      indicatorRulesToEvaluate.length > 0
        ? await evaluateIndicatorAlertRules({
            rules: indicatorRulesToEvaluate,
            tick,
            registry: this.registry,
            dataFoundation: this.dataFoundation,
            attachExtraTimeframeBars: this.attachExtraTimeframeBars.bind(this),
            defaultLimitBars: this.defaultLimitBars,
          })
        : new Map<string, IndicatorRuleEvaluationMatch>();

    const pluginSignalRulesToEvaluate = tick.isBarClosed
      ? rules.filter((rule) => {
          if (rule.condition.kind !== "plugin_signal") return false;
          const lastTriggered = this.lastTriggerTsByAlert.get(rule.alertId);
          return lastTriggered === undefined || tick.tsAvailable - lastTriggered >= rule.cooldownMs;
        })
      : [];
    const computedPluginIds = new Set(
      (projection?.instances ?? []).map((inst) => inst.pluginId),
    );
    const missingSignalPluginIds = [
      ...new Set(
        pluginSignalRulesToEvaluate
          .map((rule) => (rule.condition.kind === "plugin_signal" ? rule.condition.pluginId : ""))
          .filter((pid) => pid.length > 0 && !computedPluginIds.has(pid)),
      ),
    ];
    const extraSignalResult =
      missingSignalPluginIds.length > 0
        ? await this.computeChartStateWithView(
            tick.instrumentId,
            tick.timeframe,
            tick.tsAvailable,
            {
              persistOverlays: false,
              strictCutoff: true,
              pluginIds: missingSignalPluginIds,
            },
          )
        : null;
    const extraSignalProjection = extraSignalResult?.projection ?? null;
    const extraEvaluatedView = extraSignalResult?.evaluatedView ?? null;
    const extraSignalPluginIdSet = new Set(missingSignalPluginIds);
    const combinedSignals: readonly EmittedPluginSignal[] = extraSignalProjection
      ? [...(projection?.signals ?? []), ...extraSignalProjection.signals]
      : (projection?.signals ?? []);
    const extraPluginEntriesById = new Map<string, SnapshotPluginContextEntry[]>();
    for (const inst of extraSignalProjection?.instances ?? []) {
      const regPlugin = this.registry.get(inst.pluginId);
      const isClassic = regPlugin ? isClassicPlugin(regPlugin) : inst.classic === true;
      const entry: SnapshotPluginContextEntry = {
        pluginId: inst.pluginId,
        ...(inst.instanceId !== inst.pluginId ? { instanceId: inst.instanceId } : {}),
        version: inst.version,
        enabled: true,
        params: inst.params,
        ...(isClassic
          ? {
              classic: true,
              displayName: inst.displayName,
              source: "SCRIPT" as const,
            }
          : {}),
      };
      const existingList = extraPluginEntriesById.get(inst.pluginId);
      if (existingList) {
        existingList.push(entry);
      } else {
        extraPluginEntriesById.set(inst.pluginId, [entry]);
      }
    }

    const triggered: AlertTriggerEvent[] = [];
    let shouldRefreshStreams = false;

    for (const rule of rules) {
      const lastTriggered = this.lastTriggerTsByAlert.get(rule.alertId);
      if (lastTriggered !== undefined && tick.tsAvailable - lastTriggered < rule.cooldownMs) {
        continue;
      }

      const indicatorMatch = indicatorMatches.get(rule.alertId);
      const match = this.matchAlertCondition(
        rule.condition,
        rule,
        tick,
        prevClose,
        sameBarExtreme,
        overlayById,
        priceTick,
        combinedSignals,
        indicatorMatch,
      );
      if (!match.matched) {
        continue;
      }

      const basePluginContext = this.collectPluginContext();
      const extraSignalEntries =
        match.pluginId !== undefined ? extraPluginEntriesById.get(match.pluginId) : undefined;
      let pluginContext: readonly SnapshotPluginContextEntry[] = basePluginContext;
      if (indicatorMatch && indicatorMatch.triggeredEntries.length > 0) {
        pluginContext = sortSnapshotPluginContextEntries([
          ...pluginContext,
          ...indicatorMatch.triggeredEntries.filter(
            (entry) =>
              !pluginContext.some(
                (existing) =>
                  existing.pluginId === entry.pluginId &&
                  existing.instanceId === entry.instanceId,
              ),
          ),
        ]);
      }
      if (extraSignalEntries && extraSignalEntries.length > 0 && match.pluginId !== undefined) {
        const matchedPluginId = match.pluginId;
        const overriddenInstanceIds = new Set(
          extraSignalEntries.map((entry) => entry.instanceId),
        );
        pluginContext = sortSnapshotPluginContextEntries([
          ...pluginContext.filter(
            (existing) =>
              existing.pluginId !== matchedPluginId ||
              !overriddenInstanceIds.has(existing.instanceId),
          ),
          ...extraSignalEntries,
        ]);
      }
      const freezeView =
        indicatorMatch?.evaluatedView ??
        (match.pluginId !== undefined && extraSignalPluginIdSet.has(match.pluginId)
          ? extraEvaluatedView
          : mainEvaluatedView);
      const alertLimitBars =
        freezeView && freezeView.bars.length > 0
          ? freezeView.bars.length
          : this.defaultLimitBars;
      const snapshot = await this.freezeEvidenceSnapshot(
        {
          instrumentId: tick.instrumentId,
          timeframe: tick.timeframe,
          cutoffTs: tick.tsAvailable,
          limitBars: alertLimitBars,
          includeDerivatives:
            freezeView !== null
              ? freezeView.derivatives.length > 0 ||
                this.conditionRequiresDerivatives(rule.condition, tick.timeframe)
              : true,
          ...(freezeView ? { strictCutoff: true } : {}),
        },
        "ALERT_TRIGGER",
        {
          pluginContext,
          ...(freezeView ? { evaluatedView: freezeView } : {}),
        },
      );

      if (this.isClosed || this.healthReader.getInstrumentHealth(tick.instrumentId).pauseAlerts) {
        continue;
      }
      const deactivateOnTrigger = resolveAlertTriggerOnce(rule);
      const commitTs = this.now();
      const commitResult = this.store.commitAlertTriggerIfActive({
        alertId: rule.alertId,
        expectedUpdatedTs: rule.updatedTs,
        trigger: {
          triggerId: `trig-${randomUUID()}`,
          alertId: rule.alertId,
          instrumentId: tick.instrumentId,
          timeframe: tick.timeframe,
          snapshotId: snapshot.snapshotId,
          triggerPrice: match.triggerPrice ?? assertDecimalStr(tick.bar.close),
          tsTriggered: tick.tsAvailable,
          message: match.message,
          triggerBar: tick.bar,
          ...(prevClose !== undefined ? { prevClose } : {}),
          ...(match.overlayId ? { overlayId: match.overlayId } : {}),
          ...(match.pluginId ? { pluginId: match.pluginId } : {}),
        },
        deactivateOnTrigger,
        deactivatedTs: commitTs,
      });
      if (!commitResult.committed || !commitResult.trigger) {
        continue;
      }

      const triggerEvent = commitResult.trigger;
      this.lastTriggerTsByAlert.set(rule.alertId, tick.tsAvailable);
      triggered.push(triggerEvent);

      if (commitResult.deactivatedRule) {
        this.eventStreamImpl.emit({
          type: "alert.updated",
          tsUtc: commitTs,
          alert: commitResult.deactivatedRule,
        });
        shouldRefreshStreams = true;
      }

      this.eventStreamImpl.emit({
        type: "alert.triggered",
        tsUtc: commitTs,
        trigger: triggerEvent,
      });
    }

    if (shouldRefreshStreams) {
      await this.refreshManagedStreams();
    }

    return triggered;
  }

  private async evaluateWatchlistAlertsForTick(
    tick: MarketTickEvent,
    projection: ChartStateProjection | null,
    mainEvaluatedView: PointInTimeView | null,
  ): Promise<void> {
    const rules =
      this.activeWatchlistAlertsByStreamKey.get(`${tick.timeframe}|${tick.instrumentId}`) ?? [];
    if (rules.length === 0) {
      return;
    }

    const instrumentHealth = this.healthReader.getInstrumentHealth(tick.instrumentId);
    if (instrumentHealth.pauseAlerts) {
      return;
    }

    const eligibleRules = rules.filter(
      (r) => !this.watchlistAlertAggregator.isInCooldown(r, tick.instrumentId, tick.tsAvailable),
    );
    if (eligibleRules.length === 0) {
      return;
    }

    const streamKey = `${tick.instrumentId}:${tick.timeframe}`;
    const prevClose = this.lastCloseByStream.get(streamKey);
    const prevExtreme = this.lastBarExtremeByStream.get(streamKey);
    const sameBarExtreme =
      prevExtreme !== undefined && prevExtreme.tsEvent === tick.tsEvent ? prevExtreme : undefined;
    const instrument = this.dataFoundation.instruments.get(tick.instrumentId);
    const priceTick = instrument?.priceTick ?? assertDecimalStr("0");
    const emptyOverlays = new Map<string, ChartOverlay>();

    const indicatorRulesToEvaluate = tick.isBarClosed
      ? eligibleRules.filter((r) => r.condition.kind === "indicator_condition")
      : [];
    const indicatorMatches =
      indicatorRulesToEvaluate.length > 0
        ? await evaluateIndicatorAlertRules({
            rules: indicatorRulesToEvaluate.map((r) => ({
              alertId: r.watchlistAlertId,
              condition: r.condition,
              source: r.source,
            })),
            tick,
            registry: this.registry,
            dataFoundation: this.dataFoundation,
            attachExtraTimeframeBars: this.attachExtraTimeframeBars.bind(this),
            defaultLimitBars: this.defaultLimitBars,
            localOnly: true,
          })
        : new Map<string, IndicatorRuleEvaluationMatch>();

    const pluginSignalRulesToEvaluate = tick.isBarClosed
      ? eligibleRules.filter((r) => r.condition.kind === "plugin_signal")
      : [];
    const computedPluginIds = new Set(
      (projection?.instances ?? []).map((inst) => inst.pluginId),
    );
    const missingSignalPluginIds = [
      ...new Set(
        pluginSignalRulesToEvaluate
          .map((r) => (r.condition.kind === "plugin_signal" ? r.condition.pluginId : ""))
          .filter((pid) => pid.length > 0 && !computedPluginIds.has(pid)),
      ),
    ];
    const extraSignalResult =
      missingSignalPluginIds.length > 0
        ? await this.computeChartStateWithView(
            tick.instrumentId,
            tick.timeframe,
            tick.tsAvailable,
            {
              persistOverlays: false,
              strictCutoff: true,
              localOnly: true,
              pluginIds: missingSignalPluginIds,
            },
          )
        : null;
    const extraSignalProjection = extraSignalResult?.projection ?? null;
    const extraEvaluatedView = extraSignalResult?.evaluatedView ?? null;
    const extraSignalPluginIdSet = new Set(missingSignalPluginIds);
    const combinedSignals: readonly EmittedPluginSignal[] = extraSignalProjection
      ? [...(projection?.signals ?? []), ...extraSignalProjection.signals]
      : (projection?.signals ?? []);
    const extraPluginEntriesById = new Map<string, SnapshotPluginContextEntry[]>();
    for (const inst of extraSignalProjection?.instances ?? []) {
      const regPlugin = this.registry.get(inst.pluginId);
      const isClassic = regPlugin ? isClassicPlugin(regPlugin) : inst.classic === true;
      const entry: SnapshotPluginContextEntry = {
        pluginId: inst.pluginId,
        ...(inst.instanceId !== inst.pluginId ? { instanceId: inst.instanceId } : {}),
        version: inst.version,
        enabled: true,
        params: inst.params,
        ...(isClassic
          ? {
              classic: true,
              displayName: inst.displayName,
              source: "SCRIPT" as const,
            }
          : {}),
      };
      const existingList = extraPluginEntriesById.get(inst.pluginId);
      if (existingList) {
        existingList.push(entry);
      } else {
        extraPluginEntriesById.set(inst.pluginId, [entry]);
      }
    }

    for (const rule of eligibleRules) {
      const indicatorMatch = indicatorMatches.get(rule.watchlistAlertId);
      const match = this.matchAlertCondition(
        rule.condition,
        rule,
        tick,
        prevClose,
        sameBarExtreme,
        emptyOverlays,
        priceTick,
        combinedSignals,
        indicatorMatch,
      );
      if (!match.matched) {
        continue;
      }
      const reservation = this.watchlistAlertAggregator.reserveHit(
        rule,
        tick.instrumentId,
        tick.tsAvailable,
      );
      if (!reservation) {
        continue;
      }

      const basePluginContext = this.collectPluginContext();
      const extraSignalEntries =
        match.pluginId !== undefined ? extraPluginEntriesById.get(match.pluginId) : undefined;
      let pluginContext: readonly SnapshotPluginContextEntry[] = basePluginContext;
      if (indicatorMatch && indicatorMatch.triggeredEntries.length > 0) {
        pluginContext = sortSnapshotPluginContextEntries([
          ...pluginContext,
          ...indicatorMatch.triggeredEntries.filter(
            (entry) =>
              !pluginContext.some(
                (existing) =>
                  existing.pluginId === entry.pluginId &&
                  existing.instanceId === entry.instanceId,
              ),
          ),
        ]);
      }
      if (extraSignalEntries && extraSignalEntries.length > 0 && match.pluginId !== undefined) {
        const matchedPluginId = match.pluginId;
        const overriddenInstanceIds = new Set(
          extraSignalEntries.map((entry) => entry.instanceId),
        );
        pluginContext = sortSnapshotPluginContextEntries([
          ...pluginContext.filter(
            (existing) =>
              existing.pluginId !== matchedPluginId ||
              !overriddenInstanceIds.has(existing.instanceId),
          ),
          ...extraSignalEntries,
        ]);
      }

      const freezeView =
        indicatorMatch?.evaluatedView ??
        (match.pluginId !== undefined && extraSignalPluginIdSet.has(match.pluginId)
          ? extraEvaluatedView
          : mainEvaluatedView);
      const wlLimitBars =
        freezeView && freezeView.bars.length > 0
          ? freezeView.bars.length
          : Math.min(this.defaultLimitBars, 300);
      let snapshot: EvidenceSnapshot;
      try {
        snapshot = await this.freezeEvidenceSnapshot(
          {
            instrumentId: tick.instrumentId,
            timeframe: tick.timeframe,
            cutoffTs: tick.tsAvailable,
            limitBars: wlLimitBars,
            includeDerivatives:
              freezeView !== null
                ? freezeView.derivatives.length > 0 ||
                  this.conditionRequiresDerivatives(rule.condition, tick.timeframe)
                : this.conditionRequiresDerivatives(rule.condition, tick.timeframe),
            ...(freezeView ? { strictCutoff: true } : {}),
            localOnly: true,
          },
          "ALERT_TRIGGER",
          {
            pluginContext,
            ...(freezeView ? { evaluatedView: freezeView } : {}),
          },
        );
      } catch (error) {
        this.watchlistAlertAggregator.cancelReservation(reservation);
        this.healthReporter.reportAnomaly({
          code: "WATCHLIST_ALERT_SNAPSHOT_FAILED",
          category: "storage",
          severity: "warn",
          sourceLayer: "core",
          instrumentId: tick.instrumentId,
          message: `Failed to freeze snapshot for watchlist alert '${rule.watchlistAlertId}': ${error instanceof Error ? error.message : String(error)}`,
          ts: this.now(),
        });
        continue;
      }

      // Re-check rule lifecycle, version, membership, health, and cooldown after awaiting snapshot freeze.
      if (this.isClosed) {
        this.watchlistAlertAggregator.cancelReservation(reservation);
        return;
      }
      const latestRule = this.store.getWatchlistAlertRule(rule.watchlistAlertId);
      if (
        !latestRule ||
        latestRule.updatedTs !== rule.updatedTs ||
        resolveWatchlistAlertStatus(latestRule) !== "active" ||
        !latestRule.enabled ||
        !this.resolveWatchlistAlertInstruments(latestRule).includes(tick.instrumentId) ||
        this.healthReader.getInstrumentHealth(tick.instrumentId).pauseAlerts ||
        this.watchlistAlertAggregator.isInCooldown(
          latestRule,
          tick.instrumentId,
          tick.tsAvailable,
        )
      ) {
        this.watchlistAlertAggregator.cancelReservation(reservation);
        continue;
      }

      const hit: WatchlistAlertHit = {
        triggerId: `wtrig-${randomUUID()}`,
        instrumentId: tick.instrumentId,
        snapshotId: snapshot.snapshotId,
        triggerPrice: match.triggerPrice ?? assertDecimalStr(tick.bar.close),
        tsTriggered: tick.tsAvailable,
        message: match.message,
        triggerBar: tick.bar,
        ...(prevClose !== undefined ? { prevClose } : {}),
        ...(match.pluginId ? { pluginId: match.pluginId } : {}),
      };
      this.watchlistAlertAggregator.commitHit(reservation, latestRule, hit);
    }
  }

  private matchAlertCondition(
    condition: AlertCondition | WatchlistAlertCondition,
    rule: Pick<AlertRule, "createdTs" | "updatedTs">,
    tick: MarketTickEvent,
    prevClose: DecimalStr | undefined,
    sameBarExtreme: { readonly high: DecimalStr; readonly low: DecimalStr } | undefined,
    overlayById: ReadonlyMap<string, ChartOverlay>,
    priceTick: DecimalStr,
    signals: readonly EmittedPluginSignal[],
    indicatorMatch?: IndicatorRuleEvaluationMatch,
  ): {
    matched: boolean;
    message: string;
    triggerPrice?: DecimalStr;
    overlayId?: string;
    pluginId?: string;
  } {
    const barOpen = assertDecimalStr(tick.bar.open);
    const barHigh = assertDecimalStr(tick.bar.high);
    const barLow = assertDecimalStr(tick.bar.low);
    const barClose = assertDecimalStr(tick.bar.close);
    const refPrice = prevClose ?? barOpen;
    const ruleArmedTs = Math.max(rule.createdTs, rule.updatedTs);
    const armedMidUnclosedBar = !tick.isBarClosed && ruleArmedTs > tick.tsEvent;

    switch (condition.kind) {
      case "price_cross_above": {
        const crossedByClose =
          cmpDec(refPrice, condition.threshold) < 0 &&
          cmpDec(barClose, condition.threshold) >= 0;
        const newlyCrossedHigh =
          !(armedMidUnclosedBar && sameBarExtreme === undefined) &&
          cmpDec(refPrice, condition.threshold) < 0 &&
          cmpDec(barHigh, condition.threshold) >= 0 &&
          (sameBarExtreme === undefined || cmpDec(sameBarExtreme.high, condition.threshold) < 0);
        if (crossedByClose) {
          return {
            matched: true,
            triggerPrice: barClose,
            message: `Price crossed above ${condition.threshold} (close=${barClose})`,
          };
        }
        if (newlyCrossedHigh) {
          return {
            matched: true,
            triggerPrice: barHigh,
            message: `Price crossed above ${condition.threshold} (high=${barHigh}, close=${barClose})`,
          };
        }
        return { matched: false, message: "" };
      }
      case "price_cross_below": {
        const crossedByClose =
          cmpDec(refPrice, condition.threshold) > 0 &&
          cmpDec(barClose, condition.threshold) <= 0;
        const newlyCrossedLow =
          !(armedMidUnclosedBar && sameBarExtreme === undefined) &&
          cmpDec(refPrice, condition.threshold) > 0 &&
          cmpDec(barLow, condition.threshold) <= 0 &&
          (sameBarExtreme === undefined || cmpDec(sameBarExtreme.low, condition.threshold) > 0);
        if (crossedByClose) {
          return {
            matched: true,
            triggerPrice: barClose,
            message: `Price crossed below ${condition.threshold} (close=${barClose})`,
          };
        }
        if (newlyCrossedLow) {
          return {
            matched: true,
            triggerPrice: barLow,
            message: `Price crossed below ${condition.threshold} (low=${barLow}, close=${barClose})`,
          };
        }
        return { matched: false, message: "" };
      }
      case "overlay_touch": {
        const overlay = overlayById.get(condition.overlayId);
        if (!overlay || !overlay.active) {
          return { matched: false, message: "" };
        }
        const tolerance = mulDec(
          priceTick,
          assertDecimalStr(String(condition.toleranceTicks ?? 0)),
        );
        const effectiveArmedTs = Math.max(ruleArmedTs, overlay.updatedTs);
        const armedAfterBarOpen = !tick.isBarClosed && effectiveArmedTs > tick.tsEvent;
        let effectiveLow: DecimalStr;
        let effectiveHigh: DecimalStr;
        if (sameBarExtreme !== undefined) {
          const anchor = prevClose ?? barClose;
          const minSpan = cmpDec(anchor, barClose) <= 0 ? anchor : barClose;
          const maxSpan = cmpDec(anchor, barClose) >= 0 ? anchor : barClose;
          effectiveLow = cmpDec(barLow, sameBarExtreme.low) < 0 ? barLow : minSpan;
          effectiveHigh = cmpDec(barHigh, sameBarExtreme.high) > 0 ? barHigh : maxSpan;
        } else if (armedAfterBarOpen) {
          const anchor = prevClose ?? barClose;
          effectiveLow = cmpDec(anchor, barClose) <= 0 ? anchor : barClose;
          effectiveHigh = cmpDec(anchor, barClose) >= 0 ? anchor : barClose;
        } else {
          effectiveLow = barLow;
          effectiveHigh = barHigh;
        }
        const touched = doesBarTouchOverlay(tick, overlay.geometry, tolerance, {
          low: effectiveLow,
          high: effectiveHigh,
        });
        return {
          matched: touched,
          overlayId: overlay.overlayId,
          message: touched ? `Price touched overlay '${overlay.title}'` : "",
        };
      }
      case "plugin_signal": {
        if (!tick.isBarClosed) {
          return { matched: false, message: "" };
        }
        const matchedSignal = signals.find(
          (item) =>
            item.pluginId === condition.pluginId &&
            item.signal.tsEvent === tick.tsEvent &&
            (condition.signalName === "*" || item.signal.signalName === condition.signalName),
        );
        if (!matchedSignal) {
          return { matched: false, message: "" };
        }
        return {
          matched: true,
          pluginId: condition.pluginId,
          message: `Plugin ${condition.pluginId} emitted ${matchedSignal.signal.signalName} (${matchedSignal.signal.direction})`,
        };
      }
      case "indicator_condition": {
        if (!tick.isBarClosed || !indicatorMatch?.matched) {
          return { matched: false, message: "" };
        }
        return {
          matched: true,
          message: indicatorMatch.message,
          ...(indicatorMatch.pluginId !== undefined ? { pluginId: indicatorMatch.pluginId } : {}),
        };
      }
    }
  }

  async consumeRealtimeOnce(instrumentId: string, timeframe: Timeframe): Promise<void> {
    for await (const tick of this.dataFoundation.subscribeRealtime(instrumentId, timeframe)) {
      await this.processMarketTick(tick);
    }
  }

  startRealtimeStream(
    instrumentId: string,
    timeframe: Timeframe,
    options?: RealtimeSubscriptionOptions,
  ): () => void {
    const streamKey = `${instrumentId}:${timeframe}`;
    const modeKey =
      options?.persistTarget === "viewing"
        ? `viewing:${options.healPreSubscriptionGap === false ? 0 : 1}:${options.healDerivatives === false ? 0 : 1}`
        : "auto:1:1";
    let aborted = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let activeHandle: { abort: () => void; done: Promise<void> } | null = null;

    const stopFn = () => {
      aborted = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        this.streamRetryTimers.delete(retryTimer);
        retryTimer = null;
      }
      if (activeHandle !== null) {
        activeHandle.abort();
        this.activeStreams.delete(activeHandle);
      }
      if (this.managedBarStreams.get(streamKey)?.stop === stopFn) {
        this.managedBarStreams.delete(streamKey);
      }
    };
    const managedEntry = { stop: stopFn, modeKey };

    const runAttempt = (attempt: number) => {
      if (aborted || this.isClosed) {
        return;
      }
      let consecutiveAttempt = attempt;
      const attemptAbort = new AbortController();
      let iterator: AsyncIterator<MarketTickEvent> | null = null;
      let streamError: unknown = null;

      const handle = {
        abort: () => {
          aborted = true;
          if (retryTimer !== null) {
            clearTimeout(retryTimer);
            this.streamRetryTimers.delete(retryTimer);
            retryTimer = null;
          }
          attemptAbort.abort();
          void iterator?.return?.().catch(() => {});
        },
        done: Promise.resolve(),
      };
      activeHandle = handle;
      this.activeStreams.add(handle);

      handle.done = (async () => {
        let wasManaged = false;
        try {
          const iterable = this.dataFoundation.subscribeRealtime(instrumentId, timeframe, {
            ...options,
            signal: attemptAbort.signal,
            onTickBuffered: (tick) => {
              this.registerQueuedTick(tick);
            },
            onTickDiscarded: (tick) => {
              this.releaseBufferedTick(tick);
            },
          });
          iterator = iterable[Symbol.asyncIterator]();
          while (!aborted && !this.isClosed) {
            const step = await iterator.next();
            if (step.done) break;
            if (aborted || this.isClosed) {
              this.releaseBufferedTick(step.value);
              break;
            }
            await this.processMarketTick(step.value);
            consecutiveAttempt = 0;
          }
        } catch (error) {
          if (!aborted && !this.isClosed) {
            streamError = error;
          }
        } finally {
          if (iterator) {
            await iterator.return?.().catch(() => {});
          }
          this.activeStreams.delete(handle);
          if (activeHandle === handle) {
            activeHandle = null;
          }
          if (this.managedBarStreams.get(streamKey)?.stop === stopFn) {
            wasManaged = true;
            this.managedBarStreams.delete(streamKey);
          }

          if (!aborted && !this.isClosed && streamError !== null) {
            const errorMessage =
              streamError instanceof Error ? streamError.message : String(streamError);
            if (consecutiveAttempt < this.maxStreamRetries) {
              const nextAttempt = consecutiveAttempt + 1;
              this.eventStreamImpl.emit({
                type: "feed.status",
                tsUtc: this.now(),
                status: {
                  streamKey,
                  instrumentId,
                  timeframe,
                  kind: "bars",
                  mode: "RECONNECTING",
                  reconnectAttempt: nextAttempt,
                  gapCount: 0,
                  message: errorMessage,
                  updatedTs: this.now(),
                },
              });
              const delayMs = Math.min(
                this.streamRetryBaseMs * 2 ** consecutiveAttempt,
                30_000,
              );
              retryTimer = setTimeout(() => {
                if (retryTimer !== null) {
                  this.streamRetryTimers.delete(retryTimer);
                  retryTimer = null;
                }
                if (aborted || this.isClosed) return;
                if (wasManaged) {
                  if (!this.computeDesiredBarTargets().has(streamKey)) {
                    return;
                  }
                  if (this.managedBarStreams.has(streamKey)) {
                    return;
                  }
                  this.managedBarStreams.set(streamKey, managedEntry);
                }
                runAttempt(nextAttempt);
              }, delayMs);
              this.streamRetryTimers.add(retryTimer);
            } else {
              this.eventStreamImpl.emit({
                type: "feed.status",
                tsUtc: this.now(),
                status: {
                  streamKey,
                  instrumentId,
                  timeframe,
                  kind: "bars",
                  mode: "OFFLINE",
                  reconnectAttempt: consecutiveAttempt,
                  gapCount: 0,
                  message: `Realtime stream stopped after ${this.maxStreamRetries} retries: ${errorMessage}`,
                  updatedTs: this.now(),
                },
              });
            }
          }
        }
      })();
    };

    runAttempt(0);
    return stopFn;
  }
}
