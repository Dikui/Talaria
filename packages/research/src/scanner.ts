import { existsSync } from "node:fs";
import path from "node:path";
import {
  assertDecimalStr,
  type BarRecord,
  type DataFoundationPort,
  type DecimalStr,
  type DerivativeRecord,
  type Instrument,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
  type PointInTimeView,
  type Timeframe,
} from "@talaria/types";
import { PluginRegistry } from "@talaria/core";
import {
  TalariaDataFoundation,
  getVenueCapability,
  type HistoricalQueryOptions,
  type MarketFeed,
} from "@talaria/data-foundation";
import {
  createPluginReadonlyContext,
} from "@talaria/plugin-sdk";
import {
  executeFutureAppendInvariance,
  executeLookAheadAudit,
  findPitViolations,
  resolveSelectedPlugins,
} from "./audit.js";
import { evaluateScanCoverage, resolvePluginDataRequirements } from "./coverage-guard.js";
import { toFinDecimal } from "./decimal-stats.js";
import {
  evaluateSignalEmissionReaction,
  evaluateStructureOverlayReaction,
  isEvaluableStructureKind,
  summarizeHits,
} from "./evaluator.js";
import type {
  FutureAppendInvarianceRequest,
  HistoricalScanReport,
  HistoricalScanRequest,
  LookAheadAuditReport,
  LookAheadAuditRequest,
  PluginScanBreakdown,
  ResearchScannerOptions,
  ScanHitRecord,
} from "./types.js";

const DEFAULT_HORIZON_BARS = 10;
const DEFAULT_WARMUP_BARS = 100;
const DEFAULT_TOUCH_TOLERANCE_PCT = assertDecimalStr("0.001");
const DISCOVERY_LIMIT_BARS = 1_000_000;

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
  private readonly now: () => number;
  readonly registry: PluginRegistry;
  private initialized = false;

  constructor(options: ResearchScannerOptions) {
    this.now = options.now ?? (() => Date.now());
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
        now: options.now,
      });
      this.ownsDataFoundation = true;
    } else {
      throw new TypeError("ResearchScanner requires either dataDir or dataFoundation");
    }

    this.registry =
      options.registry ??
      new PluginRegistry({
        ...(options.pluginsDir ? { pluginsDir: options.pluginsDir } : {}),
      });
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

  async close(): Promise<void> {
    if (this.ownsDataFoundation) {
      const candidate = this.dataFoundation as { close?: () => Promise<void> };
      if (typeof candidate.close === "function") {
        await candidate.close();
      }
    }
  }

  private async loadDiscoveryData(
    instrumentId: string,
    timeframe: Timeframe,
    includeDerivatives: boolean,
    includeLiquidations: boolean,
    includeOrderBookSummaries: boolean,
  ): Promise<{
    readonly instrument: Instrument;
    readonly bars: readonly BarRecord[];
    readonly derivatives: readonly DerivativeRecord[];
    readonly liquidations: readonly LiquidationRecord[];
    readonly orderBookSummaries: readonly OrderBookSummaryRecord[];
  }> {
    const instrument = this.dataFoundation.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }
    const discoveryView = await this.dataFoundation.queryPit({
      instrumentId,
      timeframe,
      cutoffTs: Number.MAX_SAFE_INTEGER,
      limitBars: DISCOVERY_LIMIT_BARS,
      includeDerivatives,
      includeLiquidations,
      includeOrderBookSummaries,
    });
    return {
      instrument,
      bars: discoveryView.bars
        .filter((bar) => bar.isClosed)
        .slice()
        .sort((a, b) => a.tsEvent - b.tsEvent),
      derivatives: discoveryView.derivatives,
      liquidations: discoveryView.liquidations ?? [],
      orderBookSummaries: discoveryView.orderBookSummaries ?? [],
    };
  }

  async scan(request: HistoricalScanRequest): Promise<HistoricalScanReport> {
    await this.initialize();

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

    const selectedPlugins = resolveSelectedPlugins(
      this.registry,
      request.pluginIds,
      request.pluginParams,
    );
    const requirements = resolvePluginDataRequirements(selectedPlugins);

    const discovery = await this.loadDiscoveryData(
      request.instrumentId,
      request.timeframe,
      requirements.needsDerivatives,
      requirements.needsLiquidations,
      requirements.needsOrderBookSummaries,
    );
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

    const seenOverlayKeysByPlugin = new Map<string, Set<string>>();
    const seenSignalKeysByPlugin = new Map<string, Set<string>>();
    const hitsByPlugin = new Map<string, ScanHitRecord[]>();
    const barsEvaluatedByPlugin = new Map<string, number>();

    for (const { plugin } of selectedPlugins) {
      seenOverlayKeysByPlugin.set(plugin.manifest.id, new Set());
      seenSignalKeysByPlugin.set(plugin.manifest.id, new Set());
      hitsByPlugin.set(plugin.manifest.id, []);
      barsEvaluatedByPlugin.set(plugin.manifest.id, 0);
    }

    // Prime seen overlay/signal keys from the bar immediately preceding [startTs, endTs]
    // so pre-window warmup structures are not attributed to the first scanned bar.
    if (scanIndices.length > 0 && scanIndices[0]! > 0) {
      const preBar = allBars[scanIndices[0]! - 1]!;
      const preView = await this.dataFoundation.queryPit({
        instrumentId: request.instrumentId,
        timeframe: request.timeframe,
        cutoffTs: preBar.tsAvailable,
        limitBars: Math.max(1, warmupBars),
        includeDerivatives: true,
        includeLiquidations: true,
        includeOrderBookSummaries: true,
      });
      assertPitViewIntegrity(preView, preBar.tsAvailable);
      const preCtx = createPluginReadonlyContext(preView);

      for (const { plugin, params } of selectedPlugins) {
        const result = plugin.compute(preCtx, params);
        const overlays = plugin.describeChartOverlays
          ? plugin.describeChartOverlays(result)
          : (result.overlays ?? []);
        const seenOverlays = seenOverlayKeysByPlugin.get(plugin.manifest.id)!;
        for (const ov of overlays) {
          seenOverlays.add(ov.key);
        }
        const seenSignals = seenSignalKeysByPlugin.get(plugin.manifest.id)!;
        for (const sig of result.signals ?? []) {
          const structKey =
            typeof sig.metadata?.structureKey === "string" ? sig.metadata.structureKey : "";
          seenSignals.add(`${sig.signalName}:${sig.tsEvent}:${sig.direction}:${structKey}`);
        }
      }
    }

    const allHits: ScanHitRecord[] = [];

    for (let stepIdx = 0; stepIdx < scanIndices.length; stepIdx += 1) {
      const pos = scanIndices[stepIdx]!;
      const bar = allBars[pos]!;
      const pitView = await this.dataFoundation.queryPit({
        instrumentId: request.instrumentId,
        timeframe: request.timeframe,
        cutoffTs: bar.tsAvailable,
        limitBars: warmupBars + stepIdx + 1,
        includeDerivatives: true,
        includeLiquidations: true,
        includeOrderBookSummaries: true,
      });
      assertPitViewIntegrity(pitView, bar.tsAvailable);

      const ctx = createPluginReadonlyContext(pitView);
      const forwardBars = allBars.slice(pos + 1, pos + 1 + horizonBars);

      for (const { plugin, params } of selectedPlugins) {
        const pluginId = plugin.manifest.id;
        barsEvaluatedByPlugin.set(pluginId, (barsEvaluatedByPlugin.get(pluginId) ?? 0) + 1);

        const result = plugin.compute(ctx, params);
        const overlays = plugin.describeChartOverlays
          ? plugin.describeChartOverlays(result)
          : (result.overlays ?? []);

        const seenOverlays = seenOverlayKeysByPlugin.get(pluginId)!;
        const pluginHits = hitsByPlugin.get(pluginId)!;

        for (const overlay of overlays) {
          if (seenOverlays.has(overlay.key)) {
            continue;
          }
          seenOverlays.add(overlay.key);
          if (!isEvaluableStructureKind(overlay.kind)) {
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
    }

    const byPlugin: Record<string, PluginScanBreakdown> = {};
    for (const { plugin } of selectedPlugins) {
      const pluginId = plugin.manifest.id;
      byPlugin[pluginId] = {
        pluginId,
        pluginKind: plugin.manifest.kind,
        barsEvaluated: barsEvaluatedByPlugin.get(pluginId) ?? 0,
        summary: summarizeHits(hitsByPlugin.get(pluginId) ?? []),
      };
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
