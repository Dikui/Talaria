import { randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import {
  DEFAULT_OVERLAY_EXTEND_RIGHT,
  MAX_PINNED_COLLECTORS,
  NOOP_HEALTH_READER,
  NOOP_HEALTH_REPORTER,
  addDec,
  assertDecimalStr,
  cmpDec,
  mulDec,
  resolveAlertStatus,
  subDec,
  type AlertCondition,
  type AlertRule,
  type AlertRuleStatus,
  type AlertTriggerEvent,
  type BarRecord,
  type ChartOverlay,
  type ChartOverlayGeometry,
  type CoreEventStream,
  type CoreIndicatorPoint,
  type DataFoundationPort,
  type DecimalStr,
  type DeterministicCorePort,
  type EvidenceSnapshot,
  type HealthReader,
  type HealthReporter,
  type MarketBriefing,
  type MarketTickEvent,
  type ObservationWatchlist,
  type OutputSource,
  type PluginConfig,
  type PluginSeriesRenderMeta,
  type PointInTimeView,
  type SnapshotPluginContextEntry,
  type SnapshotReplayParameterSource,
  type SnapshotReplayPayload,
  type SnapshotReplaySignal,
  type Timeframe,
} from "@talaria/types";
import {
  createPluginReadonlyContext,
  resolveEffectivePluginDataRequirements,
  type PluginComputedResult,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";
import {
  CoreStateStore,
  type AlertRuleListFilter,
  type BriefingListFilter,
  type HumanOverlayEditPatch,
  type OverlayListFilter,
} from "./core-state-store.js";
import type { WatchlistListFilter } from "./watchlist-store.js";
import { CoreEventStreamImpl } from "./event-stream.js";
import { DisabledExecutionSeam } from "./execution-seam.js";
import { PluginRegistry, type PluginReloadSummary } from "./plugin-registry.js";

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

export { MAX_PINNED_COLLECTORS };

export interface DeterministicCoreOptions {
  readonly dataFoundation: DataFoundationPort;
  readonly registry?: PluginRegistry;
  readonly pluginsDir?: string;
  readonly userPluginsDir?: string;
  readonly dbPath?: string;
  readonly defaultLimitBars?: number;
  readonly defaultPluginEnabled?: boolean;
  readonly now?: () => number;
  readonly streamRetryBaseMs?: number;
  readonly maxStreamRetries?: number;
  readonly healthReporter?: HealthReporter;
  readonly healthReader?: HealthReader;
  readonly health?: HealthReporter & Partial<HealthReader>;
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
  readonly pluginIds?: readonly string[];
}

export interface EmittedPluginSignal {
  readonly pluginId: string;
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
  readonly overlays: readonly ChartOverlay[];
  readonly signals: readonly EmittedPluginSignal[];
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
): boolean {
  const barLow = assertDecimalStr(tick.bar.low);
  const barHigh = assertDecimalStr(tick.bar.high);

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
  readonly executionSeam: DisabledExecutionSeam;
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
  private readonly lastBarExtremeByStream = new Map<
    string,
    { readonly tsEvent: number; readonly high: DecimalStr; readonly low: DecimalStr }
  >();
  private readonly lastTriggerTsByAlert: Map<string, number>;
  private readonly trackedViews = new Map<
    string,
    { readonly instrumentId: string; readonly timeframe: Timeframe; readonly cutoffTs: number }
  >();
  private readonly activeStreams = new Set<{ abort: () => void; done: Promise<void> }>();
  private readonly streamRetryTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly managedBarStreams = new Map<string, () => void>();
  private readonly managedDerivStreams = new Map<string, AbortController>();
  private readonly managedLiqStreams = new Map<string, AbortController>();
  private readonly managedOrderBookStreams = new Map<string, AbortController>();
  private focusedStreamTargets: readonly {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
  }[] = [];
  private readonly foundationUnsubscribers: Array<() => void> = [];

  constructor(options: DeterministicCoreOptions) {
    this.dataFoundation = options.dataFoundation;
    this.registry =
      options.registry ??
      new PluginRegistry({
        pluginsDir: options.pluginsDir,
        userPluginsDir: options.userPluginsDir,
      });
    this.store = new CoreStateStore({ dbPath: options.dbPath });
    this.eventStreamImpl = new CoreEventStreamImpl();
    this.eventStream = this.eventStreamImpl;
    this.now = options.now ?? (() => Date.now());
    this.streamRetryBaseMs = options.streamRetryBaseMs ?? 100;
    this.maxStreamRetries = options.maxStreamRetries ?? 5;
    this.healthReporter = options.healthReporter ?? options.health ?? NOOP_HEALTH_REPORTER;
    this.healthReader = resolveHealthReader(options.healthReader, options.health);
    this.executionSeam = new DisabledExecutionSeam({
      eventStream: this.eventStreamImpl,
      initialMode: this.store.getSystemTradingMode(),
      now: this.now,
      onModeChange: (mode, tsUtc) => {
        this.store.setSystemTradingMode(mode, tsUtc);
      },
    });
    this.defaultLimitBars = options.defaultLimitBars ?? 500;
    this.defaultPluginEnabled = options.defaultPluginEnabled ?? true;
    this.lastTriggerTsByAlert = this.store.getLatestTriggerTsByAlert();

    if (this.dataFoundation.onDerivativeTick) {
      this.foundationUnsubscribers.push(
        this.dataFoundation.onDerivativeTick((record) => {
          this.eventStreamImpl.emit({
            type: "market.derivative",
            tsUtc: this.now(),
            record,
          });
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
    if (this.dataFoundation.onLiquidationTick) {
      this.foundationUnsubscribers.push(
        this.dataFoundation.onLiquidationTick((record) => {
          this.eventStreamImpl.emit({
            type: "market.liquidation",
            tsUtc: this.now(),
            record,
          });
        }),
      );
    }
    if (this.dataFoundation.onOrderBookSummaryTick) {
      this.foundationUnsubscribers.push(
        this.dataFoundation.onOrderBookSummaryTick((record) => {
          this.eventStreamImpl.emit({
            type: "market.orderbook_summary",
            tsUtc: this.now(),
            record,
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
            void this.executionSeam.onCriticalHealthAnomaly(event.anomaly).catch(() => {});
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
    this.stop();
    for (const timer of this.streamRetryTimers) {
      clearTimeout(timer);
    }
    this.streamRetryTimers.clear();
    for (const unsub of this.foundationUnsubscribers) {
      unsub();
    }
    this.foundationUnsubscribers.length = 0;
    for (const stop of this.managedBarStreams.values()) {
      stop();
    }
    this.managedBarStreams.clear();
    for (const ac of this.managedDerivStreams.values()) {
      ac.abort();
    }
    this.managedDerivStreams.clear();
    for (const ac of this.managedLiqStreams.values()) {
      ac.abort();
    }
    this.managedLiqStreams.clear();
    for (const ac of this.managedOrderBookStreams.values()) {
      ac.abort();
    }
    this.managedOrderBookStreams.clear();
    for (const stream of this.activeStreams) {
      stream.abort();
    }
    this.activeStreams.clear();
    this.store.close();
  }

  async initialize(): Promise<void> {
    this.start();
    if (this.registry.getPluginsDir() || this.registry.getUserPluginsDir()) {
      await this.registry.reload();
    }
    const pinned = this.store.listPinnedCollectors();
    for (const instrumentId of pinned) {
      if (this.dataFoundation.instruments.get(instrumentId)) {
        await this.dataFoundation.promoteToArchivedDataset?.(instrumentId, "pinned_collector");
      }
    }
    for (const rule of this.store.listAlertRules()) {
      if (
        resolveAlertStatus(rule) === "active" &&
        rule.enabled &&
        this.dataFoundation.instruments.get(rule.instrumentId)
      ) {
        await this.dataFoundation.promoteToArchivedDataset?.(rule.instrumentId, "alert_rule");
      }
    }
    if (pinned.length > 0) {
      await this.refreshManagedStreams();
    }
  }

  async listPluginConfigs(): Promise<readonly PluginConfig[]> {
    return this.store.listPluginConfigs();
  }

  collectPluginContext(): readonly SnapshotPluginContextEntry[] {
    const entries: SnapshotPluginContextEntry[] = [];
    for (const plugin of this.registry.list()) {
      const config = this.store.getPluginConfig(plugin.manifest.id);
      const enabled = config ? config.enabled : this.defaultPluginEnabled;
      let params: Record<string, unknown>;
      try {
        params = this.registry.validateParams(plugin.manifest.id, config?.params ?? {});
      } catch {
        params = { ...(config?.params ?? {}) };
      }
      entries.push({
        pluginId: plugin.manifest.id,
        version: plugin.manifest.version,
        enabled,
        params,
      });
    }
    entries.sort((a, b) => (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0));
    return entries;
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

  async reloadPlugins(): Promise<PluginReloadSummary> {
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
      });
      return summary;
    });
  }

  getOverlay(overlayId: string): ChartOverlay | null {
    return this.store.getOverlay(overlayId);
  }

  async listOverlays(
    instrumentId: string,
    timeframe?: Timeframe,
    filter?: OverlayListFilter,
  ): Promise<readonly ChartOverlay[]> {
    return this.store.listOverlays(instrumentId, timeframe, filter);
  }

  async upsertOverlay(overlay: ChartOverlay, editedBy = "human"): Promise<ChartOverlay> {
    const saved = this.store.upsertOverlay(overlay, editedBy);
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
    const saved = this.store.editOverlayAsHuman(targetOverlayId, patch);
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
  ): Promise<ChartOverlay> {
    const deactivated = this.store.deactivateOverlay(overlayId, this.now(), allowedSources);
    this.eventStreamImpl.emit({
      type: "overlay.updated",
      tsUtc: this.now(),
      overlay: deactivated,
    });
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
    return this.store.listBriefings({
      ...(instrumentId !== undefined ? { instrumentId } : {}),
      ...(timeframe !== undefined ? { timeframe } : {}),
      ...filter,
    });
  }

  async upsertBriefing(briefing: MarketBriefing): Promise<MarketBriefing> {
    const saved = this.store.upsertBriefing(briefing);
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
    return deactivated;
  }

  async deactivateAiOutputs(instrumentId?: string): Promise<{
    readonly overlays: readonly ChartOverlay[];
    readonly briefings: readonly MarketBriefing[];
  }> {
    const nowTs = this.now();
    const res = this.store.deactivateAiOutputs(nowTs, instrumentId);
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

  async upsertAlertRule(rule: AlertRule): Promise<AlertRule> {
    const saved = this.store.upsertAlertRule(rule);
    if (
      resolveAlertStatus(saved) === "active" &&
      saved.enabled &&
      this.dataFoundation.instruments.get(saved.instrumentId)
    ) {
      await this.dataFoundation.promoteToArchivedDataset?.(saved.instrumentId, "alert_rule");
    }
    this.eventStreamImpl.emit({
      type: "alert.updated",
      tsUtc: this.now(),
      alert: saved,
    });
    await this.refreshManagedStreams();
    return saved;
  }

  async setAlertRuleStatus(
    alertId: string,
    status: AlertRuleStatus,
    allowedSources?: readonly OutputSource[],
  ): Promise<AlertRule> {
    const updated = this.store.setAlertRuleStatus(alertId, status, this.now(), allowedSources);
    if (
      resolveAlertStatus(updated) === "active" &&
      updated.enabled &&
      this.dataFoundation.instruments.get(updated.instrumentId)
    ) {
      await this.dataFoundation.promoteToArchivedDataset?.(updated.instrumentId, "alert_rule");
    }
    this.eventStreamImpl.emit({
      type: "alert.updated",
      tsUtc: this.now(),
      alert: updated,
    });
    await this.refreshManagedStreams();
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
    return deactivated;
  }

  getManagedStreamKeys(): readonly string[] {
    return Array.from(this.managedBarStreams.keys()).sort();
  }

  async setFocusedStreams(
    targets: readonly { readonly instrumentId: string; readonly timeframe: Timeframe }[],
  ): Promise<void> {
    this.focusedStreamTargets = [...targets];
    await this.refreshManagedStreams();
  }

  async listPinnedCollectors(): Promise<readonly string[]> {
    return this.store.listPinnedCollectors();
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
        desiredBars.set(`${instrumentId}:1m`, {
          instrumentId,
          timeframe: "1m",
        });
      }
    }
    return desiredBars;
  }

  async refreshManagedStreams(): Promise<void> {
    const desiredBars = this.computeDesiredBarTargets();

    for (const [key, stop] of this.managedBarStreams.entries()) {
      if (!desiredBars.has(key)) {
        stop();
        this.managedBarStreams.delete(key);
      }
    }

    for (const [key, target] of desiredBars.entries()) {
      if (!this.managedBarStreams.has(key)) {
        this.managedBarStreams.set(
          key,
          this.startRealtimeStream(target.instrumentId, target.timeframe),
        );
      }
    }

    const desiredPerpInstruments = new Set<string>();
    const desiredOrderBookInstruments = new Set<string>();
    for (const target of desiredBars.values()) {
      const inst = this.dataFoundation.instruments.get(target.instrumentId);
      if (!inst) continue;
      if (inst.contractType === "perpetual") {
        desiredPerpInstruments.add(inst.instrumentId);
      }
      if (inst.contractType === "perpetual" || inst.contractType === "spot") {
        desiredOrderBookInstruments.add(inst.instrumentId);
      }
    }

    this.reconcileInstrumentSubscriptionMap(
      this.managedDerivStreams,
      desiredPerpInstruments,
      this.dataFoundation.subscribeDerivatives
        ? (instId, signal) => this.dataFoundation.subscribeDerivatives!(instId, undefined, signal)
        : undefined,
    );
    this.reconcileInstrumentSubscriptionMap(
      this.managedLiqStreams,
      desiredPerpInstruments,
      this.dataFoundation.subscribeLiquidations
        ? (instId, signal) => this.dataFoundation.subscribeLiquidations!(instId, signal)
        : undefined,
    );
    this.reconcileInstrumentSubscriptionMap(
      this.managedOrderBookStreams,
      desiredOrderBookInstruments,
      this.dataFoundation.subscribeOrderBookSummaries
        ? (instId, signal) => this.dataFoundation.subscribeOrderBookSummaries!(instId, signal)
        : undefined,
    );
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
        readonly params: Record<string, unknown>;
      }> = [];
      const pluginWarnings: string[] = [];
      const parameterSource: SnapshotReplayParameterSource =
        snapshot.pluginContext !== undefined ? "SNAPSHOT_CONTEXT" : "CURRENT_CONFIG_FALLBACK";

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
          enabledPlugins.push({ plugin, params });
        }
      } else {
        for (const plugin of this.registry.list()) {
          const config = this.store.getPluginConfig(plugin.manifest.id);
          const enabled = config ? config.enabled : this.defaultPluginEnabled;
          if (!enabled) {
            continue;
          }
          let params: Record<string, unknown>;
          try {
            params = this.registry.validateParams(plugin.manifest.id, config?.params ?? {});
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            pluginWarnings.push(
              `Plugin '${plugin.manifest.id}' current params failed validation (${msg}); falling back to defaults.`,
            );
            params = this.registry.validateParams(plugin.manifest.id, {});
          }
          enabledPlugins.push({ plugin, params });
        }
      }

      const extraTimeframesSet = new Set<Timeframe>();
      const validReplayPlugins: Array<{
        readonly plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>;
        readonly params: Record<string, unknown>;
      }> = [];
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

      const limitBars = Math.max(baseView.bars.length, this.defaultLimitBars);
      const view = await this.attachExtraTimeframeBars(
        baseView,
        instrumentId,
        cutoffTs,
        limitBars,
        extraTimeframesSet,
      );
      const ctx = createPluginReadonlyContext(view);

      const seriesByPlugin: Record<string, readonly CoreIndicatorPoint[]> = {};
      const seriesMetaByPlugin: Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>> =
        {};
      const overlays: ChartOverlay[] = [];
      const signals: SnapshotReplaySignal[] = [];

      for (const { plugin, params } of validReplayPlugins) {
        try {
          const result = plugin.compute(ctx, params);
          const series = buildCoreSeriesPoints(result);
          const candidateOverlays = this.buildPluginCandidateOverlays(
            plugin,
            result,
            instrumentId,
            timeframe,
            cutoffTs,
          );
          seriesByPlugin[plugin.manifest.id] = series;
          if (plugin.manifest.seriesSchema) {
            seriesMetaByPlugin[plugin.manifest.id] = plugin.manifest.seriesSchema;
          }
          overlays.push(...candidateOverlays);
          for (const signal of result.signals ?? []) {
            signals.push({ pluginId: plugin.manifest.id, signal });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          pluginWarnings.push(
            `Plugin '${plugin.manifest.id}' failed during snapshot replay: ${msg}`,
          );
        }
      }

      return {
        snapshot,
        parameterSource,
        bars: baseView.bars,
        derivatives: baseView.derivatives,
        liquidations: baseView.liquidations ?? [],
        orderBookSummaries: baseView.orderBookSummaries ?? [],
        seriesByPlugin,
        seriesMetaByPlugin,
        overlays,
        signals,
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

  private async attachExtraTimeframeBars(
    baseView: PointInTimeView,
    instrumentId: string,
    cutoffTs: number,
    limitBars: number,
    extraTimeframesSet: ReadonlySet<Timeframe>,
    strictCutoff?: boolean,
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
      const extraView = await this.dataFoundation.queryPit({
        instrumentId,
        timeframe: extraTf,
        cutoffTs,
        limitBars,
        includeDerivatives: false,
        includeLiquidations: false,
        includeOrderBookSummaries: false,
        ...(strictCutoff ? { strictCutoff: true } : {}),
      });
      extraTimeframeBars[extraTf] = extraView.bars;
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
  ): ChartOverlay[] {
    const primitives = plugin.describeChartOverlays
      ? plugin.describeChartOverlays(result)
      : (result.overlays ?? []);

    return primitives.map((primitive) => ({
      overlayId: `${plugin.manifest.id}:${instrumentId}:${timeframe}:${primitive.key}`,
      instrumentId,
      timeframe: primitive.timeframe ?? timeframe,
      kind: primitive.kind,
      source: "SCRIPT",
      title: primitive.title,
      geometry: primitive.geometry,
      lineage: [],
      pluginId: plugin.manifest.id,
      createdTs: cutoffTs,
      updatedTs: cutoffTs,
      active: true,
    }));
  }

  private async computeChartStateInternal(
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs: number,
    options: ChartStateOptions = {},
  ): Promise<ChartStateProjection> {
    if (!this.dataFoundation.instruments.get(instrumentId)) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }

    const isLivePersist = options.persistOverlays === true;
    const pluginIdFilter =
      options.pluginIds !== undefined ? new Set(options.pluginIds) : null;
    if (isLivePersist && pluginIdFilter !== null) {
      throw new Error("pluginIds filter cannot be combined with persistOverlays=true");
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
      readonly params: Record<string, unknown>;
    }> = [];

    for (const plugin of this.registry.list()) {
      const config = this.store.getPluginConfig(plugin.manifest.id);
      if (pluginIdFilter !== null) {
        if (!pluginIdFilter.has(plugin.manifest.id)) {
          continue;
        }
      } else {
        const enabled = config ? config.enabled : this.defaultPluginEnabled;
        if (!enabled) {
          if (options.persistOverlays) {
            this.store.deactivatePluginOverlays(
              instrumentId,
              timeframe,
              plugin.manifest.id,
              cutoffTs,
            );
          }
          this.resolvePluginComputeErrorIfNeeded(
            plugin.manifest.id,
            instrumentId,
            "plugin_disabled",
          );
          continue;
        }
      }

      try {
        const params = this.registry.validateParams(plugin.manifest.id, config?.params ?? {});
        enabledPlugins.push({ plugin, params });
      } catch (error) {
        this.reportPluginComputeError(
          plugin.manifest.id,
          instrumentId,
          error,
          `chart parameter validation (${timeframe})`,
        );
      }
    }

    if (enabledPlugins.length === 0) {
      return {
        instrumentId,
        timeframe,
        cutoffTs,
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [],
        signals: [],
      };
    }

    const extraTimeframesSet = new Set<Timeframe>();
    const computablePlugins: Array<{
      readonly plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>;
      readonly params: Record<string, unknown>;
    }> = [];
    const allowAux = options.includeDerivatives ?? true;
    let needDerivatives = false;
    let needLiquidations = false;
    let needOrderBook = false;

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
            needLiquidations = true;
            needOrderBook = true;
          } else {
            if ((reqs.derivativeKinds?.length ?? 0) > 0) {
              needDerivatives = true;
            }
            if (reqs.microstructureKinds?.includes("liquidations")) {
              needLiquidations = true;
            }
            if (reqs.microstructureKinds?.includes("orderbook_summary")) {
              needOrderBook = true;
            }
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
      return {
        instrumentId,
        timeframe,
        cutoffTs,
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [],
        signals: [],
      };
    }

    const limitBars = options.limitBars ?? this.defaultLimitBars;
    const baseView = await this.dataFoundation.queryPit({
      instrumentId,
      timeframe,
      cutoffTs,
      limitBars,
      includeDerivatives: needDerivatives,
      includeLiquidations: needLiquidations,
      includeOrderBookSummaries: needOrderBook,
      ...(options.strictCutoff ? { strictCutoff: true } : {}),
    });
    const view = await this.attachExtraTimeframeBars(
      baseView,
      instrumentId,
      cutoffTs,
      limitBars,
      extraTimeframesSet,
      options.strictCutoff,
    );
    const ctx = createPluginReadonlyContext(view);

    const seriesByPlugin: Record<string, readonly CoreIndicatorPoint[]> = {};
    const seriesMetaByPlugin: Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>> = {};
    const allOverlays: ChartOverlay[] = [];
    const allSignals: EmittedPluginSignal[] = [];

    for (const { plugin, params } of computablePlugins) {
      try {
        const result = plugin.compute(ctx, params);
        const series = buildCoreSeriesPoints(result);
        const candidateOverlays = this.buildPluginCandidateOverlays(
          plugin,
          result,
          instrumentId,
          timeframe,
          cutoffTs,
        );
        const activeProjected = this.store.syncScriptOverlays(
          instrumentId,
          timeframe,
          plugin.manifest.id,
          candidateOverlays,
          cutoffTs,
          options.persistOverlays ?? false,
        );

        seriesByPlugin[plugin.manifest.id] = series;
        if (plugin.manifest.seriesSchema) {
          seriesMetaByPlugin[plugin.manifest.id] = plugin.manifest.seriesSchema;
        }
        allOverlays.push(...activeProjected);

        for (const signal of result.signals ?? []) {
          allSignals.push({ pluginId: plugin.manifest.id, signal });
        }

        if (isLivePersist) {
          this.eventStreamImpl.emit({
            type: "plugin.evaluated",
            tsUtc: this.now(),
            instrumentId,
            timeframe,
            pluginId: plugin.manifest.id,
            cutoffTs,
            overlays: activeProjected,
            series,
            ...(plugin.manifest.seriesSchema ? { seriesMeta: plugin.manifest.seriesSchema } : {}),
          });
        }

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

    return {
      instrumentId,
      timeframe,
      cutoffTs,
      seriesByPlugin,
      seriesMetaByPlugin,
      overlays: allOverlays,
      signals: allSignals,
    };
  }

  async processMarketTick(tick: MarketTickEvent): Promise<readonly AlertTriggerEvent[]> {
    return this.enqueue(async () => {
      this.eventStreamImpl.emit({
        type: "market.tick",
        tsUtc: this.now(),
        tick,
      });

      let projection: ChartStateProjection | null = null;
      if (tick.isBarClosed) {
        projection = await this.computeChartStateInternal(
          tick.instrumentId,
          tick.timeframe,
          tick.tsAvailable,
          { persistOverlays: true, strictCutoff: true },
        );
      }

      const triggered = await this.evaluateAlertsForTick(tick, projection);
      const streamKey = `${tick.instrumentId}:${tick.timeframe}`;
      const barClose = assertDecimalStr(tick.bar.close);
      const barHigh = assertDecimalStr(tick.bar.high);
      const barLow = assertDecimalStr(tick.bar.low);
      this.lastCloseByStream.set(streamKey, barClose);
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
      return triggered;
    });
  }

  private async evaluateAlertsForTick(
    tick: MarketTickEvent,
    projection: ChartStateProjection | null,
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

    const triggered: AlertTriggerEvent[] = [];

    for (const rule of rules) {
      const lastTriggered = this.lastTriggerTsByAlert.get(rule.alertId);
      if (lastTriggered !== undefined && tick.tsAvailable - lastTriggered < rule.cooldownMs) {
        continue;
      }

      const match = this.matchAlertCondition(
        rule.condition,
        tick,
        prevClose,
        sameBarExtreme,
        overlayById,
        priceTick,
        projection?.signals ?? [],
      );
      if (!match.matched) {
        continue;
      }

      const pluginContext = this.collectPluginContext();
      const snapshot = await this.dataFoundation.freezeEvidenceSnapshot(
        {
          instrumentId: tick.instrumentId,
          timeframe: tick.timeframe,
          cutoffTs: tick.tsAvailable,
          limitBars: this.defaultLimitBars,
          includeDerivatives: true,
          includeLiquidations: true,
          includeOrderBookSummaries: true,
        },
        "ALERT_TRIGGER",
        { pluginContext },
      );

      const triggerEvent = this.store.recordAlertTrigger({
        triggerId: `trig-${randomUUID()}`,
        alertId: rule.alertId,
        instrumentId: tick.instrumentId,
        timeframe: tick.timeframe,
        snapshotId: snapshot.snapshotId,
        triggerPrice: assertDecimalStr(tick.bar.close),
        tsTriggered: tick.tsAvailable,
        message: match.message,
        triggerBar: tick.bar,
        ...(prevClose !== undefined ? { prevClose } : {}),
        ...(match.overlayId ? { overlayId: match.overlayId } : {}),
        ...(match.pluginId ? { pluginId: match.pluginId } : {}),
      });

      this.lastTriggerTsByAlert.set(rule.alertId, tick.tsAvailable);
      triggered.push(triggerEvent);

      this.eventStreamImpl.emit({
        type: "alert.triggered",
        tsUtc: this.now(),
        trigger: triggerEvent,
      });
    }

    return triggered;
  }

  private matchAlertCondition(
    condition: AlertCondition,
    tick: MarketTickEvent,
    prevClose: DecimalStr | undefined,
    sameBarExtreme: { readonly high: DecimalStr; readonly low: DecimalStr } | undefined,
    overlayById: ReadonlyMap<string, ChartOverlay>,
    priceTick: DecimalStr,
    signals: readonly EmittedPluginSignal[],
  ): { matched: boolean; message: string; overlayId?: string; pluginId?: string } {
    const barOpen = assertDecimalStr(tick.bar.open);
    const barHigh = assertDecimalStr(tick.bar.high);
    const barLow = assertDecimalStr(tick.bar.low);
    const barClose = assertDecimalStr(tick.bar.close);
    const refPrice = prevClose ?? barOpen;

    switch (condition.kind) {
      case "price_cross_above": {
        const crossedByClose =
          cmpDec(refPrice, condition.threshold) < 0 &&
          cmpDec(barClose, condition.threshold) >= 0;
        const newlyCrossedHigh =
          cmpDec(refPrice, condition.threshold) < 0 &&
          cmpDec(barHigh, condition.threshold) >= 0 &&
          (sameBarExtreme === undefined || cmpDec(sameBarExtreme.high, condition.threshold) < 0);
        const crossed = crossedByClose || newlyCrossedHigh;
        return {
          matched: crossed,
          message: `Price crossed above ${condition.threshold} (close=${barClose})`,
        };
      }
      case "price_cross_below": {
        const crossedByClose =
          cmpDec(refPrice, condition.threshold) > 0 &&
          cmpDec(barClose, condition.threshold) <= 0;
        const newlyCrossedLow =
          cmpDec(refPrice, condition.threshold) > 0 &&
          cmpDec(barLow, condition.threshold) <= 0 &&
          (sameBarExtreme === undefined || cmpDec(sameBarExtreme.low, condition.threshold) > 0);
        const crossed = crossedByClose || newlyCrossedLow;
        return {
          matched: crossed,
          message: `Price crossed below ${condition.threshold} (close=${barClose})`,
        };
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
        const touched = doesBarTouchOverlay(tick, overlay.geometry, tolerance);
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
    }
  }

  async consumeRealtimeOnce(instrumentId: string, timeframe: Timeframe): Promise<void> {
    for await (const tick of this.dataFoundation.subscribeRealtime(instrumentId, timeframe)) {
      await this.processMarketTick(tick);
    }
  }

  startRealtimeStream(instrumentId: string, timeframe: Timeframe): () => void {
    const streamKey = `${instrumentId}:${timeframe}`;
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
      if (this.managedBarStreams.get(streamKey) === stopFn) {
        this.managedBarStreams.delete(streamKey);
      }
    };

    const runAttempt = (attempt: number) => {
      if (aborted || this.isClosed) {
        return;
      }
      let consecutiveAttempt = attempt;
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
          void iterator?.return?.().catch(() => {});
        },
        done: Promise.resolve(),
      };
      activeHandle = handle;
      this.activeStreams.add(handle);

      handle.done = (async () => {
        let wasManaged = false;
        try {
          const iterable = this.dataFoundation.subscribeRealtime(instrumentId, timeframe);
          iterator = iterable[Symbol.asyncIterator]();
          while (!aborted && !this.isClosed) {
            const step = await iterator.next();
            if (aborted || this.isClosed || step.done) break;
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
          if (this.managedBarStreams.get(streamKey) === stopFn) {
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
                  this.managedBarStreams.set(streamKey, stopFn);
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
