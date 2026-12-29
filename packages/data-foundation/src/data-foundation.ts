import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import {
  BarRecordSchema,
  CreateDownloadJobInputSchema,
  DERIVATIVE_KINDS,
  DerivativeRecordSchema,
  NOOP_HEALTH_REPORTER,
  PitQueryOptionsSchema,
  SnapshotReasonSchema,
  SyncLocalDatasetsInputSchema,
  TIMEFRAMES,
  TimeframeSchema,
  normalizeDecimalStr,
  type AbortSignalLike,
  type ArchivePromotionReason,
  type BarGapWindow,
  type BarRecord,
  type ClearViewingCacheResult,
  type ComponentCheckStatus,
  type ContractType,
  type CreateDownloadJobInput,
  type DataFoundation,
  type DeleteArchivedDatasetResult,
  type DerivativeCoverageSummary,
  type DerivativeKind,
  type DerivativeRecord,
  type DerivativeSubscriptionOptions,
  type DownloadJob,
  type EvidenceSnapshot,
  type FeedConnectionMode,
  type FeedStreamStatus,
  type FreezeEvidenceSnapshotOptions,
  type HealthReporter,
  HistoricalRangeQueryOptionsSchema,
  type HistoricalRangeDataset,
  type HistoricalRangeQueryOptions,
  type IncrementalSyncResult,
  type Instrument,
  type ListEvidenceSnapshotsFilter,
  type LocalDatasetSummary,
  type LocalTimeframeCoverage,
  type MarketDataRefreshResult,
  type MarketTickEvent,
  type MarketTickerSnapshot,
  MarketTickerSnapshotSchema,
  type PitQueryOptions,
  type PointInTimeView,
  type RealtimeSubscriptionOptions,
  type SnapshotReason,
  type SyncLocalDatasetsInput,
  type Timeframe,
  type TimeframeCoverageSummary,
  type VenueDataCapability,
  type VenueDescriptor,
  type ViewingCacheStats,
} from "@talaria/types";
import {
  BINANCE_EXCHANGE_MARKETS,
  BINANCE_VENUE,
  DEFAULT_VENUES,
  FileInstrumentCatalog,
  OKX_EXCHANGE_MARKETS,
  OKX_VENUE,
  resolvePathInsideRoot,
  type InstrumentInput,
} from "./catalog.js";
import { ColdStore, type ColdDerivativeSubKeyStatEntry } from "./cold-store.js";
import {
  alignBarOpenFloor,
  computeEligibleClosedEndTs,
  deriveCoverageFromBars,
  estimateBarsInInterval,
  findBarGaps,
  latestClosedBarEndTs,
  mergeCoverageIntervals,
  stepBarWindowStart,
  subtractCoverageIntervals,
  subtractVerifiedGapWindows,
  type BarCoverageInterval,
} from "./coverage-intervals.js";
import {
  DataIntegrityGuard,
  type DataIntegrityThresholds,
} from "./data-integrity.js";
import { barCloseTs, timeframeToMs, utcMonthKey } from "./decimal-normalize.js";
import { DOWNLOAD_FLUSH_ROW_THRESHOLD, DownloadManager } from "./download-manager.js";
import { DuckDbSession } from "./duckdb-session.js";
import {
  STALE_STREAM_ABORT_REASON,
  raceWithAbort,
  sleepWithAbort,
} from "./feed-microstructure-helpers.js";
import {
  ExchangeAccessBlockedError,
  UnsupportedDerivativeChannelError,
  extractRetryUntilTsFromError,
  extractVenueFromInstrumentId,
  isExchangeAccessBlockedError,
  parseExchangeAccessBlockedStatus,
  type ExchangeAccessErrorCode,
} from "./health-probes.js";
import { HotStore, type HotBarRow, type HotDerivativeRow, type HotStoreStats } from "./hot-store.js";
import { ManifestStore, type ColdPartitionEntry } from "./manifest-store.js";
import { FixtureMarketFeed, type HistoricalQueryOptions, type MarketFeed } from "./market-feed.js";
import { MultiVenueMarketFeed } from "./multi-venue-feed.js";
import { SnapshotStore } from "./snapshot-store.js";
import {
  getVenueCapability,
  getVenueDownloadableDerivativeWindow,
  getVenueEarliestBarHistoryTs,
  listVenueCapabilities,
} from "./venue-capabilities.js";
import { ViewingCacheStore } from "./viewing-cache-store.js";

export interface TalariaDataFoundationOptions {
  readonly dataDir: string;
  readonly feed?: MarketFeed;
  readonly coldStore?: ColdStore;
  readonly flushThreshold?: number;
  readonly autoBackfillOnEmpty?: boolean;
  readonly readOnly?: boolean;
  readonly feedMode?: "LIVE" | "DEMO";
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxGapBars?: number;
  readonly viewingCacheMaxDays?: number;
  readonly viewingCacheMaxBars?: number;
  readonly warmupConcurrency?: number;
  readonly warmupPaceMs?: number;
  readonly degradedFetchCooldownMs?: number;
  readonly awaitTailCatchupTimeoutMs?: number;
  readonly gapRetryBaseMs?: number;
  readonly gapRetryMaxMs?: number;
  readonly gapRetryMaxAttempts?: number;
  readonly backgroundCatchupMaxRetries?: number;
  readonly autoCompactionDelayMs?: number;
  readonly barStreamWatchdogIntervalMs?: number;
  readonly barStreamInitialTickTimeoutMs?: number;
  readonly barStreamCloseGraceMs?: number;
  readonly barStreamMidBarStaleMs?: number;
  readonly barStreamMaxSilenceMs?: number;
  readonly now?: () => number;
  readonly initialInstruments?: readonly InstrumentInput[];
  readonly health?: HealthReporter;
  readonly hotBacklogThreshold?: number;
  readonly downloadHotBacklogThreshold?: number;
  readonly derivStaleTimeoutMs?: number;
  readonly auxStreamWatchdogIntervalMs?: number;
  readonly integrityThresholds?: DataIntegrityThresholds;
}

export interface FlushResult {
  readonly flushedBars: number;
  readonly flushedDerivatives: number;
  readonly partitions: readonly ColdPartitionEntry[];
}

export interface BackfillOptions extends HistoricalQueryOptions {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly includeDerivatives?: boolean;
  readonly derivativeKinds?: readonly DerivativeKind[];
}

export interface BackfillResult {
  readonly barsIngested: number;
  readonly derivativesIngested: number;
}

const DEFAULT_FLUSH_THRESHOLD = 500;
const DEFAULT_INITIAL_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 15_000;
const DEFAULT_MAX_GAP_BARS = 5_000;
const DAY_MS = 86_400_000;
const SESSION_HISTORY_MAX_BARS = 30_000;
const MAX_LIVE_SESSION_QUERY_BARS = 5_000;
const MAX_SESSION_BACKFILL_CHUNKS = 6;
const SESSION_HISTORY_MAX_DERIVATIVES = 20_000;
const DERIV_WARMUP_MAX_DAYS = 29;
const DEFAULT_DEGRADED_FETCH_COOLDOWN_MS = 15_000;
const DEFAULT_AWAIT_TAIL_CATCHUP_TIMEOUT_MS = 1_500;
const DEFAULT_GAP_RETRY_BASE_MS = 3_000;
const DEFAULT_GAP_RETRY_MAX_MS = 30_000;
const DEFAULT_GAP_RETRY_MAX_ATTEMPTS = 6;
const DEFAULT_BACKGROUND_CATCHUP_MAX_RETRIES = 4;
const DEGRADED_COOLDOWN_MAX_KEYS = 500;
const DEFAULT_AUTO_COMPACTION_MIN_PARTITIONS = 4;
const DEFAULT_AUTO_COMPACTION_MAX_BUCKETS = 10;
const DEFAULT_AUTO_COMPACTION_DELAY_MS = 1_500;
const DERIV_WARMUP_COOLDOWN_MS = 60_000;
const DEFAULT_BAR_STREAM_WATCHDOG_INTERVAL_MS = 5_000;
const DEFAULT_BAR_STREAM_INITIAL_TICK_TIMEOUT_MS = 15_000;
const DEFAULT_BAR_STREAM_CLOSE_GRACE_MS = 10_000;
const MANUAL_RECONNECT_ABORT_REASON = "talaria_manual_reconnect";
const DEFAULT_BAR_STREAM_MID_BAR_STALE_MS = 15_000;
const DEFAULT_BAR_STREAM_MAX_SILENCE_MS = 30_000;
const DEFAULT_DERIV_STALE_TIMEOUT_MS = 30_000;
// An unchanged OKX index can go a minute between updates, including over the Hub.
const DEFAULT_OKX_INDEX_STALE_TIMEOUT_MS = 75_000;
const DEFAULT_AUX_WATCHDOG_INTERVAL_MS = 5_000;
const DEFAULT_HOT_BACKLOG_THRESHOLD = 5_000;
const RECONNECT_STORM_WINDOW_MS = 300_000;
const RECONNECT_STORM_THRESHOLD = 5;
const TRANSIENT_RECONNECT_SUPPRESS_MS = 10_000;

interface BarVersionWatermark {
  readonly tsAvailable: number;
  readonly sourceTsAvailable?: number;
  readonly revision: number;
}

function toBarVersion(bar: BarRecord): BarVersionWatermark {
  return {
    tsAvailable: bar.tsAvailable,
    ...(bar.sourceTsAvailable !== undefined
      ? { sourceTsAvailable: bar.sourceTsAvailable }
      : {}),
    revision: bar.revision ?? 1,
  };
}

function compareBarVersion(a: BarVersionWatermark, b: BarVersionWatermark): number {
  if (a.sourceTsAvailable !== undefined && b.sourceTsAvailable !== undefined) {
    if (a.sourceTsAvailable !== b.sourceTsAvailable) {
      return a.sourceTsAvailable - b.sourceTsAvailable;
    }
    return a.revision - b.revision;
  }
  if (a.tsAvailable !== b.tsAvailable) {
    return a.tsAvailable - b.tsAvailable;
  }
  return a.revision - b.revision;
}

function barPayloadSignature(bar: BarRecord): string {
  return [
    normalizeDecimalStr(bar.open),
    normalizeDecimalStr(bar.high),
    normalizeDecimalStr(bar.low),
    normalizeDecimalStr(bar.close),
    normalizeDecimalStr(bar.volume),
    bar.quoteVolume !== undefined ? normalizeDecimalStr(bar.quoteVolume) : "",
    bar.takerBuyVolume !== undefined ? normalizeDecimalStr(bar.takerBuyVolume) : "",
    bar.takerBuyQuoteVolume !== undefined ? normalizeDecimalStr(bar.takerBuyQuoteVolume) : "",
  ].join("|");
}

export interface BarsBackfilledNotification {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly bars: readonly BarRecord[];
  readonly reason: "gap_heal" | "catchup" | "warmup";
}

export interface DerivativesBackfilledNotification {
  readonly instrumentId: string;
  readonly derivatives: readonly DerivativeRecord[];
  readonly reason: "warmup" | "history";
}

function resolveWarmupDerivativeGranularity(
  timeframe: Timeframe,
  sinceTs: number,
  nowTs: number,
): Timeframe {
  let gran: Timeframe;
  switch (timeframe) {
    case "1m":
    case "3m":
      gran = "5m";
      break;
    case "8h":
      gran = "4h";
      break;
    case "3d":
    case "1w":
    case "1M":
      gran = "1d";
      break;
    default:
      gran = timeframe;
      break;
  }
  // Avoid triggering slow Binance Vision daily ZIP downloads during interactive 5m warmup/scroll.
  if (gran === "5m" && sinceTs < nowTs - 28 * DAY_MS) {
    return "1h";
  }
  return gran;
}

function computeDerivativeWarmupSpanMs(timeframe: Timeframe, limitBars: number): number {
  const tfMs = timeframeToMs(timeframe);
  const barSpanMs = Math.max(limitBars, 200) * tfMs;
  if (timeframe === "1m" || timeframe === "3m" || timeframe === "5m") {
    return Math.min(5 * DAY_MS, barSpanMs);
  }
  return Math.min(DERIV_WARMUP_MAX_DAYS * DAY_MS, barSpanMs);
}

interface InternalBackfillResult extends BackfillResult {
  readonly closedBars: readonly BarRecord[];
  readonly coveredRanges: readonly BarCoverageInterval[];
  readonly degraded: boolean;
  readonly accessBlocked?: boolean;
  readonly maxTsAvailable?: number;
}

type GapCooldownReason = "transient" | "access_blocked" | "empty";

interface GapCooldownEntry {
  readonly until: number;
  readonly reason: GapCooldownReason;
}

interface BackgroundCatchupState {
  timer?: ReturnType<typeof setTimeout>;
  retryTask?: () => Promise<boolean>;
  attempts: number;
  exhaustedUntil?: number;
  pending?: () => Promise<boolean>;
}

interface InFlightBackfillEntry {
  promise: Promise<InternalBackfillResult>;
  readonly target?: "hot" | "viewing";
  readonly sinceTs?: number;
  readonly untilTs?: number;
}

interface ChannelState {
  readonly subscribers: Set<(tick: MarketTickEvent) => void>;
  readonly closeListeners: Set<() => void>;
  readonly abortController: AbortController;
  archivePersistRefCount: number;
  preSubGapHealRefCount: number;
  derivGapHealRefCount: number;
  pumpStarted: boolean;
  pumpEnded?: boolean;
  endedByAccessBlock?: boolean;
  latestTick?: MarketTickEvent;
  wakeBackoff?: () => void;
  abortAttempt?: () => void;
}

interface ThrottleEntry {
  readonly bucket: number;
  readonly value: string;
  readonly nextFundingTs?: number;
}

/**
 * Sole data entry point for Talaria v2 (`@talaria/data-foundation`).
 */
export class TalariaDataFoundation implements DataFoundation {
  readonly dataDir: string;
  readonly instruments: FileInstrumentCatalog;

  private readonly feed: MarketFeed;
  private readonly flushThreshold: number;
  private readonly autoBackfillOnEmpty: boolean;
  private readonly readOnly: boolean;
  private readonly feedMode: "LIVE" | "DEMO";
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxGapBars: number;
  private readonly now: () => number;
  private readonly hotStore: HotStore;
  private readonly viewingCache: ViewingCacheStore;
  private readonly viewingCacheMaxDays: number;
  private readonly viewingCacheMaxBars: number;
  private readonly warmupConcurrency: number;
  private readonly warmupPaceMs: number;
  private readonly warmupInFlight = new Map<string, Promise<number>>();
  private warmupActiveCount = 0;
  private readonly warmupWaiters: Array<() => void> = [];
  private nextWarmupSlotTs = 0;
  private readonly degradedFetchCooldownMs: number;
  private readonly awaitTailCatchupTimeoutMs: number;
  private readonly gapRetryBaseMs: number;
  private readonly gapRetryMaxMs: number;
  private readonly gapRetryMaxAttempts: number;
  private readonly backgroundCatchupMaxRetries: number;
  private readonly autoCompactionDelayMs: number;
  private readonly barStreamWatchdogIntervalMs: number;
  private readonly barStreamInitialTickTimeoutMs: number;
  private readonly barStreamCloseGraceMs: number;
  private readonly barStreamMidBarStaleMs: number;
  private readonly barStreamMaxSilenceMs: number;
  private readonly health: HealthReporter;
  private readonly hotBacklogThreshold: number;
  private readonly downloadHotBacklogThreshold: number;
  private readonly derivStaleTimeoutMs: number;
  private readonly okxIndexStaleTimeoutMs: number;
  private readonly auxStreamWatchdogIntervalMs: number;
  private readonly integrityGuard: DataIntegrityGuard;
  private readonly manifestStore: ManifestStore;
  private readonly duckSession: DuckDbSession;
  private readonly coldStore: ColdStore;
  private readonly snapshotStore: SnapshotStore;
  private readonly downloadManager: DownloadManager;

  private readonly channels = new Map<string, ChannelState>();
  private readonly autoBackfilledKeys = new Set<string>();
  private readonly autoBackfillInFlight = new Map<string, InFlightBackfillEntry>();
  private readonly cancelGuardedBackfillsInFlight = new Set<Promise<unknown>>();
  private readonly sessionHistoryBars = new Map<string, Map<number, BarRecord>>();
  private readonly sessionHistoryDerivatives = new Map<string, Map<string, DerivativeRecord>>();
  private readonly sessionHistoryCoverage = new Map<string, BarCoverageInterval[]>();
  private readonly historyGenesisTs = new Map<string, number>();
  private readonly degradedGapCooldownUntil = new Map<string, GapCooldownEntry>();
  private readonly coldCoverageMemCache = new Map<
    string,
    { readonly fingerprint: string; readonly payload: unknown }
  >();
  private readonly backgroundDerivWarmupInFlight = new Map<string, Promise<void>>();
  private readonly backgroundCatchupInFlight = new Map<string, Promise<void>>();
  private readonly backgroundCatchupStates = new Map<string, BackgroundCatchupState>();
  private readonly backgroundDerivWarmedAt = new Map<string, number>();
  private readonly discoveredByVenue = new Map<string, readonly Instrument[]>();
  private readonly latestDerivativesByInstrument = new Map<string, Map<DerivativeKind, DerivativeRecord>>();
  private readonly latestMarketTickersByInstrument = new Map<string, MarketTickerSnapshot>();
  private readonly marketTickerListeners = new Set<
    (snapshots: readonly MarketTickerSnapshot[]) => void
  >();
  private readonly marketTickerSupervisors = new Map<
    string,
    { readonly abortController: AbortController; readonly done: Promise<void> }
  >();
  private readonly marketTickerRefCountByVenue = new Map<string, number>();
  private readonly marketTickerGenerationByVenue = new Map<string, number>();
  private readonly throttledDerivativeBuckets = new Map<string, ThrottleEntry>();
  private readonly feedStatuses = new Map<string, FeedStreamStatus>();
  private readonly streamHealthStates = new Map<
    string,
    {
      lastMode: FeedConnectionMode;
      lastReconnectAttempt: number;
      reconnectTimestamps: number[];
      activeAnomalyCodes: Set<string>;
      lastCheckStatus?: ComponentCheckStatus;
    }
  >();
  private storageFlushFailedActive = false;
  private storageHotBacklogActive = false;
  private readonly feedStatusListeners = new Set<(status: FeedStreamStatus) => void>();
  private readonly derivativeListeners = new Set<(record: DerivativeRecord) => void>();
  private readonly downloadListeners = new Set<(job: DownloadJob) => void>();
  private readonly barsBackfilledListeners = new Set<
    (event: BarsBackfilledNotification) => void
  >();
  private readonly derivativesBackfilledListeners = new Set<
    (event: DerivativesBackfilledNotification) => void
  >();

  private flushQueue: Promise<FlushResult> = Promise.resolve({
    flushedBars: 0,
    flushedDerivatives: 0,
    partitions: [],
  });
  private promotionQueue: Promise<unknown> = Promise.resolve();
  private activeColdQueryCount = 0;
  private readonly pendingUnlinkPaths = new Set<string>();
  private compactionTimer: ReturnType<typeof setTimeout> | null = null;
  private compactionScheduled = false;
  private readonly closeAbortController = new AbortController();
  private closed = false;

  constructor(options: TalariaDataFoundationOptions) {
    this.dataDir = options.dataDir;
    this.readOnly = options.readOnly === true;
    if (!this.readOnly) {
      mkdirSync(this.dataDir, { recursive: true });
    }
    this.instruments = new FileInstrumentCatalog(this.dataDir, undefined, {
      readOnly: this.readOnly,
    });
    if (!this.readOnly && options.initialInstruments) {
      for (const item of options.initialInstruments) {
        this.instruments.add(item);
      }
    }
    this.health = options.health ?? NOOP_HEALTH_REPORTER;
    this.feed =
      options.feed ??
      new MultiVenueMarketFeed({
        now: options.now,
        health: this.health,
      });
    this.flushThreshold = options.flushThreshold ?? DEFAULT_FLUSH_THRESHOLD;
    this.hotBacklogThreshold =
      options.hotBacklogThreshold !== undefined
        ? Math.max(0, options.hotBacklogThreshold)
        : this.flushThreshold > 0
          ? Math.max(this.flushThreshold * 4, 2_000)
          : DEFAULT_HOT_BACKLOG_THRESHOLD;
    this.downloadHotBacklogThreshold =
      options.downloadHotBacklogThreshold !== undefined
        ? Math.max(0, options.downloadHotBacklogThreshold)
        : this.hotBacklogThreshold > 0
          ? Math.max(this.hotBacklogThreshold, DOWNLOAD_FLUSH_ROW_THRESHOLD * 2)
          : 0;
    this.autoBackfillOnEmpty = this.readOnly ? false : (options.autoBackfillOnEmpty ?? false);
    this.feedMode =
      options.feedMode ?? (this.feed instanceof FixtureMarketFeed ? "DEMO" : "LIVE");
    this.initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.maxGapBars = options.maxGapBars ?? DEFAULT_MAX_GAP_BARS;
    this.now = options.now ?? (() => Date.now());
    this.integrityGuard = new DataIntegrityGuard({
      health: this.health,
      now: this.now,
      getLatestDerivatives: (id) => this.latestDerivativesByInstrument.get(id),
      ...(options.integrityThresholds ?? {}),
    });
    this.hotStore = new HotStore(this.dataDir);
    this.viewingCache = new ViewingCacheStore(this.dataDir, {
      maxRetentionDays: options.viewingCacheMaxDays,
      maxBarsPerInstrument: options.viewingCacheMaxBars,
    });
    this.viewingCacheMaxDays = this.viewingCache.maxRetentionDays;
    this.viewingCacheMaxBars = this.viewingCache.maxBarsPerInstrument;
    this.warmupConcurrency = Math.max(1, options.warmupConcurrency ?? 2);
    this.warmupPaceMs = Math.max(0, options.warmupPaceMs ?? 250);
    this.degradedFetchCooldownMs =
      options.degradedFetchCooldownMs ?? DEFAULT_DEGRADED_FETCH_COOLDOWN_MS;
    this.awaitTailCatchupTimeoutMs = Math.max(
      0,
      options.awaitTailCatchupTimeoutMs ?? DEFAULT_AWAIT_TAIL_CATCHUP_TIMEOUT_MS,
    );
    this.gapRetryBaseMs = Math.max(10, options.gapRetryBaseMs ?? DEFAULT_GAP_RETRY_BASE_MS);
    this.gapRetryMaxMs = Math.max(
      this.gapRetryBaseMs,
      options.gapRetryMaxMs ?? DEFAULT_GAP_RETRY_MAX_MS,
    );
    this.gapRetryMaxAttempts = Math.max(
      0,
      options.gapRetryMaxAttempts ?? DEFAULT_GAP_RETRY_MAX_ATTEMPTS,
    );
    this.backgroundCatchupMaxRetries = Math.max(
      0,
      options.backgroundCatchupMaxRetries ?? DEFAULT_BACKGROUND_CATCHUP_MAX_RETRIES,
    );
    this.autoCompactionDelayMs = Math.max(
      0,
      options.autoCompactionDelayMs ?? DEFAULT_AUTO_COMPACTION_DELAY_MS,
    );
    this.barStreamWatchdogIntervalMs = Math.max(
      0,
      options.barStreamWatchdogIntervalMs ?? DEFAULT_BAR_STREAM_WATCHDOG_INTERVAL_MS,
    );
    this.barStreamInitialTickTimeoutMs = Math.max(
      0,
      options.barStreamInitialTickTimeoutMs ?? DEFAULT_BAR_STREAM_INITIAL_TICK_TIMEOUT_MS,
    );
    this.barStreamCloseGraceMs = Math.max(
      0,
      options.barStreamCloseGraceMs ?? DEFAULT_BAR_STREAM_CLOSE_GRACE_MS,
    );
    this.barStreamMidBarStaleMs = Math.max(
      0,
      options.barStreamMidBarStaleMs ?? DEFAULT_BAR_STREAM_MID_BAR_STALE_MS,
    );
    this.barStreamMaxSilenceMs = Math.max(
      0,
      options.barStreamMaxSilenceMs ?? DEFAULT_BAR_STREAM_MAX_SILENCE_MS,
    );
    this.derivStaleTimeoutMs = Math.max(
      0,
      options.derivStaleTimeoutMs ?? DEFAULT_DERIV_STALE_TIMEOUT_MS,
    );
    this.okxIndexStaleTimeoutMs = Math.max(
      0,
      options.derivStaleTimeoutMs ?? DEFAULT_OKX_INDEX_STALE_TIMEOUT_MS,
    );
    const minAuxTimeout = this.derivStaleTimeoutMs > 0
      ? this.derivStaleTimeoutMs
      : DEFAULT_AUX_WATCHDOG_INTERVAL_MS * 3;
    this.auxStreamWatchdogIntervalMs =
      options.auxStreamWatchdogIntervalMs !== undefined
        ? Math.max(0, options.auxStreamWatchdogIntervalMs)
        : Math.min(DEFAULT_AUX_WATCHDOG_INTERVAL_MS, Math.max(10, Math.floor(minAuxTimeout / 3)));
    this.manifestStore = new ManifestStore(this.dataDir, { readOnly: this.readOnly });
    if (!this.readOnly) {
      this.reconcileLegacyArchivedInstruments();
    }
    this.duckSession = new DuckDbSession(
      !this.readOnly || existsSync(path.join(this.dataDir, "runtime"))
        ? { tempRootDir: path.join(this.dataDir, "runtime", "duckdb-tmp") }
        : {},
    );
    this.coldStore = options.coldStore ?? new ColdStore(this.dataDir, this.duckSession);
    this.snapshotStore = new SnapshotStore(this.dataDir, this.duckSession, {
      readOnly: this.readOnly,
    });
    this.downloadManager = new DownloadManager({
      dataDir: this.dataDir,
      hotStore: this.hotStore,
      manifestStore: this.manifestStore,
      now: this.now,
      readOnly: this.readOnly,
      health: this.health,
      onIdle: () => {
        this.checkHotBacklog();
      },
      runner: {
        resolveInstrument: (instrumentId) => this.resolveOrDiscoverInstrument(instrumentId),
        backfillChunk: async ({ instrument, timeframe, sinceTs, untilTs }) => {
          const fetched = await this.fetchBarsWithCoverage(instrument, timeframe, {
            sinceTs,
            untilTs,
            strictSince: true,
          });
          const rawClosedBars = this.integrityGuard.filterValidBarsForBatch(
            fetched.bars.filter(
              (bar) => bar.isClosed && bar.tsEvent >= sinceTs && bar.tsEvent <= untilTs,
            ),
            instrument,
            { seedLatestClose: true },
          );
          const closedBars = await this.filterUnchangedPersistedHotBars(
            instrument,
            timeframe,
            rawClosedBars,
          );
          const inserted = this.hotStore.appendBarsBatch(closedBars);
          this.checkHotBacklog();
          if (!fetched.degraded && fetched.coveredRanges.length > 0) {
            this.manifestStore.recordBarCoverage(
              instrument.instrumentId,
              timeframe,
              fetched.coveredRanges,
            );
          }
          if (inserted > 0) {
            this.clearHistoryCachesForInstrument(instrument.instrumentId, [timeframe]);
          }
          return inserted;
        },
        backfillDerivativesChunk: async ({ instrument, sinceTs, untilTs, kinds, granularity }) => {
          if (instrument.contractType === "spot") {
            return 0;
          }
          const targetKinds = kinds && kinds.length > 0 ? kinds : DERIVATIVE_KINDS;
          const rawDerivs = await this.feed.fetchHistoricalDerivatives(
            instrument,
            targetKinds,
            { sinceTs, untilTs, ...(granularity ? { granularity } : {}) },
          );
          const derivs = this.integrityGuard.filterValidDerivativesForBatch(rawDerivs, instrument);
          for (const d of derivs) {
            this.recordLatestDerivative(d);
          }
          const inserted = this.hotStore.appendDerivativesBatch(derivs);
          this.checkHotBacklog();
          return inserted;
        },
        flushColdStore: async () => {
          await this.flushColdStore();
        },
      },
    });
    this.downloadManager.onUpdated((job) => {
      if (job.state === "COMPLETED") {
        this.clearHistoryCachesForInstrument(job.instrumentId, job.timeframes);
      }
      for (const listener of this.downloadListeners) {
        listener(job);
      }
    });
    if (!this.readOnly) {
      this.scheduleBackgroundCompactionBatch(this.autoCompactionDelayMs);
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("TalariaDataFoundation is closed");
    }
  }

  private assertWritable(action: string): void {
    this.assertOpen();
    if (this.readOnly) {
      throw new Error(`TalariaDataFoundation is read-only; cannot execute ${action}`);
    }
  }

  private reconcileLegacyArchivedInstruments(): void {
    const legacyIds = new Set<string>([
      ...this.manifestStore.listStoredInstrumentIds(),
      ...this.hotStore.listStoredInstrumentIds(),
    ]);
    const nowTs = this.now();
    for (const instrumentId of legacyIds) {
      this.manifestStore.markArchivedInstrument(instrumentId, "legacy_migration", nowTs);
    }
  }

  isArchivedInstrument(instrumentId: string): boolean {
    const resolved = this.tryResolveInstrument(instrumentId);
    const canonicalId = resolved?.instrumentId ?? instrumentId;
    return this.manifestStore.isArchivedInstrument(canonicalId);
  }

  private promoteInstrumentSync(instrumentId: string, reason: ArchivePromotionReason): boolean {
    if (this.manifestStore.isArchivedInstrument(instrumentId)) {
      return false;
    }
    const bundle = this.viewingCache.readAllForInstrument(instrumentId);
    return this.hotStore.commitArchivePromotion({
      instrumentId,
      reason,
      archivedTs: this.now(),
      manifestDbPath: this.manifestStore.dbPath,
      viewingCacheDbPath: this.viewingCache.dbPath,
      bars: bundle.bars,
      derivatives: bundle.derivatives,
    });
  }

  async promoteToArchivedDataset(
    instrumentId: string,
    reason: ArchivePromotionReason,
  ): Promise<boolean> {
    this.assertWritable("promoteToArchivedDataset");
    const instrument = this.tryResolveInstrument(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }
    const run = this.promotionQueue
      .catch(() => false)
      .then(async () => {
        await this.flushQueue.catch(() => {});
        return this.promoteInstrumentSync(instrument.instrumentId, reason);
      });
    this.promotionQueue = run;
    return run;
  }

  getViewingCacheStats(): ViewingCacheStats {
    this.assertOpen();
    return this.viewingCache.getStats();
  }

  async clearViewingCache(instrumentId?: string): Promise<ClearViewingCacheResult> {
    this.assertWritable("clearViewingCache");
    this.clearSessionHistoryForInstrument(instrumentId);
    return this.viewingCache.clear(instrumentId);
  }

  async deleteArchivedDataset(instrumentId: string): Promise<DeleteArchivedDatasetResult> {
    this.assertWritable("deleteArchivedDataset");
    const trimmed = instrumentId.trim();
    if (!trimmed) {
      throw new Error("instrumentId is required");
    }
    this.clearSessionHistoryForInstrument(trimmed);
    await this.downloadManager.cancelAndClearJobsForInstrument(trimmed);
    await this.flushQueue.catch(() => {});
    const manifestResult = this.manifestStore.deleteArchivedInstrumentData(trimmed);
    const deletedHotRows = this.hotStore.deleteInstrumentData(trimmed);
    let deletedColdFiles = 0;
    let freedBytesOnDisk = 0;
    for (const relPath of manifestResult.filePaths) {
      const absPath = resolvePathInsideRoot(this.dataDir, relPath);
      if (existsSync(absPath)) {
        freedBytesOnDisk += statSync(absPath).size;
        unlinkSync(absPath);
        deletedColdFiles += 1;
      }
    }
    const removed = manifestResult.wasArchived || deletedHotRows > 0;
    return {
      instrumentId: trimmed,
      deletedColdPartitions: manifestResult.deletedPartitions,
      deletedColdFiles,
      deletedHotRows,
      freedBytesOnDisk,
      removed,
    };
  }

  private clearSessionHistoryForInstrument(instrumentId?: string): void {
    if (!instrumentId) {
      this.sessionHistoryBars.clear();
      this.sessionHistoryDerivatives.clear();
      this.sessionHistoryCoverage.clear();
      this.historyGenesisTs.clear();
      this.degradedGapCooldownUntil.clear();
      this.autoBackfilledKeys.clear();
      this.backgroundDerivWarmedAt.clear();
      this.clearBackgroundCatchupRetriesByPrefix();
      return;
    }
    this.sessionHistoryDerivatives.delete(instrumentId);
    const prefix = `${instrumentId}|`;
    this.clearBackgroundCatchupRetriesByPrefix(instrumentId);
    for (const key of Array.from(this.sessionHistoryBars.keys())) {
      if (key.startsWith(prefix)) {
        this.sessionHistoryBars.delete(key);
      }
    }
    for (const key of Array.from(this.sessionHistoryCoverage.keys())) {
      if (key.startsWith(prefix)) {
        this.sessionHistoryCoverage.delete(key);
      }
    }
    for (const key of Array.from(this.historyGenesisTs.keys())) {
      if (key.startsWith(prefix)) {
        this.historyGenesisTs.delete(key);
      }
    }
    for (const key of Array.from(this.degradedGapCooldownUntil.keys())) {
      if (key.startsWith(prefix)) {
        this.degradedGapCooldownUntil.delete(key);
      }
    }
    for (const key of Array.from(this.autoBackfilledKeys)) {
      if (key.startsWith(prefix)) {
        this.autoBackfilledKeys.delete(key);
      }
    }
    for (const key of Array.from(this.backgroundDerivWarmedAt.keys())) {
      if (key.startsWith(prefix)) {
        this.backgroundDerivWarmedAt.delete(key);
      }
    }
  }

  private clearHistoryCachesForInstrument(
    instrumentId: string,
    timeframes?: readonly Timeframe[],
  ): void {
    if (timeframes && timeframes.length > 0) {
      for (const timeframe of timeframes) {
        const streamKey = `${instrumentId}|${timeframe}`;
        this.historyGenesisTs.delete(streamKey);
        this.sessionHistoryCoverage.delete(streamKey);
        this.clearCooldownsForStream(instrumentId, timeframe);
        this.clearBackgroundCatchupRetry(streamKey);
      }
      return;
    }
    const prefix = `${instrumentId}|`;
    this.clearBackgroundCatchupRetriesByPrefix(instrumentId);
    for (const key of Array.from(this.historyGenesisTs.keys())) {
      if (key.startsWith(prefix)) {
        this.historyGenesisTs.delete(key);
      }
    }
    for (const key of Array.from(this.sessionHistoryCoverage.keys())) {
      if (key.startsWith(prefix)) {
        this.sessionHistoryCoverage.delete(key);
      }
    }
    for (const key of Array.from(this.degradedGapCooldownUntil.keys())) {
      if (key.startsWith(prefix)) {
        this.degradedGapCooldownUntil.delete(key);
      }
    }
    for (const key of Array.from(this.autoBackfilledKeys)) {
      if (key.startsWith(prefix)) {
        this.autoBackfilledKeys.delete(key);
      }
    }
  }

  private clearCooldownsForStream(instrumentId: string, timeframe: Timeframe): void {
    const streamPrefix = `${instrumentId}|${timeframe}`;
    for (const key of Array.from(this.degradedGapCooldownUntil.keys())) {
      if (key === streamPrefix || key.startsWith(`${streamPrefix}|`)) {
        this.degradedGapCooldownUntil.delete(key);
      }
    }
    for (const key of Array.from(this.autoBackfilledKeys)) {
      if (key === streamPrefix || key.startsWith(`${streamPrefix}|`)) {
        this.autoBackfilledKeys.delete(key);
      }
    }
  }

  private getGapCooldownReason(gapKey: string, nowTs: number): GapCooldownReason | null {
    const entry = this.degradedGapCooldownUntil.get(gapKey);
    if (entry === undefined) {
      return null;
    }
    if (nowTs >= entry.until) {
      this.degradedGapCooldownUntil.delete(gapKey);
      return null;
    }
    return entry.reason;
  }

  private isGapInCooldown(gapKey: string, nowTs: number): boolean {
    return this.getGapCooldownReason(gapKey, nowTs) !== null;
  }

  private markGapCooldown(
    gapKey: string,
    nowTs: number,
    reason: GapCooldownReason = "transient",
  ): void {
    if (this.degradedFetchCooldownMs <= 0) {
      return;
    }
    this.degradedGapCooldownUntil.set(gapKey, {
      until: nowTs + this.degradedFetchCooldownMs,
      reason,
    });
    if (this.degradedGapCooldownUntil.size > DEGRADED_COOLDOWN_MAX_KEYS) {
      for (const [k, entry] of this.degradedGapCooldownUntil.entries()) {
        if (nowTs >= entry.until) {
          this.degradedGapCooldownUntil.delete(k);
        }
      }
      while (this.degradedGapCooldownUntil.size > DEGRADED_COOLDOWN_MAX_KEYS) {
        const oldest = this.degradedGapCooldownUntil.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        this.degradedGapCooldownUntil.delete(oldest);
      }
    }
  }

  private addSessionHistoryCoverage(
    streamKey: string,
    intervals: readonly BarCoverageInterval[],
  ): void {
    if (intervals.length === 0) {
      return;
    }
    const existing = this.sessionHistoryCoverage.get(streamKey) ?? [];
    this.sessionHistoryCoverage.set(streamKey, mergeCoverageIntervals([...existing, ...intervals]));
  }

  private addSessionHistoryBars(
    instrumentId: string,
    timeframe: Timeframe,
    bars: readonly BarRecord[],
  ): void {
    if (bars.length === 0) {
      return;
    }
    const streamKey = `${instrumentId}|${timeframe}`;
    let bucket = this.sessionHistoryBars.get(streamKey);
    if (!bucket) {
      bucket = new Map<number, BarRecord>();
    } else {
      this.sessionHistoryBars.delete(streamKey);
    }
    this.sessionHistoryBars.set(streamKey, bucket);
    for (const bar of bars) {
      if (bar.isClosed) {
        bucket.set(bar.tsEvent, bar);
      }
    }
    let totalBars = 0;
    for (const map of this.sessionHistoryBars.values()) {
      totalBars += map.size;
    }
    while (totalBars > SESSION_HISTORY_MAX_BARS) {
      const oldestEntry = this.sessionHistoryBars.entries().next().value;
      if (!oldestEntry) {
        break;
      }
      const [evictKey, evictMap] = oldestEntry;
      if (evictKey === streamKey && this.sessionHistoryBars.size > 1) {
        this.sessionHistoryBars.delete(evictKey);
        this.sessionHistoryBars.set(evictKey, evictMap);
        continue;
      }
      if (evictKey !== streamKey) {
        this.sessionHistoryBars.delete(evictKey);
        totalBars -= evictMap.size;
      } else {
        const excess = totalBars - SESSION_HISTORY_MAX_BARS;
        const sortedTs = Array.from(evictMap.keys()).sort((a, b) => a - b);
        for (let i = 0; i < excess && i < sortedTs.length; i += 1) {
          evictMap.delete(sortedTs[i]!);
          totalBars -= 1;
        }
        break;
      }
    }
  }

  private getSessionHistoryHotRows(
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs: number,
    beforeTs?: number,
    maxEventTs?: number,
    useSourceTsAvailable = false,
  ): readonly HotBarRow[] {
    const streamKey = `${instrumentId}|${timeframe}`;
    const bucket = this.sessionHistoryBars.get(streamKey);
    if (!bucket || bucket.size === 0) {
      return [];
    }
    const rows: HotBarRow[] = [];
    for (const bar of bucket.values()) {
      const effAvail = useSourceTsAvailable
        ? (bar.sourceTsAvailable ?? bar.tsAvailable)
        : bar.tsAvailable;
      if (effAvail > cutoffTs) {
        continue;
      }
      if (beforeTs !== undefined && bar.tsEvent >= beforeTs) {
        continue;
      }
      if (maxEventTs !== undefined && bar.tsEvent > maxEventTs) {
        continue;
      }
      rows.push({
        rowId: 0,
        revision: bar.revision ?? 1,
        bar,
      });
    }
    return rows;
  }

  private addSessionHistoryDerivatives(
    instrumentId: string,
    records: readonly DerivativeRecord[],
  ): void {
    if (records.length === 0) {
      return;
    }
    let bucket = this.sessionHistoryDerivatives.get(instrumentId);
    if (!bucket) {
      bucket = new Map<string, DerivativeRecord>();
    } else {
      this.sessionHistoryDerivatives.delete(instrumentId);
    }
    this.sessionHistoryDerivatives.set(instrumentId, bucket);
    for (const rec of records) {
      const key = `${rec.kind}|${rec.granularity ?? ""}|${rec.tsEvent}`;
      const existing = bucket.get(key);
      if (
        !existing ||
        rec.tsAvailable > existing.tsAvailable ||
        (rec.tsAvailable === existing.tsAvailable &&
          (rec.revision ?? 1) >= (existing.revision ?? 1))
      ) {
        bucket.set(key, rec);
      }
    }

    let totalDerivs = 0;
    for (const map of this.sessionHistoryDerivatives.values()) {
      totalDerivs += map.size;
    }
    while (totalDerivs > SESSION_HISTORY_MAX_DERIVATIVES) {
      const oldestEntry = this.sessionHistoryDerivatives.entries().next().value;
      if (!oldestEntry) {
        break;
      }
      const [evictKey, evictMap] = oldestEntry;
      if (evictKey === instrumentId && this.sessionHistoryDerivatives.size > 1) {
        this.sessionHistoryDerivatives.delete(evictKey);
        this.sessionHistoryDerivatives.set(evictKey, evictMap);
        continue;
      }
      if (evictKey !== instrumentId) {
        this.sessionHistoryDerivatives.delete(evictKey);
        totalDerivs -= evictMap.size;
      } else {
        const excess = totalDerivs - SESSION_HISTORY_MAX_DERIVATIVES;
        const sortedEntries = Array.from(evictMap.entries()).sort(
          (a, b) => a[1].tsEvent - b[1].tsEvent,
        );
        for (let i = 0; i < excess && i < sortedEntries.length; i += 1) {
          evictMap.delete(sortedEntries[i]![0]);
          totalDerivs -= 1;
        }
        break;
      }
    }
  }

  private getSessionHistoryDerivativeRows(
    instrumentId: string,
    cutoffTs: number,
    maxEventTs?: number,
    useSourceTsAvailable = false,
  ): readonly HotDerivativeRow[] {
    const bucket = this.sessionHistoryDerivatives.get(instrumentId);
    if (!bucket || bucket.size === 0) {
      return [];
    }
    const rows: HotDerivativeRow[] = [];
    for (const rec of bucket.values()) {
      const effAvail = useSourceTsAvailable
        ? (rec.sourceTsAvailable ?? rec.tsAvailable)
        : rec.tsAvailable;
      if (effAvail > cutoffTs) {
        continue;
      }
      if (maxEventTs !== undefined && rec.tsEvent > maxEventTs) {
        continue;
      }
      rows.push({
        rowId: 0,
        revision: rec.revision ?? 1,
        record: rec,
      });
    }
    return rows;
  }

  private hasDerivativeCoverageForRange(
    derivatives: readonly DerivativeRecord[],
    desiredSinceTs: number,
    timeframe: Timeframe,
    desiredUntilTs?: number,
  ): boolean {
    if (derivatives.length === 0) {
      return false;
    }
    const tolMs = Math.max(timeframeToMs(timeframe) * 2, 4 * 3_600_000);
    let earliestOiTs = Number.POSITIVE_INFINITY;
    let earliestMarkOrFundingTs = Number.POSITIVE_INFINITY;
    for (const rec of derivatives) {
      if (rec.kind === "open_interest_value" || rec.kind === "open_interest") {
        if (rec.tsEvent < earliestOiTs) earliestOiTs = rec.tsEvent;
      } else if (rec.kind === "mark_price" || rec.kind === "funding_rate") {
        if (rec.tsEvent < earliestMarkOrFundingTs) earliestMarkOrFundingTs = rec.tsEvent;
      }
    }
    if (!Number.isFinite(earliestOiTs) || earliestOiTs > desiredSinceTs + tolMs) {
      return false;
    }
    if (
      !Number.isFinite(earliestMarkOrFundingTs) ||
      earliestMarkOrFundingTs > desiredSinceTs + tolMs
    ) {
      return false;
    }
    if (desiredUntilTs !== undefined && desiredUntilTs > desiredSinceTs + tolMs) {
      const targetGran = resolveWarmupDerivativeGranularity(
        timeframe,
        desiredSinceTs,
        desiredUntilTs,
      );
      const granMs = timeframeToMs(targetGran);
      const expectedClosedTs = latestClosedBarEndTs(desiredUntilTs, targetGran) - granMs;
      let latestTargetGranTs = Number.NEGATIVE_INFINITY;
      let latestSettledFundingTs = Number.NEGATIVE_INFINITY;
      for (const rec of derivatives) {
        if (
          rec.granularity === targetGran &&
          (rec.kind === "mark_price" ||
            rec.kind === "open_interest" ||
            rec.kind === "open_interest_value")
        ) {
          if (rec.tsEvent > latestTargetGranTs) latestTargetGranTs = rec.tsEvent;
        }
        if (
          rec.kind === "funding_rate" &&
          rec.granularity !== "predicted" &&
          rec.granularity !== "live"
        ) {
          if (rec.tsEvent > latestSettledFundingTs) latestSettledFundingTs = rec.tsEvent;
        }
      }
      if (expectedClosedTs >= desiredSinceTs + granMs) {
        if (Number.isFinite(latestTargetGranTs)) {
          if (latestTargetGranTs < expectedClosedTs - Math.max(granMs, 30 * 60_000)) {
            return false;
          }
        } else if (desiredUntilTs - desiredSinceTs >= DAY_MS) {
          return false;
        }
      }
      if (
        desiredUntilTs - desiredSinceTs >= 12 * 3_600_000 &&
        (!Number.isFinite(latestSettledFundingTs) ||
          latestSettledFundingTs < desiredUntilTs - 9 * 3_600_000)
      ) {
        return false;
      }
    }
    return true;
  }

  private needsDerivativeWarmup(
    view: PointInTimeView,
    timeframe: Timeframe,
    cutoffTs: number,
    limitBars: number,
  ): boolean {
    if (view.bars.length === 0 || view.derivatives.length === 0) {
      return true;
    }
    const spanMs = computeDerivativeWarmupSpanMs(timeframe, limitBars);
    const firstBarTs = view.bars[0]!.tsEvent;
    const desiredSinceTs = Math.max(firstBarTs, cutoffTs - spanMs);
    return !this.hasDerivativeCoverageForRange(
      view.derivatives,
      desiredSinceTs,
      timeframe,
      cutoffTs,
    );
  }

  private computeBackwardHistorySince(
    untilPlusOneTs: number,
    timeframe: Timeframe,
    limitBars: number,
  ): number {
    if (timeframe === "1M") {
      return Math.max(0, untilPlusOneTs - (limitBars + 2) * 31 * DAY_MS);
    }
    if (timeframe === "1w") {
      return Math.max(0, untilPlusOneTs - (limitBars + 2) * 7 * DAY_MS);
    }
    return Math.max(0, untilPlusOneTs - (limitBars + 6) * timeframeToMs(timeframe));
  }

  private scheduleBackgroundDerivativeWarmup(
    instrument: Instrument,
    timeframe: Timeframe,
    cutoffTs: number,
    limitBars: number,
    existingDerivatives?: readonly DerivativeRecord[],
  ): void {
    if (this.closed || this.readOnly || instrument.contractType !== "perpetual") {
      return;
    }
    const streamKey = `${instrument.instrumentId}|${timeframe}`;
    if (this.backgroundDerivWarmupInFlight.has(streamKey)) {
      return;
    }
    const lastWarmed = this.backgroundDerivWarmedAt.get(streamKey);
    const nowTs = this.now();
    if (lastWarmed !== undefined && nowTs - lastWarmed < DERIV_WARMUP_COOLDOWN_MS) {
      return;
    }
    const spanMs = computeDerivativeWarmupSpanMs(timeframe, limitBars);
    const defaultSinceTs = Math.max(0, cutoffTs - spanMs);
    const warmupGran = resolveWarmupDerivativeGranularity(timeframe, defaultSinceTs, nowTs);
    let sinceTs = defaultSinceTs;
    if (
      existingDerivatives &&
      existingDerivatives.length > 0 &&
      this.hasDerivativeCoverageForRange(existingDerivatives, defaultSinceTs, timeframe)
    ) {
      let latestTargetGranTs = Number.NEGATIVE_INFINITY;
      let latestSettledFundingTs = Number.NEGATIVE_INFINITY;
      for (const rec of existingDerivatives) {
        if (
          rec.granularity === warmupGran &&
          (rec.kind === "mark_price" ||
            rec.kind === "open_interest" ||
            rec.kind === "open_interest_value")
        ) {
          if (rec.tsEvent > latestTargetGranTs) latestTargetGranTs = rec.tsEvent;
        }
        if (
          rec.kind === "funding_rate" &&
          rec.granularity !== "predicted" &&
          rec.granularity !== "live"
        ) {
          if (rec.tsEvent > latestSettledFundingTs) latestSettledFundingTs = rec.tsEvent;
        }
      }
      if (Number.isFinite(latestTargetGranTs) && Number.isFinite(latestSettledFundingTs)) {
        const incrementalSince =
          Math.min(latestTargetGranTs, latestSettledFundingTs) - timeframeToMs(warmupGran);
        sinceTs = Math.min(cutoffTs, Math.max(defaultSinceTs, incrementalSince));
      }
    }
    const task = (async () => {
      try {
        const rawDerivs = await this.feed.fetchHistoricalDerivatives(instrument, DERIVATIVE_KINDS, {
          sinceTs,
          untilTs: cutoffTs,
          limit: Math.min(Math.max(limitBars, 200), 1000),
          granularity: warmupGran,
        });
        if (this.closed) {
          return;
        }
        const target: "hot" | "viewing" = this.isArchivedInstrument(instrument.instrumentId)
          ? "hot"
          : "viewing";
        const derivs = this.integrityGuard.filterValidDerivativesForBatch(rawDerivs, instrument);
        for (const deriv of derivs) {
          this.recordLatestDerivative(deriv);
        }
        if (target === "hot") {
          this.hotStore.appendDerivativesBatch(derivs);
        } else if (derivs.length > 0) {
          this.viewingCache.appendDerivatives(derivs);
          this.addSessionHistoryDerivatives(instrument.instrumentId, derivs);
        }
        if (target === "hot" && derivs.length > 0) {
          await this.maybeAutoFlush();
        }
        if (!this.closed) {
          this.backgroundDerivWarmedAt.set(streamKey, this.now());
          if (derivs.length > 0) {
            this.emitDerivativesBackfilled({
              instrumentId: instrument.instrumentId,
              derivatives: derivs,
              reason: "warmup",
            });
          }
        }
      } catch {
        // Non-fatal: background derivative warmup never blocks chart bars
      }
    })().finally(() => {
      if (this.backgroundDerivWarmupInFlight.get(streamKey) === task) {
        this.backgroundDerivWarmupInFlight.delete(streamKey);
      }
    });
    this.backgroundDerivWarmupInFlight.set(streamKey, task);
  }

  private scheduleBackgroundDerivativeRangeWarmup(
    instrument: Instrument,
    timeframe: Timeframe,
    rangeStartTs: number,
    rangeEndTs: number,
    cutoffTs: number,
  ): void {
    if (
      this.closed ||
      this.readOnly ||
      instrument.contractType !== "perpetual" ||
      rangeStartTs >= rangeEndTs
    ) {
      return;
    }
    const nowTs = this.now();
    const clampedEnd = Math.min(rangeEndTs, cutoffTs);
    const clampedStart = Math.max(rangeStartTs, clampedEnd - DERIV_WARMUP_MAX_DAYS * DAY_MS);
    if (clampedStart >= clampedEnd) {
      return;
    }
    const gran = resolveWarmupDerivativeGranularity(timeframe, clampedStart, nowTs);
    const rangeKey = `${instrument.instrumentId}|range|${gran}|${Math.floor(clampedStart / DAY_MS)}|${Math.floor(clampedEnd / DAY_MS)}`;
    if (this.backgroundDerivWarmupInFlight.has(rangeKey)) {
      return;
    }
    const lastWarmed = this.backgroundDerivWarmedAt.get(rangeKey);
    if (lastWarmed !== undefined && nowTs - lastWarmed < DERIV_WARMUP_COOLDOWN_MS) {
      return;
    }
    const task = (async () => {
      try {
        const rawDerivs = await this.feed.fetchHistoricalDerivatives(instrument, DERIVATIVE_KINDS, {
          sinceTs: clampedStart,
          untilTs: clampedEnd,
          granularity: gran,
        });
        if (this.closed) {
          return;
        }
        const derivs = this.integrityGuard.filterValidDerivativesForBatch(rawDerivs, instrument);
        for (const deriv of derivs) {
          this.recordLatestDerivative(deriv);
        }
        if (derivs.length > 0) {
          this.addSessionHistoryDerivatives(instrument.instrumentId, derivs);
        }
        this.backgroundDerivWarmedAt.set(rangeKey, this.now());
        if (derivs.length > 0) {
          this.emitDerivativesBackfilled({
            instrumentId: instrument.instrumentId,
            derivatives: derivs,
            reason: "history",
          });
        }
      } catch {
        // Non-fatal: background range warmup never blocks chart history pagination
      }
    })().finally(() => {
      if (this.backgroundDerivWarmupInFlight.get(rangeKey) === task) {
        this.backgroundDerivWarmupInFlight.delete(rangeKey);
      }
    });
    this.backgroundDerivWarmupInFlight.set(rangeKey, task);
  }

  private resolveOrDiscoverInstrument(instrumentId: string): Instrument {
    const existing = this.instruments.get(instrumentId);
    if (existing) {
      return existing;
    }
    const candidate =
      BINANCE_EXCHANGE_MARKETS.find((m) => m.instrumentId === instrumentId) ??
      OKX_EXCHANGE_MARKETS.find((m) => m.instrumentId === instrumentId);
    if (candidate) {
      return this.instruments.add(candidate);
    }
    throw new Error(`Unknown instrumentId: ${instrumentId}`);
  }

  private updateFeedStatus(
    streamKey: string,
    patch: Omit<FeedStreamStatus, "streamKey" | "updatedTs">,
    healthOwner: "stream" | "shared" = "stream",
  ): void {
    const status: FeedStreamStatus = {
      streamKey,
      ...patch,
      updatedTs: this.now(),
    };
    this.feedStatuses.set(streamKey, status);
    if (healthOwner === "stream") this.mirrorFeedStatusToHealth(status);
    for (const listener of this.feedStatusListeners) {
      listener(status);
    }
  }

  private createSharedLinkGuard(streamKey: string): () => boolean {
    let waiting = false;
    return () => {
      if (!this.feed.isSharedLinkUnavailable?.()) {
        // Replay may finish just before the watchdog fires. Allow one check
        // for the next live frame, then detect an independently stalled stream.
        if (!waiting) return false;
        waiting = false;
        return this.feedStatuses.get(streamKey)?.mode === "RECONNECTING";
      }
      const previous = this.feedStatuses.get(streamKey);
      if (previous?.mode === "LIVE") {
        waiting = true;
        this.updateFeedStatus(streamKey, {
          ...previous,
          mode: "RECONNECTING",
          message: "Waiting for shared market data connection",
        }, "shared");
      }
      return true;
    };
  }

  private mirrorFeedStatusToHealth(status: FeedStreamStatus): void {
    const venue =
      this.tryResolveInstrument(status.instrumentId)?.venue ??
      extractVenueFromInstrumentId(status.instrumentId);
    const componentId = `stream:${status.streamKey}`;
    let state = this.streamHealthStates.get(status.streamKey);
    const isFirstState = !state;
    if (!state) {
      state = {
        lastMode: status.mode,
        lastReconnectAttempt: status.reconnectAttempt,
        reconnectTimestamps: [],
        activeAnomalyCodes: new Set<string>(),
      };
      this.streamHealthStates.set(status.streamKey, state);
    }

    const cutoff5m = status.updatedTs - RECONNECT_STORM_WINDOW_MS;
    state.reconnectTimestamps = state.reconnectTimestamps.filter((t) => t > cutoff5m);

    const isNewReconnect =
      status.mode === "RECONNECTING" &&
      (isFirstState ||
        state.lastMode !== "RECONNECTING" ||
        status.reconnectAttempt > state.lastReconnectAttempt);
    if (isNewReconnect) {
      state.reconnectTimestamps.push(status.updatedTs);
    }

    const isReconnectStorm =
      status.mode === "RECONNECTING" &&
      state.reconnectTimestamps.length >= RECONNECT_STORM_THRESHOLD;

    let checkStatus: ComponentCheckStatus;
    if (status.mode === "LIVE" || status.mode === "DEMO") {
      checkStatus = "pass";
    } else if (status.mode === "BACKFILLING") {
      checkStatus = "warn";
    } else if (status.mode === "RECONNECTING") {
      checkStatus = isReconnectStorm || status.reconnectAttempt >= 2 ? "fail" : "warn";
    } else {
      checkStatus = "fail";
    }

    if (
      state.lastCheckStatus !== checkStatus ||
      (status.mode !== "LIVE" && status.mode !== "DEMO")
    ) {
      this.health.recordComponentCheck({
        componentId,
        sourceLayer: "data-foundation",
        status: checkStatus,
        checkedTs: status.updatedTs,
        ...(venue !== undefined ? { venue } : {}),
        instrumentId: status.instrumentId,
        streamKey: status.streamKey,
        ...(status.message !== undefined ? { message: status.message } : {}),
        details: {
          kind: status.kind,
          mode: status.mode,
          ...(status.timeframe !== undefined ? { timeframe: status.timeframe } : {}),
          reconnectAttempt: status.reconnectAttempt,
          gapCount: status.gapCount,
        },
      });
    }

    const nonEmptyMessage = (msg: string | undefined, fallback: string): string =>
      msg !== undefined && msg.trim().length > 0 ? msg : fallback;

    if (status.mode === "STALE") {
      this.health.reportAnomaly({
        code: "STREAM_STALE",
        category: "data_freshness",
        severity: "error",
        transient: true,
        suppressTransientMs: TRANSIENT_RECONNECT_SUPPRESS_MS,
        sourceLayer: "data-foundation",
        ...(venue !== undefined ? { venue } : {}),
        instrumentId: status.instrumentId,
        streamKey: status.streamKey,
        ts: status.updatedTs,
        message: nonEmptyMessage(status.message, `Stream ${status.streamKey} is stale`),
        metadata: {
          componentId,
          kind: status.kind,
          ...(status.timeframe !== undefined ? { timeframe: status.timeframe } : {}),
          reconnectAttempt: status.reconnectAttempt,
        },
      });
      state.activeAnomalyCodes.add("STREAM_STALE");
    } else if (status.mode === "RECONNECTING") {
      if (isReconnectStorm) {
        if (state.activeAnomalyCodes.has("NET_WS_RECONNECT")) {
          this.health.resolveAnomaly({
            code: "NET_WS_RECONNECT",
            ...(venue !== undefined ? { venue } : {}),
            instrumentId: status.instrumentId,
            streamKey: status.streamKey,
            ts: status.updatedTs,
            immediate: true,
            reason: "escalated_to_storm",
          });
          state.activeAnomalyCodes.delete("NET_WS_RECONNECT");
        }
        this.health.reportAnomaly({
          code: "NET_WS_RECONNECT_STORM",
          category: "network",
          severity: "error",
          transient: false,
          sourceLayer: "data-foundation",
          ...(venue !== undefined ? { venue } : {}),
          instrumentId: status.instrumentId,
          streamKey: status.streamKey,
          ts: status.updatedTs,
          message: nonEmptyMessage(
            status.message,
            `WebSocket reconnect storm on ${status.streamKey} (${state.reconnectTimestamps.length} reconnects in 5m)`,
          ),
          metadata: {
            componentId,
            kind: status.kind,
            reconnectsIn5m: state.reconnectTimestamps.length,
            reconnectAttempt: status.reconnectAttempt,
          },
        });
        state.activeAnomalyCodes.add("NET_WS_RECONNECT_STORM");
      } else {
        this.health.reportAnomaly({
          code: "NET_WS_RECONNECT",
          category: "network",
          severity: "warn",
          transient: true,
          suppressTransientMs: TRANSIENT_RECONNECT_SUPPRESS_MS,
          sourceLayer: "data-foundation",
          ...(venue !== undefined ? { venue } : {}),
          instrumentId: status.instrumentId,
          streamKey: status.streamKey,
          ts: status.updatedTs,
          message: nonEmptyMessage(
            status.message,
            `Reconnecting ${status.streamKey} (attempt ${status.reconnectAttempt})`,
          ),
          metadata: {
            componentId,
            kind: status.kind,
            reconnectAttempt: status.reconnectAttempt,
          },
        });
        state.activeAnomalyCodes.add("NET_WS_RECONNECT");
      }
    } else if (status.mode === "OFFLINE") {
      this.health.reportAnomaly({
        code: "NET_STREAM_OFFLINE",
        category: "network",
        severity: "error",
        transient: false,
        sourceLayer: "data-foundation",
        ...(venue !== undefined ? { venue } : {}),
        instrumentId: status.instrumentId,
        streamKey: status.streamKey,
        ts: status.updatedTs,
        message: nonEmptyMessage(status.message, `Stream ${status.streamKey} is offline`),
        metadata: { componentId, kind: status.kind },
      });
      state.activeAnomalyCodes.add("NET_STREAM_OFFLINE");
    } else if (status.mode === "LIVE" || status.mode === "DEMO") {
      if (state.activeAnomalyCodes.size > 0) {
        for (const code of state.activeAnomalyCodes) {
          this.health.resolveAnomaly({
            code,
            ...(venue !== undefined ? { venue } : {}),
            instrumentId: status.instrumentId,
            streamKey: status.streamKey,
            ts: status.updatedTs,
            reason: "stream_live",
          });
        }
        state.activeAnomalyCodes.clear();
      }
    }

    state.lastMode = status.mode;
    state.lastReconnectAttempt = status.reconnectAttempt;
    state.lastCheckStatus = checkStatus;
  }

  private clearStreamHealthState(streamKey: string, reason: string): void {
    const status = this.feedStatuses.get(streamKey);
    const state = this.streamHealthStates.get(streamKey);
    this.feedStatuses.delete(streamKey);
    if (!state) {
      return;
    }
    this.streamHealthStates.delete(streamKey);
    const instrumentId = status?.instrumentId ?? streamKey.split(":")[0] ?? streamKey;
    const venue =
      this.tryResolveInstrument(instrumentId)?.venue ??
      extractVenueFromInstrumentId(instrumentId);
    const nowTs = this.now();
    for (const code of state.activeAnomalyCodes) {
      this.health.resolveAnomaly({
        code,
        ...(venue !== undefined ? { venue } : {}),
        instrumentId,
        streamKey,
        ts: nowTs,
        immediate: true,
        reason,
      });
    }
    state.activeAnomalyCodes.clear();
    if (state.lastCheckStatus && state.lastCheckStatus !== "pass") {
      this.health.recordComponentCheck({
        componentId: `stream:${streamKey}`,
        sourceLayer: "data-foundation",
        status: "pass",
        checkedTs: nowTs,
        ...(venue !== undefined ? { venue } : {}),
        instrumentId,
        streamKey,
        ...(status?.kind ? { details: { kind: status.kind, mode: status.mode, reason } } : {}),
      });
    }
  }

  private checkHotBacklog(): void {
    const downloadActive = this.downloadManager.isActive();
    const effectiveThreshold =
      downloadActive && !this.storageFlushFailedActive
        ? this.downloadHotBacklogThreshold
        : this.hotBacklogThreshold;
    if (effectiveThreshold <= 0 || this.closed) {
      return;
    }
    const stats = this.hotStore.getStats();
    const nowTs = this.now();
    if (stats.totalHotCount >= effectiveThreshold) {
      this.storageHotBacklogActive = true;
      this.health.reportAnomaly({
        code: "STORAGE_HOT_BACKLOG",
        category: "storage",
        severity: "error",
        sourceLayer: "data-foundation",
        streamKey: "hot_store",
        ts: nowTs,
        message: `Hot-store backlog ${stats.totalHotCount} rows exceeded safety threshold ${effectiveThreshold}`,
        metadata: {
          componentId: "storage:hot_store",
          totalHotCount: stats.totalHotCount,
          threshold: effectiveThreshold,
        },
      });
      this.health.recordComponentCheck({
        componentId: "storage:hot_store",
        sourceLayer: "data-foundation",
        status: "fail",
        streamKey: "hot_store",
        checkedTs: nowTs,
        message: `Hot backlog ${stats.totalHotCount}/${effectiveThreshold}`,
        details: {
          totalHotCount: stats.totalHotCount,
          threshold: effectiveThreshold,
        },
      });
    } else if (this.storageHotBacklogActive) {
      this.storageHotBacklogActive = false;
      this.health.resolveAnomaly({
        code: "STORAGE_HOT_BACKLOG",
        streamKey: "hot_store",
        ts: nowTs,
        reason: "flush_cleared_backlog",
      });
      this.health.recordComponentCheck({
        componentId: "storage:hot_store",
        sourceLayer: "data-foundation",
        status: "pass",
        streamKey: "hot_store",
        checkedTs: nowTs,
        details: {
          totalHotCount: stats.totalHotCount,
          threshold: effectiveThreshold,
        },
      });
    }
  }

  getFeedStatuses(): readonly FeedStreamStatus[] {
    return Array.from(this.feedStatuses.values());
  }

  getFeedMode(): "LIVE" | "DEMO" {
    return this.feedMode;
  }

  onFeedStatus(listener: (status: FeedStreamStatus) => void): () => void {
    this.feedStatusListeners.add(listener);
    return () => {
      this.feedStatusListeners.delete(listener);
    };
  }

  onDerivativeTick(listener: (record: DerivativeRecord) => void): () => void {
    this.derivativeListeners.add(listener);
    return () => {
      this.derivativeListeners.delete(listener);
    };
  }

  getLatestMarketTickers(venue?: string): readonly MarketTickerSnapshot[] {
    this.assertOpen();
    const maxAgeMs = 10 * 60_000;
    const nowTs = this.now();
    for (const [id, snap] of this.latestMarketTickersByInstrument.entries()) {
      if (nowTs - snap.tsEvent > maxAgeMs) {
        this.latestMarketTickersByInstrument.delete(id);
      }
    }
    const normalizedVenue = venue?.trim().toLowerCase();
    const values = Array.from(this.latestMarketTickersByInstrument.values());
    const filtered = normalizedVenue
      ? values.filter((snap) => snap.venue.toLowerCase() === normalizedVenue)
      : values;
    return filtered.sort((a, b) => a.instrumentId.localeCompare(b.instrumentId));
  }

  onMarketTickersUpdated(
    listener: (snapshots: readonly MarketTickerSnapshot[]) => void,
  ): () => void {
    this.marketTickerListeners.add(listener);
    return () => {
      this.marketTickerListeners.delete(listener);
    };
  }

  private applyMarketTickerBatch(
    rawBatch: readonly MarketTickerSnapshot[],
    options?: {
      readonly replaceVenue?: string;
      readonly expectedVenueGeneration?: { readonly venue: string; readonly generation: number };
    },
  ): readonly MarketTickerSnapshot[] {
    if (this.closed) {
      return [];
    }
    if (options?.expectedVenueGeneration) {
      const { venue, generation } = options.expectedVenueGeneration;
      if (this.marketTickerGenerationByVenue.get(venue) !== generation) {
        return [];
      }
    }
    const valid: MarketTickerSnapshot[] = [];
    const seenIds = new Set<string>();
    const maxAgeMs = 10 * 60_000;
    const nowTs = this.now();
    for (const raw of rawBatch) {
      const parsed = MarketTickerSnapshotSchema.safeParse(raw);
      if (!parsed.success) continue;
      if (nowTs - parsed.data.tsEvent > maxAgeMs) continue;
      this.latestMarketTickersByInstrument.set(parsed.data.instrumentId, parsed.data);
      seenIds.add(parsed.data.instrumentId);
      valid.push(parsed.data);
    }
    if (options?.replaceVenue) {
      const targetVenue = options.replaceVenue.trim().toLowerCase();
      for (const [id, snap] of this.latestMarketTickersByInstrument.entries()) {
        if (snap.venue.toLowerCase() === targetVenue && !seenIds.has(id)) {
          this.latestMarketTickersByInstrument.delete(id);
        }
      }
    }
    if (valid.length === 0) {
      return [];
    }
    valid.sort((a, b) => a.instrumentId.localeCompare(b.instrumentId));
    for (const listener of this.marketTickerListeners) {
      try {
        listener(valid);
      } catch {
        // Isolate listener failures from L0 broadcast ingestion
      }
    }
    return valid;
  }

  private ensureMarketTickerSupervisor(venue: string): void {
    if (this.closed || this.marketTickerSupervisors.has(venue)) {
      return;
    }
    const ac = new AbortController();
    const generation = (this.marketTickerGenerationByVenue.get(venue) ?? 0) + 1;
    this.marketTickerGenerationByVenue.set(venue, generation);
    const done = (async () => {
      let attempt = 0;
      const runWarmFetch = async (): Promise<void> => {
        if (!this.feed.fetchMarketTickerSnapshots || ac.signal.aborted || this.closed) {
          return;
        }
        try {
          const initial = await this.feed.fetchMarketTickerSnapshots(venue, ac.signal);
          this.applyMarketTickerBatch(initial, {
            replaceVenue: venue,
            expectedVenueGeneration: { venue, generation },
          });
        } catch (err) {
          if (isExchangeAccessBlockedError(err) || ac.signal.aborted || this.closed) {
            return;
          }
          const retryUntil = extractRetryUntilTsFromError(err, this.now());
          if (retryUntil !== null) {
            await sleepWithAbort(Math.max(100, retryUntil - this.now()), ac.signal);
          }
        }
      };

      await runWarmFetch();
      if (!this.feed.streamMarketTickers) {
        return;
      }

      while (!ac.signal.aborted && !this.closed) {
        let attemptError: unknown = null;
        let yieldedAny = false;
        try {
          for await (const batch of this.feed.streamMarketTickers(venue, ac.signal)) {
            if (ac.signal.aborted || this.closed) {
              break;
            }
            yieldedAny = true;
            attempt = 0;
            this.applyMarketTickerBatch(batch, {
              expectedVenueGeneration: { venue, generation },
            });
            this.health.recordComponentCheck({
              componentId: `feed:${venue}:market_tickers`,
              sourceLayer: "data-foundation",
              status: "pass",
              venue,
              streamKey: `market_tickers:${venue}`,
              checkedTs: this.now(),
            });
          }
        } catch (err) {
          attemptError = err;
          this.health.recordComponentCheck({
            componentId: `feed:${venue}:market_tickers`,
            sourceLayer: "data-foundation",
            status: "warn",
            venue,
            streamKey: `market_tickers:${venue}`,
            checkedTs: this.now(),
            message: err instanceof Error ? err.message : String(err),
            details: { advisory: true },
          });
        }
        if (ac.signal.aborted || this.closed) {
          break;
        }
        if (attemptError !== null && isExchangeAccessBlockedError(attemptError)) {
          break;
        }
        const retryUntil =
          attemptError !== null
            ? extractRetryUntilTsFromError(attemptError, this.now())
            : null;
        if (retryUntil !== null) {
          await sleepWithAbort(Math.max(100, retryUntil - this.now()), ac.signal);
          continue;
        }
        attempt += 1;
        const backoffMs =
          attemptError === null && yieldedAny
            ? Math.min(50, this.initialBackoffMs)
            : Math.min(this.maxBackoffMs, this.initialBackoffMs * (1 << Math.min(attempt - 1, 6)));
        await sleepWithAbort(backoffMs, ac.signal);
      }
    })();

    this.marketTickerSupervisors.set(venue, { abortController: ac, done });
  }

  async *subscribeMarketTickers(
    venues: readonly string[] = [BINANCE_VENUE, OKX_VENUE],
    signal?: { readonly aborted: boolean },
  ): AsyncIterable<readonly MarketTickerSnapshot[]> {
    this.assertOpen();
    const normalizedVenues = Array.from(
      new Set(venues.map((v) => v.trim().toLowerCase()).filter((v) => v.length > 0)),
    );
    if (normalizedVenues.length === 0 || signal?.aborted) {
      return;
    }
    const want = new Set(normalizedVenues);
    for (const venue of normalizedVenues) {
      this.marketTickerRefCountByVenue.set(
        venue,
        (this.marketTickerRefCountByVenue.get(venue) ?? 0) + 1,
      );
      this.ensureMarketTickerSupervisor(venue);
    }

    // Hub batches can contain independent deltas. Bound pending work to one
    // complete row per instrument, including corrections at the same timestamp.
    const pendingByVenue = new Map<string, Map<string, MarketTickerSnapshot>>();
    const enqueue = (batch: readonly MarketTickerSnapshot[]): void => {
      for (const snap of batch) {
        const venue = snap.venue.toLowerCase();
        if (!want.has(venue)) continue;
        let pending = pendingByVenue.get(venue);
        if (!pending) {
          pending = new Map();
          pendingByVenue.set(venue, pending);
        }
        pending.set(snap.instrumentId, snap);
      }
    };
    enqueue(this.getLatestMarketTickers());

    let notify: (() => void) | null = null;
    const wake = () => {
      const fn = notify;
      notify = null;
      fn?.();
    };
    const abortSignal =
      signal && typeof (signal as AbortSignal).addEventListener === "function"
        ? (signal as AbortSignal)
        : undefined;
    abortSignal?.addEventListener("abort", wake, { once: true });
    this.closeAbortController.signal.addEventListener("abort", wake, { once: true });

    const unsub = this.onMarketTickersUpdated((batch) => {
      enqueue(batch);
      if (pendingByVenue.size > 0) wake();
    });

    try {
      while (!signal?.aborted && !this.closed) {
        while (pendingByVenue.size > 0) {
          const firstEntry = pendingByVenue.entries().next().value;
          if (!firstEntry) break;
          pendingByVenue.delete(firstEntry[0]);
          yield Array.from(firstEntry[1].values());
          if (signal?.aborted || this.closed) {
            return;
          }
        }
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      unsub();
      abortSignal?.removeEventListener("abort", wake);
      this.closeAbortController.signal.removeEventListener("abort", wake);
      for (const venue of normalizedVenues) {
        const nextCount = Math.max(0, (this.marketTickerRefCountByVenue.get(venue) ?? 1) - 1);
        if (nextCount === 0) {
          this.marketTickerRefCountByVenue.delete(venue);
          this.marketTickerGenerationByVenue.set(
            venue,
            (this.marketTickerGenerationByVenue.get(venue) ?? 0) + 1,
          );
          const sup = this.marketTickerSupervisors.get(venue);
          if (sup) {
            sup.abortController.abort();
            this.marketTickerSupervisors.delete(venue);
          }
          for (const [id, snap] of this.latestMarketTickersByInstrument.entries()) {
            if (snap.venue.toLowerCase() === venue) {
              this.latestMarketTickersByInstrument.delete(id);
            }
          }
        } else {
          this.marketTickerRefCountByVenue.set(venue, nextCount);
        }
      }
    }
  }

  onBarsBackfilled(listener: (event: BarsBackfilledNotification) => void): () => void {
    this.barsBackfilledListeners.add(listener);
    return () => {
      this.barsBackfilledListeners.delete(listener);
    };
  }

  private emitBarsBackfilled(event: BarsBackfilledNotification): void {
    if (event.bars.length === 0 || this.closed) {
      return;
    }
    for (const listener of this.barsBackfilledListeners) {
      listener(event);
    }
  }

  onDerivativesBackfilled(
    listener: (event: DerivativesBackfilledNotification) => void,
  ): () => void {
    this.derivativesBackfilledListeners.add(listener);
    return () => {
      this.derivativesBackfilledListeners.delete(listener);
    };
  }

  private emitDerivativesBackfilled(event: DerivativesBackfilledNotification): void {
    if (event.derivatives.length === 0 || this.closed) {
      return;
    }
    for (const listener of this.derivativesBackfilledListeners) {
      listener(event);
    }
  }

  onDownloadJobUpdated(listener: (job: DownloadJob) => void): () => void {
    this.downloadListeners.add(listener);
    return () => {
      this.downloadListeners.delete(listener);
    };
  }

  async enqueueDownloadJob(input: CreateDownloadJobInput): Promise<DownloadJob> {
    this.assertWritable("enqueueDownloadJob");
    const parsed = CreateDownloadJobInputSchema.parse(input);
    const instrument = this.resolveOrDiscoverInstrument(parsed.instrumentId);
    await this.promoteToArchivedDataset(instrument.instrumentId, "download_job");
    return this.downloadManager.enqueue({
      ...parsed,
      instrumentId: instrument.instrumentId,
    });
  }

  listDownloadJobs(): readonly DownloadJob[] {
    return this.downloadManager.listJobs();
  }

  async controlDownloadJob(
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<DownloadJob | null> {
    this.assertWritable("controlDownloadJob");
    return this.downloadManager.control(jobId, action);
  }

  waitForDownloadsIdle(): Promise<void> {
    return this.downloadManager.waitForIdle();
  }

  private tryResolveInstrument(instrumentId: string): Instrument | null {
    const existing = this.instruments.get(instrumentId);
    if (existing) {
      return existing;
    }
    return (
      BINANCE_EXCHANGE_MARKETS.find((m) => m.instrumentId === instrumentId) ??
      OKX_EXCHANGE_MARKETS.find((m) => m.instrumentId === instrumentId) ??
      null
    );
  }

  private computeGapBridgeBounds(
    gapStart: number,
    targetTs: number,
    timeframe: Timeframe,
  ): {
    readonly clampedStart: number;
    readonly bridgeJobRange: { readonly startTs: number; readonly endTs: number } | null;
  } {
    const tfMs = timeframeToMs(timeframe);
    const rawWindowStart = targetTs - (this.maxGapBars - 1) * tfMs;
    let maxWindowStart: number;
    if (timeframe === "1M") {
      maxWindowStart = rawWindowStart;
    } else {
      const offsetBars = Math.ceil((rawWindowStart - gapStart) / tfMs);
      maxWindowStart = gapStart + offsetBars * tfMs;
    }
    if (gapStart < maxWindowStart) {
      const bridgeEndTs =
        maxWindowStart - tfMs >= gapStart ? maxWindowStart - tfMs : maxWindowStart - 1;
      return {
        clampedStart: maxWindowStart,
        bridgeJobRange: { startTs: gapStart, endTs: bridgeEndTs },
      };
    }
    return {
      clampedStart: gapStart,
      bridgeJobRange: null,
    };
  }

  private async enqueueGapBridgeJob(
    instrument: Instrument,
    timeframe: Timeframe,
    startTs: number,
    endTs: number,
  ): Promise<void> {
    if (this.closed || endTs < startTs) {
      return;
    }
    try {
      await this.downloadManager.enqueue({
        instrumentId: instrument.instrumentId,
        timeframes: [timeframe],
        includeDerivatives: instrument.contractType === "perpetual",
        rangePreset: "incremental",
        startTs,
        endTs,
        source: "SCRIPT",
      });
    } catch {
      // Non-fatal: background gap-bridge enqueue failure must not break foreground query/stream
    }
  }

  private computePartitionsFingerprint(partitions: readonly ColdPartitionEntry[]): string {
    const ids = partitions.map((p) => p.partitionId).sort().join("\n");
    return createHash("sha256").update(ids).digest("hex");
  }

  private async getOrComputeColdCoverage<T>(
    cacheKey: string,
    fingerprint: string,
    computeFn: () => Promise<T>,
  ): Promise<T> {
    const mem = this.coldCoverageMemCache.get(cacheKey);
    if (mem && mem.fingerprint === fingerprint) {
      return mem.payload as T;
    }
    const persisted = this.manifestStore.getColdCoverageCache(cacheKey, fingerprint);
    if (persisted !== null) {
      try {
        const parsed = JSON.parse(persisted) as T;
        this.coldCoverageMemCache.set(cacheKey, { fingerprint, payload: parsed });
        return parsed;
      } catch {
        // Fall through to recompute on corrupt cache payload
      }
    }
    const computed = await computeFn();
    this.coldCoverageMemCache.set(cacheKey, { fingerprint, payload: computed });
    if (!this.readOnly) {
      this.manifestStore.setColdCoverageCache(
        cacheKey,
        fingerprint,
        JSON.stringify(computed),
        this.now(),
      );
    }
    return computed;
  }

  private async summarizeBarTimeframeCached(
    instrumentId: string,
    tf: Timeframe,
    barPartitions: readonly ColdPartitionEntry[],
    hotTsEvents: readonly number[],
  ): Promise<{
    readonly earliestBarTs: number;
    readonly latestBarTs: number;
    readonly barCount: number;
    readonly gapWindows: readonly BarGapWindow[];
  } | null> {
    if (barPartitions.length === 0) {
      return this.coldStore.summarizeBarTimeframeCoverage(instrumentId, tf, [], hotTsEvents);
    }
    const fp = this.computePartitionsFingerprint(barPartitions);
    const coldSummary = await this.getOrComputeColdCoverage(`bars:${instrumentId}:${tf}`, fp, () =>
      this.coldStore.summarizeBarTimeframeCoverage(instrumentId, tf, barPartitions, []),
    );
    if (hotTsEvents.length === 0) {
      return coldSummary;
    }
    if (!coldSummary) {
      return this.coldStore.summarizeBarTimeframeCoverage(instrumentId, tf, [], hotTsEvents);
    }
    if (tf !== "1M" && hotTsEvents[0]! > coldSummary.latestBarTs) {
      const tfMs = timeframeToMs(tf);
      const gapWindows: BarGapWindow[] = [...coldSummary.gapWindows];
      let prev = coldSummary.latestBarTs;
      for (const ts of hotTsEvents) {
        if (ts > prev + tfMs) {
          gapWindows.push({
            startTs: prev + tfMs,
            endTs: Math.max(prev + tfMs, ts - tfMs),
          });
        }
        prev = ts;
      }
      return {
        earliestBarTs: coldSummary.earliestBarTs,
        latestBarTs: prev,
        barCount: coldSummary.barCount + hotTsEvents.length,
        gapWindows,
      };
    }
    return this.coldStore.summarizeBarTimeframeCoverage(instrumentId, tf, barPartitions, hotTsEvents);
  }

  private async listDerivativeCoverageStatsCached(
    instrumentId: string,
    derivPartitions: readonly ColdPartitionEntry[],
    hotPairs: ReadonlyArray<{
      readonly kind: DerivativeKind;
      readonly granularity?: string;
      readonly tsEvent: number;
    }>,
  ): Promise<
    ReadonlyMap<
      DerivativeKind,
      {
        readonly earliestTs: number;
        readonly latestTs: number;
        readonly recordCount: number;
        readonly granularities: readonly string[];
      }
    >
  > {
    if (derivPartitions.length === 0) {
      return this.coldStore.listDerivativeCoverageStatsByKind(instrumentId, [], hotPairs);
    }

    const partsBySubKey = new Map<string, ColdPartitionEntry[]>();
    for (const part of derivPartitions) {
      let list = partsBySubKey.get(part.subKey);
      if (!list) {
        list = [];
        partsBySubKey.set(part.subKey, list);
      }
      list.push(part);
    }

    type HotPair = (typeof hotPairs)[number];
    const hotBySubKey = new Map<string, HotPair[]>();
    for (const pair of hotPairs) {
      const exactSubKey =
        pair.granularity && pair.granularity !== "settlement"
          ? `${pair.kind}__${pair.granularity}`
          : pair.kind;
      const targetSubKey = partsBySubKey.has(exactSubKey)
        ? exactSubKey
        : partsBySubKey.has(pair.kind)
          ? pair.kind
          : exactSubKey;
      let list = hotBySubKey.get(targetSubKey);
      if (!list) {
        list = [];
        hotBySubKey.set(targetSubKey, list);
      }
      list.push(pair);
    }

    const tfOrder = new Map<string, number>(TIMEFRAMES.map((tf, idx) => [tf, idx]));
    const sortGrans = (grans: Iterable<string>): readonly string[] =>
      Array.from(new Set(grans))
        .filter((g) => g.length > 0)
        .sort((a, b) => {
          if (a === b) return 0;
          if (a === "settlement") return -1;
          if (b === "settlement") return 1;
          const ia = tfOrder.get(a);
          const ib = tfOrder.get(b);
          if (ia !== undefined && ib !== undefined) return ia - ib;
          if (ia !== undefined) return -1;
          if (ib !== undefined) return 1;
          return a.localeCompare(b);
        });

    const accByKind = new Map<
      DerivativeKind,
      {
        earliestTs: number;
        latestTs: number;
        recordCount: number;
        readonly granularities: Set<string>;
      }
    >();
    const mergeKindStat = (
      kind: DerivativeKind,
      gran: string,
      minTs: number,
      maxTs: number,
      cnt: number,
    ): void => {
      if (cnt <= 0) return;
      let acc = accByKind.get(kind);
      if (!acc) {
        acc = {
          earliestTs: minTs,
          latestTs: maxTs,
          recordCount: cnt,
          granularities: new Set<string>(),
        };
        accByKind.set(kind, acc);
      } else {
        if (minTs < acc.earliestTs) acc.earliestTs = minTs;
        if (maxTs > acc.latestTs) acc.latestTs = maxTs;
        acc.recordCount += cnt;
      }
      if (gran.length > 0) {
        acc.granularities.add(gran);
      }
    };

    const allSubKeys = Array.from(
      new Set<string>([...partsBySubKey.keys(), ...hotBySubKey.keys()]),
    );

    for (const subKey of allSubKeys) {
      const subParts = partsBySubKey.get(subKey) ?? [];
      const subHot = hotBySubKey.get(subKey) ?? [];

      if (subParts.length === 0) {
        const hotOnly = await this.coldStore.listDerivativeCoverageStatsByKind(
          instrumentId,
          [],
          subHot,
        );
        for (const [kind, stat] of hotOnly) {
          if (stat.granularities.length === 0) {
            mergeKindStat(kind, "", stat.earliestTs, stat.latestTs, stat.recordCount);
          } else {
            // Preserve exact per-granularity counts when multiple exist in hot
            const sepIdx = subKey.indexOf("__");
            if (sepIdx > 0) {
              mergeKindStat(
                kind,
                subKey.slice(sepIdx + 2),
                stat.earliestTs,
                stat.latestTs,
                stat.recordCount,
              );
            } else {
              mergeKindStat(kind, "", stat.earliestTs, stat.latestTs, stat.recordCount);
              for (const g of stat.granularities) {
                accByKind.get(kind)?.granularities.add(g);
              }
            }
          }
        }
        continue;
      }

      const fp = this.computePartitionsFingerprint(subParts);
      const coldEntries = await this.getOrComputeColdCoverage<
        readonly ColdDerivativeSubKeyStatEntry[]
      >(`deriv:${instrumentId}:${subKey}`, fp, () =>
        this.coldStore.summarizeColdDerivativeSubKeyStats(instrumentId, subKey, subParts),
      );

      if (subHot.length === 0) {
        for (const entry of coldEntries) {
          mergeKindStat(
            entry.kind,
            entry.gran,
            entry.earliestTs,
            entry.latestTs,
            entry.recordCount,
          );
        }
        continue;
      }

      let maxColdLatestTs = Number.NEGATIVE_INFINITY;
      for (const entry of coldEntries) {
        if (entry.latestTs > maxColdLatestTs) {
          maxColdLatestTs = entry.latestTs;
        }
      }
      const allHotStrictlyNewer = subHot.every((pair) => pair.tsEvent > maxColdLatestTs);
      if (allHotStrictlyNewer) {
        for (const entry of coldEntries) {
          mergeKindStat(
            entry.kind,
            entry.gran,
            entry.earliestTs,
            entry.latestTs,
            entry.recordCount,
          );
        }
        const seenByKindGran = new Map<string, Set<number>>();
        const boundsByKindGran = new Map<
          string,
          { kind: DerivativeKind; gran: string; minTs: number; maxTs: number }
        >();
        for (const pair of subHot) {
          const gran = pair.granularity ?? "";
          const mapKey = `${pair.kind}|${gran}`;
          let set = seenByKindGran.get(mapKey);
          if (!set) {
            set = new Set<number>();
            seenByKindGran.set(mapKey, set);
          }
          set.add(pair.tsEvent);
          const cur = boundsByKindGran.get(mapKey);
          if (!cur) {
            boundsByKindGran.set(mapKey, {
              kind: pair.kind,
              gran,
              minTs: pair.tsEvent,
              maxTs: pair.tsEvent,
            });
          } else {
            if (pair.tsEvent < cur.minTs) cur.minTs = pair.tsEvent;
            if (pair.tsEvent > cur.maxTs) cur.maxTs = pair.tsEvent;
          }
        }
        for (const [mapKey, set] of seenByKindGran) {
          const b = boundsByKindGran.get(mapKey)!;
          mergeKindStat(b.kind, b.gran, b.minTs, b.maxTs, set.size);
        }
      } else {
        const mergedSub = await this.coldStore.listDerivativeCoverageStatsByKind(
          instrumentId,
          subParts,
          subHot,
        );
        for (const [kind, stat] of mergedSub) {
          mergeKindStat(kind, "", stat.earliestTs, stat.latestTs, stat.recordCount);
          for (const g of stat.granularities) {
            accByKind.get(kind)?.granularities.add(g);
          }
        }
      }
    }

    const out = new Map<
      DerivativeKind,
      {
        readonly earliestTs: number;
        readonly latestTs: number;
        readonly recordCount: number;
        readonly granularities: readonly string[];
      }
    >();
    for (const [kind, acc] of accByKind) {
      out.set(kind, {
        earliestTs: acc.earliestTs,
        latestTs: acc.latestTs,
        recordCount: acc.recordCount,
        granularities: sortGrans(acc.granularities),
      });
    }
    return out;
  }

  async listLocalDatasets(): Promise<readonly LocalDatasetSummary[]> {
    this.assertOpen();
    const nowTs = this.now();
    const idSet = new Set<string>([
      ...this.manifestStore.listStoredInstrumentIds(),
      ...this.hotStore.listStoredInstrumentIds(),
    ]);
    const instrumentIds = Array.from(idSet).sort((a, b) => a.localeCompare(b));
    const datasets: LocalDatasetSummary[] = [];

    const minDefined = (a: number | undefined, b: number | undefined): number | undefined => {
      if (a === undefined) return b;
      if (b === undefined) return a;
      return Math.min(a, b);
    };
    const maxDefined = (a: number | undefined, b: number | undefined): number | undefined => {
      if (a === undefined) return b;
      if (b === undefined) return a;
      return Math.max(a, b);
    };

    for (const instrumentId of instrumentIds) {
      const instrument = this.tryResolveInstrument(instrumentId);
      if (!instrument) {
        continue;
      }

      const tfSet = new Set<Timeframe>([
        ...this.manifestStore.listBarTimeframesForInstrument(instrumentId),
        ...this.hotStore.listBarTimeframesForInstrument(instrumentId),
      ]);
      const orderedTfs = TIMEFRAMES.filter((tf) => tfSet.has(tf));
      const timeframeSummaries: TimeframeCoverageSummary[] = [];

      for (const tf of orderedTfs) {
        const barPartitions = this.manifestStore.listActivePartitions({
          dataKind: "bars",
          instrumentId,
          subKey: tf,
        });
        const hotTsEvents = this.hotStore.readBarTsEvents(instrumentId, tf);
        const tfCov = await this.summarizeBarTimeframeCached(
          instrumentId,
          tf,
          barPartitions,
          hotTsEvents,
        );
        if (!tfCov) {
          continue;
        }
        const verifiedCoverage = this.manifestStore.getBarCoverage(instrumentId, tf);
        const gapWindows = subtractVerifiedGapWindows(
          tfCov.gapWindows,
          verifiedCoverage,
          tf,
        );
        timeframeSummaries.push({
          timeframe: tf,
          earliestBarTs: tfCov.earliestBarTs,
          latestBarTs: tfCov.latestBarTs,
          barCount: tfCov.barCount,
          gapWindows,
          missingTailBars: this.countMissingClosedTailBars(tfCov.latestBarTs, tf, nowTs),
        });
      }

      const coldCoverage = this.manifestStore.getCoverageSummary(instrumentId);
      const derivPartitions = this.manifestStore.listActivePartitions({
        dataKind: "derivatives",
        instrumentId,
      });
      const derivStatsByKind =
        derivPartitions.length === 0
          ? this.hotStore.getHotDerivativeStatsByKind(instrumentId)
          : await this.listDerivativeCoverageStatsCached(
              instrumentId,
              derivPartitions,
              this.hotStore.readDerivativeKindTsEvents(instrumentId),
            );

      const hotDerivBounds = this.hotStore.getDerivativeTsBounds(instrumentId);
      let earliestDerivativeTs = minDefined(
        coldCoverage.earliestDerivativeTs,
        hotDerivBounds.earliestDerivativeTs,
      );
      let latestDerivativeTs = maxDefined(
        coldCoverage.latestDerivativeTs,
        hotDerivBounds.latestDerivativeTs,
      );
      for (const stats of derivStatsByKind.values()) {
        earliestDerivativeTs = minDefined(earliestDerivativeTs, stats.earliestTs);
        latestDerivativeTs = maxDefined(latestDerivativeTs, stats.latestTs);
      }
      const hasDerivatives = earliestDerivativeTs !== undefined;

      const venueCap = getVenueCapability(instrument.venue);
      const derivativeCoverages: DerivativeCoverageSummary[] =
        instrument.contractType === "perpetual" || instrument.contractType === "futures"
          ? DERIVATIVE_KINDS.map((kind) => {
              const capRule = venueCap?.derivatives.find((d) => d.kind === kind);
              const stats = derivStatsByKind.get(kind);
              const availability =
                stats && stats.recordCount > 0
                  ? ("AVAILABLE" as const)
                  : capRule && (!capRule.downloadable || capRule.tier === "UNAVAILABLE")
                    ? ("VENUE_UNAVAILABLE" as const)
                    : ("MISSING" as const);
              return {
                kind,
                ...(stats ? { earliestTs: stats.earliestTs, latestTs: stats.latestTs } : {}),
                recordCount: stats?.recordCount ?? 0,
                availability,
                ...(stats && stats.granularities.length > 0
                  ? { granularities: [...stats.granularities] }
                  : {}),
                ...(capRule ? { venueTier: capRule.tier } : {}),
                ...(capRule?.earliestHistoryTs !== undefined
                  ? { venueEarliestHistoryTs: capRule.earliestHistoryTs }
                  : {}),
                ...(capRule?.maxLookbackDays !== undefined
                  ? { venueMaxLookbackDays: capRule.maxLookbackDays }
                  : {}),
              };
            })
          : [];

      let bytesOnDisk = coldCoverage.knownBytesOnDisk;
      const sizeBackfills: Array<{ readonly partitionId: string; readonly fileSizeBytes: number }> = [];
      for (const item of coldCoverage.unknownSizeFiles) {
        const absPath = resolvePathInsideRoot(this.dataDir, item.filePath);
        if (existsSync(absPath)) {
          const size = statSync(absPath).size;
          bytesOnDisk += size;
          sizeBackfills.push({ partitionId: item.partitionId, fileSizeBytes: size });
        }
      }
      if (!this.readOnly && sizeBackfills.length > 0) {
        this.manifestStore.backfillPartitionFileSizes(sizeBackfills);
      }

      const pendingDerivWindows = this.computePendingDerivativeSyncWindows({
        instrument,
        timeframes: timeframeSummaries,
        hasDerivatives,
        earliestDerivativeTs,
        latestDerivativeTs,
        endTs: nowTs,
      });
      const hasPendingSync =
        timeframeSummaries.some((tf) => (tf.missingTailBars ?? 0) > 0) ||
        pendingDerivWindows.length > 0;

      datasets.push({
        instrumentId: instrument.instrumentId,
        venue: instrument.venue,
        contractType: instrument.contractType,
        timeframes: timeframeSummaries,
        hasDerivatives,
        ...(earliestDerivativeTs !== undefined ? { earliestDerivativeTs } : {}),
        ...(latestDerivativeTs !== undefined ? { latestDerivativeTs } : {}),
        derivativeCoverages,
        bytesOnDisk,
        hasGaps: timeframeSummaries.some((tf) => tf.gapWindows.length > 0),
        hasPendingSync,
      });
    }

    return datasets;
  }

  async getLocalTimeframeCoverage(
    instrumentId: string,
    timeframe: Timeframe,
  ): Promise<LocalTimeframeCoverage> {
    this.assertOpen();
    const instrument = this.tryResolveInstrument(instrumentId);
    const venueEarliestBarTs = instrument
      ? getVenueEarliestBarHistoryTs(instrument.venue, instrument.contractType)
      : undefined;
    const isArchived = this.isArchivedInstrument(instrumentId);
    const streamKey = `${instrumentId}|${timeframe}`;
    const sessionIntervals = this.sessionHistoryCoverage.get(streamKey) ?? [];

    if (isArchived) {
      const barPartitions = this.manifestStore.listActivePartitions({
        dataKind: "bars",
        instrumentId,
        subKey: timeframe,
      });
      const hotTsEvents = this.hotStore.readBarTsEvents(instrumentId, timeframe);
      const tfCov = await this.summarizeBarTimeframeCached(
        instrumentId,
        timeframe,
        barPartitions,
        hotTsEvents,
      );
      if (!tfCov) {
        const mergedSession = mergeCoverageIntervals(sessionIntervals);
        return {
          instrumentId,
          timeframe,
          isArchived: true,
          earliestBarTs: mergedSession[0]?.startTs ?? null,
          latestBarTs:
            mergedSession.length > 0
              ? alignBarOpenFloor(mergedSession[mergedSession.length - 1]!.endTs - 1, timeframe)
              : null,
          barCount: 0,
          coveredIntervals: mergedSession,
          gapWindows: [],
          ...(venueEarliestBarTs !== undefined ? { venueEarliestBarTs } : {}),
        };
      }
      const verifiedCoverage = this.manifestStore.getBarCoverage(instrumentId, timeframe);
      const gapWindows = subtractVerifiedGapWindows(
        tfCov.gapWindows,
        verifiedCoverage,
        timeframe,
      );
      const gapIntervals = gapWindows.map((g) => ({
        startTs: g.startTs,
        endTs: barCloseTs(g.endTs, timeframe),
      }));
      const fullSpan = {
        startTs: tfCov.earliestBarTs,
        endTs: barCloseTs(tfCov.latestBarTs, timeframe),
      };
      const archiveIntervals = subtractCoverageIntervals(fullSpan, gapIntervals);
      const coveredIntervals = mergeCoverageIntervals([...archiveIntervals, ...sessionIntervals]);
      return {
        instrumentId,
        timeframe,
        isArchived: true,
        earliestBarTs: tfCov.earliestBarTs,
        latestBarTs: tfCov.latestBarTs,
        barCount: tfCov.barCount,
        coveredIntervals,
        gapWindows,
        ...(venueEarliestBarTs !== undefined ? { venueEarliestBarTs } : {}),
      };
    }

    const viewingRows = this.viewingCache.readBarsForQuery(
      instrumentId,
      timeframe,
      Number.MAX_SAFE_INTEGER,
    );
    const sessionRows = this.getSessionHistoryHotRows(
      instrumentId,
      timeframe,
      Number.MAX_SAFE_INTEGER,
    );
    const byTs = new Map<number, BarRecord>();
    for (const row of [...viewingRows, ...sessionRows]) {
      if (row.bar.isClosed) {
        byTs.set(row.bar.tsEvent, row.bar);
      }
    }
    const closedBars = Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
    const barIntervals = deriveCoverageFromBars(closedBars);
    const viewingIntervals = this.viewingCache.getBarCoverage(instrumentId, timeframe);
    const coveredIntervals = mergeCoverageIntervals([
      ...barIntervals,
      ...viewingIntervals,
      ...sessionIntervals,
    ]);
    const gapWindows = findBarGaps(closedBars).map((g) => ({
      startTs: g.startTs,
      endTs: Math.max(g.startTs, alignBarOpenFloor(g.endTs - 1, timeframe)),
    }));
    return {
      instrumentId,
      timeframe,
      isArchived: false,
      earliestBarTs: closedBars[0]?.tsEvent ?? null,
      latestBarTs: closedBars.length > 0 ? closedBars[closedBars.length - 1]!.tsEvent : null,
      barCount: closedBars.length,
      coveredIntervals,
      gapWindows,
      ...(venueEarliestBarTs !== undefined ? { venueEarliestBarTs } : {}),
    };
  }

  private countMissingClosedTailBars(
    latestBarTs: number,
    timeframe: Timeframe,
    endTs: number,
  ): number {
    if (timeframe === "1M") {
      let cursor = barCloseTs(latestBarTs, "1M");
      let count = 0;
      while (barCloseTs(cursor, "1M") <= endTs) {
        count += 1;
        cursor = barCloseTs(cursor, "1M");
      }
      return count;
    }
    const tfMs = timeframeToMs(timeframe);
    const steps = Math.floor((endTs - latestBarTs) / tfMs) - 1;
    return steps > 0 ? steps : 0;
  }

  private computeLastClosedOpenTs(
    latestBarTs: number,
    timeframe: Timeframe,
    endTs: number,
  ): number | null {
    if (timeframe === "1M") {
      let cursor = barCloseTs(latestBarTs, "1M");
      let lastClosed: number | null = null;
      while (barCloseTs(cursor, "1M") <= endTs) {
        lastClosed = cursor;
        cursor = barCloseTs(cursor, "1M");
      }
      return lastClosed;
    }
    const tfMs = timeframeToMs(timeframe);
    const steps = Math.floor((endTs - latestBarTs) / tfMs) - 1;
    if (steps < 1) {
      return null;
    }
    return latestBarTs + steps * tfMs;
  }

  private computePendingDerivativeSyncWindows(params: {
    readonly instrument: Instrument;
    readonly timeframes: readonly TimeframeCoverageSummary[];
    readonly hasDerivatives: boolean;
    readonly earliestDerivativeTs?: number;
    readonly latestDerivativeTs?: number;
    readonly endTs: number;
    readonly maxQueuedEndTs?: number;
  }): Array<{ readonly startTs: number; readonly endTs: number }> {
    const {
      instrument,
      timeframes,
      hasDerivatives,
      earliestDerivativeTs,
      latestDerivativeTs,
      endTs,
      maxQueuedEndTs,
    } = params;
    if (instrument.contractType !== "perpetual" || timeframes.length === 0) {
      return [];
    }

    const minEarliestBarTs = Math.min(...timeframes.map((t) => t.earliestBarTs));
    const maxLatestBarTs = Math.max(...timeframes.map((t) => t.latestBarTs));
    let effectiveMaxEndTs = maxQueuedEndTs ?? maxLatestBarTs;
    if (maxQueuedEndTs === undefined) {
      for (const tfSummary of timeframes) {
        const lastClosedOpenTs = this.computeLastClosedOpenTs(
          tfSummary.latestBarTs,
          tfSummary.timeframe,
          endTs,
        );
        if (lastClosedOpenTs !== null && lastClosedOpenTs > effectiveMaxEndTs) {
          effectiveMaxEndTs = lastClosedOpenTs;
        }
      }
    }
    const targetDerivEndTs = Math.min(endTs, Math.max(maxLatestBarTs, effectiveMaxEndTs));
    const derivGaps: Array<{ readonly startTs: number; readonly endTs: number }> = [];

    if (!hasDerivatives) {
      derivGaps.push({ startTs: minEarliestBarTs, endTs: targetDerivEndTs });
    } else {
      if (earliestDerivativeTs !== undefined && earliestDerivativeTs > minEarliestBarTs) {
        derivGaps.push({
          startTs: minEarliestBarTs,
          endTs: earliestDerivativeTs - 1,
        });
      }
      if (latestDerivativeTs !== undefined && latestDerivativeTs < targetDerivEndTs) {
        derivGaps.push({
          startTs: latestDerivativeTs + 1,
          endTs: targetDerivEndTs,
        });
      }
    }

    const pending: Array<{ readonly startTs: number; readonly endTs: number }> = [];
    for (const rawGap of derivGaps) {
      if (rawGap.endTs < rawGap.startTs) continue;
      const clippedWindow = getVenueDownloadableDerivativeWindow(
        instrument.venue,
        rawGap.startTs,
        rawGap.endTs,
        endTs,
      );
      if (!clippedWindow || clippedWindow.eligibleKinds.length === 0) {
        continue;
      }
      const gap = {
        startTs: clippedWindow.earliestTs,
        endTs: clippedWindow.latestTs,
      };
      if (
        this.downloadManager.hasCompletedDerivativeRange(
          instrument.instrumentId,
          gap.startTs,
          gap.endTs,
        )
      ) {
        continue;
      }
      pending.push(gap);
    }
    return pending;
  }

  async syncLocalDatasets(input?: SyncLocalDatasetsInput): Promise<IncrementalSyncResult> {
    this.assertWritable("syncLocalDatasets");
    const parsed = SyncLocalDatasetsInputSchema.parse(input ?? {});
    if (parsed.instrumentId !== undefined) {
      const targetInst = this.instruments.get(parsed.instrumentId);
      if (!targetInst) {
        throw new Error(`Unknown instrumentId: ${parsed.instrumentId}`);
      }
    }

    const endTs = parsed.endTs ?? this.now();
    const syncStartCompletionSeq = this.downloadManager.getCompletionSeq();
    const allDatasets = await this.listLocalDatasets();
    let targets: readonly LocalDatasetSummary[];
    if (parsed.instrumentId !== undefined) {
      const matched = allDatasets.find((d) => d.instrumentId === parsed.instrumentId);
      if (!matched) {
        return {
          enqueuedJobs: [],
          skippedUpToDate: [parsed.instrumentId],
        };
      }
      targets = [matched];
    } else {
      targets = allDatasets;
    }

    const jobsById = new Map<string, DownloadJob>();
    const skippedUpToDate: string[] = [];

    for (const ds of targets) {
      const instrument = this.resolveOrDiscoverInstrument(ds.instrumentId);
      const missingWindows: Array<{
        readonly timeframe: Timeframe;
        readonly startTs: number;
        readonly endTs: number;
      }> = [];

      for (const tfSummary of ds.timeframes) {
        for (const gap of tfSummary.gapWindows) {
          if (gap.startTs <= endTs) {
            missingWindows.push({
              timeframe: tfSummary.timeframe,
              startTs: gap.startTs,
              endTs: Math.min(gap.endTs, endTs),
            });
          }
        }
        const trailingStart = barCloseTs(tfSummary.latestBarTs, tfSummary.timeframe);
        const lastClosedOpenTs = this.computeLastClosedOpenTs(
          tfSummary.latestBarTs,
          tfSummary.timeframe,
          endTs,
        );
        if (lastClosedOpenTs !== null && lastClosedOpenTs >= trailingStart) {
          missingWindows.push({
            timeframe: tfSummary.timeframe,
            startTs: trailingStart,
            endTs: lastClosedOpenTs,
          });
        }
      }

      const grouped = new Map<
        string,
        { readonly startTs: number; readonly endTs: number; readonly timeframes: Timeframe[] }
      >();
      for (const win of missingWindows) {
        const gKey = `${win.startTs}|${win.endTs}`;
        let bucket = grouped.get(gKey);
        if (!bucket) {
          bucket = { startTs: win.startTs, endTs: win.endTs, timeframes: [] };
          grouped.set(gKey, bucket);
        }
        if (!bucket.timeframes.includes(win.timeframe)) {
          bucket.timeframes.push(win.timeframe);
        }
      }

      let enqueuedForDataset = false;
      for (const bucket of grouped.values()) {
        const job = await this.downloadManager.enqueue(
          {
            instrumentId: ds.instrumentId,
            timeframes: bucket.timeframes,
            includeDerivatives: false,
            rangePreset: "incremental",
            startTs: bucket.startTs,
            endTs: bucket.endTs,
          },
          { dedupCompletedAfterSeq: syncStartCompletionSeq },
        );
        jobsById.set(job.jobId, job);
        enqueuedForDataset = true;
      }

      if (instrument.contractType === "perpetual" && ds.timeframes.length > 0) {
        const maxLatestBarTs = Math.max(...ds.timeframes.map((t) => t.latestBarTs));
        let maxQueuedEndTs = maxLatestBarTs;
        for (const bucket of grouped.values()) {
          if (bucket.endTs > maxQueuedEndTs) {
            maxQueuedEndTs = bucket.endTs;
          }
        }
        const existingDerivGrans = new Set<string>();
        for (const cov of ds.derivativeCoverages ?? []) {
          for (const g of cov.granularities ?? []) {
            existingDerivGrans.add(g);
          }
        }
        if (existingDerivGrans.size > 0) {
          existingDerivGrans.add("settlement");
        }
        const syncDerivativeGranularities =
          existingDerivGrans.size > 0 ? Array.from(existingDerivGrans) : undefined;
        const pendingDerivWindows = this.computePendingDerivativeSyncWindows({
          instrument,
          timeframes: ds.timeframes,
          hasDerivatives: ds.hasDerivatives,
          earliestDerivativeTs: ds.earliestDerivativeTs,
          latestDerivativeTs: ds.latestDerivativeTs,
          endTs,
          maxQueuedEndTs,
        });

        for (const gap of pendingDerivWindows) {
          const derivJob = await this.downloadManager.enqueue(
            {
              instrumentId: ds.instrumentId,
              timeframes: ds.timeframes.map((t) => t.timeframe),
              includeDerivatives: true,
              ...(syncDerivativeGranularities
                ? { derivativeGranularities: syncDerivativeGranularities }
                : {}),
              rangePreset: "incremental",
              startTs: gap.startTs,
              endTs: gap.endTs,
            },
            { skipBars: true, dedupCompletedAfterSeq: syncStartCompletionSeq },
          );
          jobsById.set(derivJob.jobId, derivJob);
          enqueuedForDataset = true;
        }
      }

      if (missingWindows.length === 0 && !enqueuedForDataset) {
        skippedUpToDate.push(ds.instrumentId);
      }
    }

    return {
      enqueuedJobs: Array.from(jobsById.values()),
      skippedUpToDate,
    };
  }

  private recordLatestDerivative(record: DerivativeRecord): void {
    let byKind = this.latestDerivativesByInstrument.get(record.instrumentId);
    if (!byKind) {
      byKind = new Map();
      this.latestDerivativesByInstrument.set(record.instrumentId, byKind);
    }
    const prev = byKind.get(record.kind);
    if (!prev || record.tsEvent >= prev.tsEvent) {
      byKind.set(record.kind, record);
    }
  }

  getLatestDerivatives(
    instrumentId: string,
  ): Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>> {
    const map = this.latestDerivativesByInstrument.get(instrumentId);
    if (!map) {
      return {};
    }
    const out: Partial<Record<DerivativeKind, DerivativeRecord>> = {};
    for (const [k, v] of map) {
      out[k] = v;
    }
    return out;
  }

  listVenues(): readonly VenueDescriptor[] {
    return DEFAULT_VENUES;
  }

  listVenueCapabilities(): readonly VenueDataCapability[] {
    return listVenueCapabilities();
  }

  getVenueCapability(venue: string): VenueDataCapability | null {
    return getVenueCapability(venue);
  }

  async discoverVenueInstruments(
    venue: string,
    options: {
      readonly refreshFromExchange?: boolean;
      readonly search?: string;
      readonly contractType?: ContractType;
    } = {},
  ): Promise<readonly Instrument[]> {
    this.assertOpen();
    const venueEntry = DEFAULT_VENUES.find((v) => v.venue === venue);
    if (!venueEntry) {
      throw new Error(`Unknown venue: ${venue}`);
    }
    if (venueEntry.status !== "ACTIVE") {
      return [];
    }

    let discovered = this.discoveredByVenue.get(venue);
    const defaultFallback =
      venue === BINANCE_VENUE ? BINANCE_EXCHANGE_MARKETS : OKX_EXCHANGE_MARKETS;
    if (!discovered || options.refreshFromExchange) {
      if ((this.autoBackfillOnEmpty || options.refreshFromExchange) && this.feed.discoverInstruments) {
        try {
          const live = await this.feed.discoverInstruments(venue);
          discovered = live.length > 0 ? live : defaultFallback;
        } catch {
          discovered = defaultFallback;
        }
      } else {
        discovered = defaultFallback;
      }
      this.discoveredByVenue.set(venue, discovered);
    }

    const merged = new Map<string, Instrument>();
    for (const item of discovered) {
      merged.set(item.instrumentId, item);
    }
    let appendedLocal = false;
    for (const local of this.instruments.list({ venue })) {
      const discoveredMatch = merged.get(local.instrumentId);
      if (!discoveredMatch) {
        appendedLocal = true;
        merged.set(local.instrumentId, local);
      } else {
        merged.set(local.instrumentId, {
          ...discoveredMatch,
          ...local,
          minQty: local.minQty ?? discoveredMatch.minQty,
          maxQty: local.maxQty ?? discoveredMatch.maxQty,
          minNotional: local.minNotional ?? discoveredMatch.minNotional,
          maxLeverage: local.maxLeverage ?? discoveredMatch.maxLeverage,
          leverageBrackets: local.leverageBrackets ?? discoveredMatch.leverageBrackets,
          defaultMakerFeeRate:
            local.defaultMakerFeeRate ?? discoveredMatch.defaultMakerFeeRate,
          defaultTakerFeeRate:
            local.defaultTakerFeeRate ?? discoveredMatch.defaultTakerFeeRate,
          liquidationFeeRate: local.liquidationFeeRate ?? discoveredMatch.liquidationFeeRate,
          supportedPositionModes:
            local.supportedPositionModes ?? discoveredMatch.supportedPositionModes,
          supportedMarginModes:
            local.supportedMarginModes ?? discoveredMatch.supportedMarginModes,
        });
      }
    }

    const search = options.search?.trim().toLowerCase();
    let list = Array.from(merged.values());
    if (appendedLocal) {
      list.sort((a, b) => a.instrumentId.localeCompare(b.instrumentId));
    }
    if (options.contractType !== undefined) {
      list = list.filter((inst) => inst.contractType === options.contractType);
    }
    if (!search) {
      return list;
    }
    return list.filter(
      (inst) =>
        inst.instrumentId.toLowerCase().includes(search) ||
        inst.symbol.toLowerCase().includes(search) ||
        inst.baseAsset.toLowerCase().includes(search) ||
        inst.quoteAsset.toLowerCase().includes(search),
    );
  }

  registerInstrument(instrument: Instrument): Instrument {
    this.assertWritable("registerInstrument");
    return this.instruments.add(instrument);
  }

  private getOrCreateChannel(key: string): ChannelState {
    let channel = this.channels.get(key);
    if (!channel) {
      channel = {
        subscribers: new Set(),
        closeListeners: new Set(),
        abortController: new AbortController(),
        archivePersistRefCount: 0,
        preSubGapHealRefCount: 0,
        derivGapHealRefCount: 0,
        pumpStarted: false,
      };
      this.channels.set(key, channel);
    }
    return channel;
  }

  private broadcastTick(tick: MarketTickEvent, expectedChannel?: ChannelState): void {
    const key = `${tick.instrumentId}:${tick.timeframe}`;
    const channel = this.channels.get(key);
    if (!channel) {
      return;
    }
    if (
      expectedChannel &&
      (channel !== expectedChannel || expectedChannel.abortController.signal.aborted)
    ) {
      return;
    }
    channel.latestTick = tick;
    for (const listener of channel.subscribers) {
      listener(tick);
    }
  }

  async ingestTick(tick: MarketTickEvent): Promise<void> {
    this.assertWritable("ingestTick");
    const parsedBar = BarRecordSchema.parse(tick.bar);
    const instrument = this.instruments.get(parsedBar.instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${parsedBar.instrumentId}`);
    }
    const normalizedTick: MarketTickEvent = {
      instrumentId: tick.instrumentId,
      timeframe: tick.timeframe,
      tsEvent: tick.tsEvent,
      tsAvailable: tick.tsAvailable,
      bar: parsedBar,
      isBarClosed: tick.isBarClosed,
    };
    if (!this.integrityGuard.validateBarTick(normalizedTick, instrument)) {
      return;
    }

    if (normalizedTick.isBarClosed && parsedBar.isClosed) {
      await this.promoteToArchivedDataset(parsedBar.instrumentId, "manual_ingest");
      await this.persistClosedBarForTier(parsedBar, "hot");
    }
    this.broadcastTick(normalizedTick);
  }

  private async persistClosedBarForTier(bar: BarRecord, target: "hot" | "viewing"): Promise<void> {
    if (target === "hot") {
      this.hotStore.appendBar(bar);
      await this.maybeAutoFlush();
    } else {
      this.viewingCache.appendBar(bar);
    }
  }

  private async persistDerivativeForTier(
    record: DerivativeRecord,
    throttleStream: boolean,
    target: "hot" | "viewing",
  ): Promise<void> {
    this.recordLatestDerivative(record);
    for (const listener of this.derivativeListeners) {
      listener(record);
    }

    if (throttleStream) {
      const isHighFreqStreamKind =
        record.kind === "mark_price" ||
        record.kind === "index_price" ||
        record.kind === "premium_index" ||
        (record.kind === "funding_rate" && record.granularity !== "settlement");
      if (isHighFreqStreamKind) {
        const key = `${record.instrumentId}|${record.kind}`;
        const bucket = Math.floor(record.tsEvent / 60_000);
        const prev = this.throttledDerivativeBuckets.get(key);
        if (prev && bucket <= prev.bucket) {
          const isSettlementChange =
            record.kind === "funding_rate" &&
            (record.value !== prev.value || record.nextFundingTs !== prev.nextFundingTs);
          if (!isSettlementChange) {
            return;
          }
        }
        this.throttledDerivativeBuckets.set(key, {
          bucket,
          value: record.value,
          ...(record.nextFundingTs !== undefined ? { nextFundingTs: record.nextFundingTs } : {}),
        });
      }
    }

    if (target === "hot") {
      this.hotStore.appendDerivative(record);
      await this.maybeAutoFlush();
    } else {
      this.viewingCache.appendDerivative(record);
    }
  }

  async ingestBar(bar: BarRecord): Promise<void> {
    this.assertWritable("ingestBar");
    const parsed = BarRecordSchema.parse(bar);
    const instrument = this.instruments.get(parsed.instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${parsed.instrumentId}`);
    }
    if (!parsed.isClosed) {
      throw new Error(
        "Unclosed intra-bar updates must remain in memory; only closed bars may be persisted",
      );
    }
    if (
      !this.integrityGuard.validateBar(parsed, instrument, {
        isRealtime: false,
        evaluateSpike: true,
      })
    ) {
      return;
    }
    await this.promoteToArchivedDataset(parsed.instrumentId, "manual_ingest");
    await this.persistClosedBarForTier(parsed, "hot");
  }

  async ingestDerivative(
    record: DerivativeRecord,
    options: { readonly throttleStream?: boolean } = {},
  ): Promise<void> {
    this.assertWritable("ingestDerivative");
    const parsed = DerivativeRecordSchema.parse(record);
    const instrument = this.instruments.get(parsed.instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${parsed.instrumentId}`);
    }
    if (
      !this.integrityGuard.validateDerivative(parsed, instrument, {
        isRealtime: options.throttleStream === true,
      })
    ) {
      return;
    }
    await this.promoteToArchivedDataset(parsed.instrumentId, "manual_ingest");
    await this.persistDerivativeForTier(parsed, options.throttleStream === true, "hot");
  }

  private deriveAuthoritativeCoverageFromBars(
    timeframe: Timeframe,
    options: HistoricalQueryOptions,
    bars: readonly BarRecord[],
    fetchTs: number,
  ): readonly BarCoverageInterval[] {
    const closedSorted = bars.filter((b) => b.isClosed).sort((a, b) => a.tsEvent - b.tsEvent);
    const untilTs = options.untilTs ?? fetchTs;
    const coveredEndTs = computeEligibleClosedEndTs(untilTs, fetchTs, timeframe);
    const hitLimit = options.limit !== undefined && bars.length >= options.limit;
    if (!hitLimit) {
      if (options.sinceTs !== undefined && options.sinceTs < coveredEndTs) {
        return [{ startTs: options.sinceTs, endTs: coveredEndTs }];
      }
      if (closedSorted.length > 0 && closedSorted[0]!.tsEvent < coveredEndTs) {
        return [{ startTs: closedSorted[0]!.tsEvent, endTs: coveredEndTs }];
      }
      return deriveCoverageFromBars(closedSorted);
    }
    if (closedSorted.length === 0) {
      return [];
    }
    const firstOpen = closedSorted[0]!.tsEvent;
    const lastClose = barCloseTs(closedSorted[closedSorted.length - 1]!.tsEvent, timeframe);
    if (
      options.sinceTs !== undefined &&
      firstOpen > alignBarOpenFloor(options.sinceTs, timeframe) &&
      lastClose <= coveredEndTs
    ) {
      return [{ startTs: firstOpen, endTs: coveredEndTs }];
    }
    if (options.sinceTs !== undefined && options.sinceTs < lastClose) {
      return [{ startTs: options.sinceTs, endTs: Math.min(lastClose, coveredEndTs) }];
    }
    return deriveCoverageFromBars(closedSorted);
  }

  private async fetchBarsWithCoverage(
    instrument: Instrument,
    timeframe: Timeframe,
    options: HistoricalQueryOptions,
  ): Promise<{
    readonly bars: readonly BarRecord[];
    readonly coveredRanges: readonly BarCoverageInterval[];
    readonly degraded: boolean;
  }> {
    const fetchTs = this.now();
    if (this.feed.fetchHistoricalBarsWithMeta) {
      const res = await this.feed.fetchHistoricalBarsWithMeta(instrument, timeframe, options);
      const degraded = res.degraded === true;
      const coveredRanges =
        res.coveredRanges ??
        (degraded
          ? deriveCoverageFromBars(res.bars)
          : this.deriveAuthoritativeCoverageFromBars(timeframe, options, res.bars, fetchTs));
      return { bars: res.bars, coveredRanges, degraded };
    }
    const bars = await this.feed.fetchHistoricalBars(instrument, timeframe, options);
    return {
      bars,
      coveredRanges: this.deriveAuthoritativeCoverageFromBars(timeframe, options, bars, fetchTs),
      degraded: false,
    };
  }

  private static barsEqualValues(a: BarRecord, b: BarRecord): boolean {
    const normOpt = (v: string | undefined): string | undefined =>
      v === undefined ? undefined : normalizeDecimalStr(v);
    return (
      normalizeDecimalStr(a.open) === normalizeDecimalStr(b.open) &&
      normalizeDecimalStr(a.high) === normalizeDecimalStr(b.high) &&
      normalizeDecimalStr(a.low) === normalizeDecimalStr(b.low) &&
      normalizeDecimalStr(a.close) === normalizeDecimalStr(b.close) &&
      normalizeDecimalStr(a.volume) === normalizeDecimalStr(b.volume) &&
      normOpt(a.quoteVolume) === normOpt(b.quoteVolume) &&
      normOpt(a.takerBuyVolume) === normOpt(b.takerBuyVolume) &&
      normOpt(a.takerBuyQuoteVolume) === normOpt(b.takerBuyQuoteVolume)
    );
  }

  private async filterUnchangedPersistedHotBars(
    instrument: Instrument,
    timeframe: Timeframe,
    closedBars: readonly BarRecord[],
  ): Promise<readonly BarRecord[]> {
    if (closedBars.length === 0) {
      return closedBars;
    }
    let minTs = closedBars[0]!.tsEvent;
    let maxTs = minTs;
    let maxAvail = this.now();
    for (const bar of closedBars) {
      if (bar.tsEvent < minTs) minTs = bar.tsEvent;
      if (bar.tsEvent > maxTs) maxTs = bar.tsEvent;
      if (bar.tsAvailable > maxAvail) maxAvail = bar.tsAvailable;
    }

    const existingByTs = new Map<number, BarRecord>();
    if (this.isArchivedInstrument(instrument.instrumentId)) {
      const overlappingCold = this.manifestStore
        .listActivePartitions({
          dataKind: "bars",
          instrumentId: instrument.instrumentId,
          subKey: timeframe,
          maxMinTsAvailable: maxAvail,
        })
        .some((p) => p.minTsEvent <= maxTs && p.maxTsEvent >= minTs);

      if (overlappingCold) {
        const spanBars =
          timeframe === "1M"
            ? closedBars.length + 16
            : Math.min(
                100_000,
                Math.max(
                  closedBars.length + 16,
                  Math.ceil((maxTs - minTs) / timeframeToMs(timeframe)) + 16,
                ),
              );
        const existingView = await this.readPitView(
          {
            instrumentId: instrument.instrumentId,
            timeframe,
            cutoffTs: maxAvail,
            limitBars: spanBars,
            beforeTs: maxTs + 1,
            includeDerivatives: false,
            strictCutoff: true,
          },
          instrument,
        );
        for (const bar of existingView.bars) {
          if (bar.tsEvent >= minTs && bar.tsEvent <= maxTs) {
            existingByTs.set(bar.tsEvent, bar);
          }
        }
      } else {
        const hotRows = this.hotStore.readBarsInEventRange(
          instrument.instrumentId,
          timeframe,
          minTs,
          maxTs,
          maxAvail,
        );
        const sessionRows = this.getSessionHistoryHotRows(
          instrument.instrumentId,
          timeframe,
          maxAvail,
          maxTs + 1,
          maxTs,
        );
        const bestMetaByTs = new Map<
          number,
          { readonly tsAvailable: number; readonly revision: number; readonly sourceRank: number }
        >();
        const considerRow = (row: HotBarRow): void => {
          const tsEvent = row.bar.tsEvent;
          if (tsEvent < minTs || tsEvent > maxTs) {
            return;
          }
          const sourceRank = row.rowId >= 0 ? row.rowId + 1 : 1;
          const prev = bestMetaByTs.get(tsEvent);
          if (
            !prev ||
            row.bar.tsAvailable > prev.tsAvailable ||
            (row.bar.tsAvailable === prev.tsAvailable && row.revision > prev.revision) ||
            (row.bar.tsAvailable === prev.tsAvailable &&
              row.revision === prev.revision &&
              sourceRank >= prev.sourceRank)
          ) {
            bestMetaByTs.set(tsEvent, {
              tsAvailable: row.bar.tsAvailable,
              revision: row.revision,
              sourceRank,
            });
            existingByTs.set(tsEvent, row.bar);
          }
        };
        for (const row of hotRows) {
          considerRow(row);
        }
        for (const row of sessionRows) {
          considerRow(row);
        }
      }
    } else {
      const hotRows = this.hotStore.readBarsInEventRange(
        instrument.instrumentId,
        timeframe,
        minTs,
        maxTs,
        maxAvail,
      );
      for (const row of hotRows) {
        if (row.bar.tsEvent >= minTs && row.bar.tsEvent <= maxTs) {
          existingByTs.set(row.bar.tsEvent, row.bar);
        }
      }
    }

    const filtered: BarRecord[] = [];
    for (const bar of closedBars) {
      const existing = existingByTs.get(bar.tsEvent);
      if (existing && TalariaDataFoundation.barsEqualValues(existing, bar)) {
        continue;
      }
      existingByTs.set(bar.tsEvent, bar);
      filtered.push(bar);
    }
    return filtered;
  }

  private async backfillIntoTarget(
    options: BackfillOptions & { readonly shouldContinue?: () => boolean },
    target: "hot" | "viewing",
  ): Promise<InternalBackfillResult> {
    const isAborted = (): boolean =>
      this.closed ||
      Boolean(options.signal?.aborted) ||
      (options.shouldContinue !== undefined && !options.shouldContinue());
    const emptyAbortedResult = (
      coveredRanges: readonly BarCoverageInterval[] = [],
    ): InternalBackfillResult => ({
      barsIngested: 0,
      derivativesIngested: 0,
      closedBars: [],
      coveredRanges,
      degraded: true,
    });
    if (isAborted()) {
      return emptyAbortedResult();
    }
    const instrument = this.instruments.get(options.instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${options.instrumentId}`);
    }
    const fetched = await this.fetchBarsWithCoverage(instrument, options.timeframe, options);
    if (isAborted()) {
      return emptyAbortedResult();
    }
    const bars = fetched.bars;
    const untilBound = options.untilTs;
    const sinceBound = options.strictSince ? options.sinceTs : undefined;
    // Preserve true received tsAvailable (never backdate/clamp down to cutoffTs/untilTs).
    const rawClosedBars = this.integrityGuard.filterValidBarsForBatch(
      bars.filter(
        (bar) =>
          bar.isClosed &&
          (untilBound === undefined || bar.tsEvent <= untilBound) &&
          (sinceBound === undefined || bar.tsEvent >= sinceBound),
      ),
      instrument,
      { seedLatestClose: true },
    );
    const closedBars =
      target === "hot" && rawClosedBars.length > 0
        ? await this.filterUnchangedPersistedHotBars(instrument, options.timeframe, rawClosedBars)
        : rawClosedBars;
    if (isAborted()) {
      return emptyAbortedResult();
    }
    let maxTsAvailable: number | undefined;
    for (const bar of closedBars) {
      if (maxTsAvailable === undefined || bar.tsAvailable > maxTsAvailable) {
        maxTsAvailable = bar.tsAvailable;
      }
    }
    if (target === "hot") {
      this.hotStore.appendBarsBatch(closedBars);
      if (!fetched.degraded && fetched.coveredRanges.length > 0) {
        this.manifestStore.recordBarCoverage(
          options.instrumentId,
          options.timeframe,
          fetched.coveredRanges,
        );
      }
    } else {
      if (closedBars.length > 0) {
        this.viewingCache.appendBars(closedBars);
      }
      if (!fetched.degraded && fetched.coveredRanges.length > 0) {
        this.viewingCache.recordBarCoverage(
          options.instrumentId,
          options.timeframe,
          fetched.coveredRanges,
        );
      }
    }

    let derivativesIngested = 0;
    if (options.includeDerivatives && instrument.contractType !== "spot") {
      const kinds = options.derivativeKinds ?? DERIVATIVE_KINDS;
      const rawDerivs = await this.feed.fetchHistoricalDerivatives(instrument, kinds, options);
      if (isAborted()) {
        return {
          barsIngested: closedBars.length,
          derivativesIngested: 0,
          closedBars,
          coveredRanges: fetched.coveredRanges,
          degraded: true,
          maxTsAvailable,
        };
      }
      const derivs = this.integrityGuard.filterValidDerivativesForBatch(rawDerivs, instrument);
      for (const deriv of derivs) {
        if (maxTsAvailable === undefined || deriv.tsAvailable > maxTsAvailable) {
          maxTsAvailable = deriv.tsAvailable;
        }
        this.recordLatestDerivative(deriv);
      }
      if (target === "hot") {
        this.hotStore.appendDerivativesBatch(derivs);
      } else if (derivs.length > 0) {
        this.viewingCache.appendDerivatives(derivs);
      }
      derivativesIngested = derivs.length;
    }

    if (target === "hot" && !isAborted()) {
      await this.maybeAutoFlush();
    }
    return {
      barsIngested: closedBars.length,
      derivativesIngested,
      closedBars,
      coveredRanges: fetched.coveredRanges,
      degraded: fetched.degraded,
      ...(maxTsAvailable !== undefined ? { maxTsAvailable } : {}),
    };
  }

  async backfill(options: BackfillOptions): Promise<BackfillResult> {
    this.assertWritable("backfill");
    const instrument = this.instruments.get(options.instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${options.instrumentId}`);
    }
    await this.promoteToArchivedDataset(instrument.instrumentId, "manual_ingest");
    const res = await this.backfillIntoTarget(options, "hot");
    return {
      barsIngested: res.barsIngested,
      derivativesIngested: res.derivativesIngested,
    };
  }

  private getMaxPersistedBarTs(instrumentId: string, timeframe: Timeframe): number | null {
    const hotMax = this.hotStore.getMaxBarTsEvent(instrumentId, timeframe);
    const coldMax = this.manifestStore.getMaxBarTsEvent(instrumentId, timeframe);
    if (hotMax === null) return coldMax;
    if (coldMax === null) return hotMax;
    return Math.max(hotMax, coldMax);
  }

  private async lookupLatestStoredBar(
    instrumentId: string,
    timeframe: Timeframe,
    tsEvent: number,
    archived: boolean,
  ): Promise<BarRecord | null> {
    const candidates: BarRecord[] = [];
    for (const row of this.viewingCache.readBarsAtEvent(instrumentId, timeframe, tsEvent)) {
      candidates.push(row.bar);
    }
    if (archived) {
      for (const row of this.hotStore.readBarsAtEvent(instrumentId, timeframe, tsEvent)) {
        candidates.push(row.bar);
      }
      const instrument = this.tryResolveInstrument(instrumentId);
      if (instrument) {
        const overlappingPartitions = this.manifestStore
          .listActivePartitions({
            dataKind: "bars",
            instrumentId,
            subKey: timeframe,
          })
          .filter((p) => p.minTsEvent <= tsEvent && p.maxTsEvent >= tsEvent);
        if (overlappingPartitions.length > 0) {
          this.activeColdQueryCount += 1;
          try {
            const coldBars = await this.coldStore.readBarsAtEvent(
              instrument,
              timeframe,
              tsEvent,
              overlappingPartitions,
            );
            candidates.push(...coldBars);
          } finally {
            this.activeColdQueryCount = Math.max(0, this.activeColdQueryCount - 1);
            if (this.activeColdQueryCount === 0) {
              this.drainPendingUnlinkPaths();
            }
          }
        }
      }
    }
    let latest: BarRecord | null = null;
    for (const candidate of candidates) {
      if (!latest || compareBarVersion(toBarVersion(candidate), toBarVersion(latest)) >= 0) {
        latest = candidate;
      }
    }
    return latest;
  }

  private computeViewingWindowSince(
    nowTs: number,
    timeframe: Timeframe,
    limitBars: number,
  ): number {
    const tfMs = timeframeToMs(timeframe);
    const barsWindowMs = Math.max(limitBars, 200) * tfMs;
    const baseRetentionMs = this.viewingCacheMaxDays * DAY_MS;
    const maxRetentionMs =
      timeframe === "1M"
        ? Math.max(baseRetentionMs, 26 * 31 * DAY_MS)
        : timeframe === "1w"
          ? Math.max(baseRetentionMs, 76 * 7 * DAY_MS)
          : Math.max(baseRetentionMs, 204 * tfMs);
    return Math.max(0, nowTs - Math.min(maxRetentionMs, barsWindowMs));
  }

  private computeDefaultBackfillSince(
    untilTs: number,
    timeframe: Timeframe,
    limitBars: number,
  ): number {
    const count = Math.max(limitBars, 200) + 4;
    if (timeframe === "1M") {
      return Math.max(0, untilTs - Math.min(count, 24) * 31 * DAY_MS);
    }
    if (timeframe === "1w") {
      return Math.max(0, untilTs - Math.min(count, 72) * 7 * DAY_MS);
    }
    return Math.max(0, untilTs - count * timeframeToMs(timeframe));
  }

  private static emptyDegradedBackfillResult(): InternalBackfillResult {
    return {
      barsIngested: 0,
      derivativesIngested: 0,
      closedBars: [],
      coveredRanges: [],
      degraded: true,
    };
  }

  private markCooldownKeys(
    keys: readonly string[],
    reason: GapCooldownReason = "transient",
  ): void {
    const ts = this.now();
    for (const key of keys) {
      this.markGapCooldown(key, ts, reason);
    }
  }

  private classifyCooldownKeys(
    keys: readonly string[],
    nowTs: number,
  ): { readonly active: boolean; readonly hasRetryable: boolean } {
    let active = false;
    let hasRetryable = false;
    for (const key of keys) {
      const reason = this.getGapCooldownReason(key, nowTs);
      if (reason !== null) {
        active = true;
        if (reason === "transient") {
          hasRetryable = true;
        }
      }
    }
    return { active, hasRetryable };
  }

  private areAnyCooldownKeysActive(keys: readonly string[], nowTs: number): boolean {
    return this.classifyCooldownKeys(keys, nowTs).active;
  }

  private clearBackgroundCatchupRetry(
    streamKey: string,
    options?: { readonly preservePending?: boolean },
  ): void {
    const state = this.backgroundCatchupStates.get(streamKey);
    if (!state) {
      return;
    }
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    state.retryTask = undefined;
    state.attempts = 0;
    state.exhaustedUntil = undefined;
    if (options?.preservePending && state.pending) {
      return;
    }
    state.pending = undefined;
    this.backgroundCatchupStates.delete(streamKey);
  }

  private clearBackgroundCatchupRetriesByPrefix(
    instrumentId?: string,
    timeframes?: readonly Timeframe[],
  ): void {
    if (!instrumentId) {
      for (const state of this.backgroundCatchupStates.values()) {
        if (state.timer !== undefined) {
          clearTimeout(state.timer);
        }
      }
      this.backgroundCatchupStates.clear();
      return;
    }
    if (timeframes && timeframes.length > 0) {
      for (const tf of timeframes) {
        this.clearBackgroundCatchupRetry(`${instrumentId}|${tf}`);
      }
      return;
    }
    const prefix = `${instrumentId}|`;
    for (const key of Array.from(this.backgroundCatchupStates.keys())) {
      if (key.startsWith(prefix)) {
        this.clearBackgroundCatchupRetry(key);
      }
    }
  }

  private scheduleBackgroundCatchup(streamKey: string, taskFn: () => Promise<void>): void {
    if (this.closed || this.readOnly || this.backgroundCatchupInFlight.has(streamKey)) {
      return;
    }
    const task = (async () => {
      try {
        await taskFn();
      } catch {
        // Non-fatal: background SWR catchup never surfaces unhandled rejections
      }
    })().finally(() => {
      if (this.backgroundCatchupInFlight.get(streamKey) === task) {
        this.backgroundCatchupInFlight.delete(streamKey);
      }
      if (!this.closed && !this.readOnly) {
        const state = this.backgroundCatchupStates.get(streamKey);
        const pendingTask = state?.pending;
        if (state && pendingTask) {
          state.pending = undefined;
          if (
            state.timer === undefined &&
            state.retryTask === undefined &&
            state.attempts === 0 &&
            state.exhaustedUntil === undefined
          ) {
            this.backgroundCatchupStates.delete(streamKey);
          }
          this.scheduleBackgroundCatchupWithRetry(streamKey, pendingTask);
        }
      }
    });
    this.backgroundCatchupInFlight.set(streamKey, task);
  }

  private scheduleBackgroundCatchupWithRetry(
    streamKey: string,
    taskFn: () => Promise<boolean>,
    options?: { readonly deferInitial?: boolean },
  ): void {
    if (this.closed || this.readOnly) {
      return;
    }
    const getOrCreateState = (): BackgroundCatchupState => {
      let state = this.backgroundCatchupStates.get(streamKey);
      if (!state) {
        state = { attempts: 0 };
        this.backgroundCatchupStates.set(streamKey, state);
      }
      return state;
    };
    const existingState = this.backgroundCatchupStates.get(streamKey);
    if (existingState?.exhaustedUntil !== undefined) {
      if (this.now() < existingState.exhaustedUntil) {
        return;
      }
      existingState.exhaustedUntil = undefined;
      existingState.attempts = 0;
    }
    const scheduleRetryTimer = (): void => {
      if (this.closed || this.readOnly) {
        return;
      }
      const state = getOrCreateState();
      state.retryTask = taskFn;
      if (state.timer !== undefined) {
        return;
      }
      const attempt = state.attempts;
      if (attempt >= this.backgroundCatchupMaxRetries) {
        state.attempts = 0;
        state.retryTask = undefined;
        state.exhaustedUntil = this.now() + Math.max(this.degradedFetchCooldownMs * 2, 60_000);
        return;
      }
      const nextAttempt = attempt + 1;
      state.attempts = nextAttempt;
      const baseDelay = Math.max(this.degradedFetchCooldownMs + 50, 250);
      const delayMs = Math.min(60_000, baseDelay * nextAttempt);
      const timer = setTimeout(() => {
        const cur = this.backgroundCatchupStates.get(streamKey);
        const nextTask = cur?.retryTask ?? taskFn;
        if (cur?.timer === timer) {
          cur.timer = undefined;
          cur.retryTask = undefined;
        }
        this.scheduleBackgroundCatchupWithRetry(streamKey, nextTask);
      }, delayMs);
      timer.unref?.();
      state.timer = timer;
    };

    if (this.backgroundCatchupInFlight.has(streamKey)) {
      getOrCreateState().pending = taskFn;
      return;
    }

    if (options?.deferInitial) {
      scheduleRetryTimer();
      return;
    }

    const armedState = this.backgroundCatchupStates.get(streamKey);
    if (armedState?.timer !== undefined) {
      clearTimeout(armedState.timer);
      armedState.timer = undefined;
      armedState.retryTask = undefined;
    }

    this.scheduleBackgroundCatchup(streamKey, async () => {
      let needsRetry = false;
      try {
        needsRetry = await taskFn();
      } catch {
        needsRetry = true;
      }
      if (!needsRetry || this.closed || this.readOnly) {
        this.clearBackgroundCatchupRetry(streamKey, { preservePending: true });
        return;
      }
      const latestState = this.backgroundCatchupStates.get(streamKey);
      if (latestState?.pending) {
        return;
      }
      scheduleRetryTimer();
    });
  }

  private async raceWithTimeout<T>(
    task: Promise<T>,
    timeoutMs: number,
  ): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
    if (timeoutMs <= 0) {
      const value = await task;
      return { timedOut: false, value };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task.then(
          (value) => ({ timedOut: false as const, value }),
          () => ({ timedOut: true as const }),
        ),
        new Promise<{ readonly timedOut: true }>((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async runSafeSingleFlightTargetBackfill(
    flightKey: string,
    options: BackfillOptions,
    target: "hot" | "viewing",
    cooldownKeys: readonly string[] = [],
  ): Promise<{ readonly result: InternalBackfillResult; readonly coalesced: boolean }> {
    return this.runSingleFlightBackfill(
      flightKey,
      async () => {
        try {
          const res = await this.backfillIntoTarget(options, target);
          if (res.degraded && cooldownKeys.length > 0) {
            this.markCooldownKeys(cooldownKeys, res.accessBlocked ? "access_blocked" : "transient");
          }
          return res;
        } catch (error) {
          const accessBlocked = isExchangeAccessBlockedError(error);
          if (cooldownKeys.length > 0) {
            this.markCooldownKeys(cooldownKeys, accessBlocked ? "access_blocked" : "transient");
          }
          return {
            ...TalariaDataFoundation.emptyDegradedBackfillResult(),
            ...(accessBlocked ? { accessBlocked: true } : {}),
          };
        }
      },
      {
        target,
        sinceTs: options.sinceTs,
        untilTs: options.untilTs,
      },
    );
  }

  private runSingleFlightBackfill(
    streamKey: string,
    task: () => Promise<InternalBackfillResult>,
    meta?: {
      readonly target?: "hot" | "viewing";
      readonly sinceTs?: number;
      readonly untilTs?: number;
    },
  ): Promise<{ readonly result: InternalBackfillResult; readonly coalesced: boolean }> {
    const existing = this.autoBackfillInFlight.get(streamKey);
    if (existing) {
      return existing.promise.then((result) => ({ result, coalesced: true }));
    }
    const entry: InFlightBackfillEntry = {
      promise: Promise.resolve({
        barsIngested: 0,
        derivativesIngested: 0,
        closedBars: [],
        coveredRanges: [],
        degraded: false,
      }),
      ...(meta?.target !== undefined ? { target: meta.target } : {}),
      ...(meta?.sinceTs !== undefined ? { sinceTs: meta.sinceTs } : {}),
      ...(meta?.untilTs !== undefined ? { untilTs: meta.untilTs } : {}),
    };
    const promise = task().finally(() => {
      if (this.autoBackfillInFlight.get(streamKey) === entry) {
        this.autoBackfillInFlight.delete(streamKey);
      }
    });
    entry.promise = promise;
    this.autoBackfillInFlight.set(streamKey, entry);
    return promise.then((result) => ({ result, coalesced: false }));
  }

  /**
   * Lightly warms recent bars strictly into `Viewing Cache` (or reads existing archived coverage).
   * Throttled by concurrency + pacing queue and single-flight deduped.
   * NEVER promotes an unarchived instrument into `Archived Dataset`.
   */
  async warmupViewingHistory(
    instrumentId: string,
    timeframe: Timeframe,
    limitBars = 250,
  ): Promise<number> {
    this.assertOpen();
    if (this.readOnly || this.closed) {
      return 0;
    }
    const instrument = this.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }
    const effectiveLimit = Math.max(1, Math.min(Math.floor(limitBars), 300, this.viewingCacheMaxBars));
    const flightKey = `${instrumentId}|${timeframe}`;
    const existing = this.warmupInFlight.get(flightKey);
    if (existing) {
      return existing;
    }

    const promise = (async (): Promise<number> => {
      const nowTs = this.now();
      const targetEndTs = latestClosedBarEndTs(nowTs, timeframe);
      if (targetEndTs <= 0) {
        return 0;
      }
      const targetStartTs = stepBarWindowStart(targetEndTs, timeframe, effectiveLimit);
      const archived = this.isArchivedInstrument(instrumentId);
      const cooldownKey = `${flightKey}|warmup`;
      if (this.isGapInCooldown(cooldownKey, nowTs)) {
        return 0;
      }

      const viewingCovered = this.viewingCache.getBarCoverage(instrumentId, timeframe);
      let combinedCovered: readonly BarCoverageInterval[] = viewingCovered;
      if (archived) {
        const view = await this.readPitView(
          {
            instrumentId,
            timeframe,
            cutoffTs: nowTs,
            limitBars: effectiveLimit,
            includeDerivatives: false,
            localOnly: true,
          },
          instrument,
        );
        const manifestCovered = this.manifestStore.getBarCoverage(instrumentId, timeframe);
        combinedCovered = mergeCoverageIntervals([
          ...manifestCovered,
          ...viewingCovered,
          ...deriveCoverageFromBars(view.bars),
        ]);
      }
      const missing = subtractCoverageIntervals(
        { startTs: targetStartTs, endTs: targetEndTs },
        combinedCovered,
      );
      if (missing.length === 0) {
        return 0;
      }

      while (this.warmupActiveCount >= this.warmupConcurrency && !this.closed) {
        await new Promise<void>((resolve) => {
          this.warmupWaiters.push(resolve);
        });
      }
      if (this.closed) {
        this.warmupWaiters.shift()?.();
        return 0;
      }
      this.warmupActiveCount += 1;
      try {
        let totalIngested = 0;
        let anyDegraded = false;
        const collectedBars: BarRecord[] = [];
        for (const interval of missing) {
          if (this.closed) {
            return totalIngested;
          }
          let waitMs = 0;
          if (this.warmupPaceMs > 0) {
            const slotNow = this.now();
            const slotTs = Math.max(slotNow, this.nextWarmupSlotTs);
            this.nextWarmupSlotTs = slotTs + this.warmupPaceMs;
            waitMs = slotTs - slotNow;
          }
          if (waitMs > 0) {
            await sleepWithAbort(waitMs, this.closeAbortController.signal);
          }
          if (this.closed) {
            return totalIngested;
          }
          const intervalLimit = Math.max(
            1,
            Math.min(effectiveLimit, estimateBarsInInterval(interval, timeframe)),
          );
          const raced = await raceWithAbort(
            this.backfillIntoTarget(
              {
                instrumentId,
                timeframe,
                sinceTs: interval.startTs,
                untilTs: interval.endTs - 1,
                limit: intervalLimit,
                granularity: timeframe,
                includeDerivatives: false,
                strictSince: true,
                signal: this.closeAbortController.signal,
              },
              "viewing",
            ),
            this.closeAbortController.signal,
          );
          if (raced.aborted) {
            return totalIngested;
          }
          totalIngested += raced.value.barsIngested;
          if (raced.value.degraded) {
            anyDegraded = true;
          }
          if (raced.value.closedBars.length > 0) {
            collectedBars.push(...raced.value.closedBars);
          }
        }
        if (anyDegraded) {
          this.markGapCooldown(cooldownKey, this.now());
        }
        if (!this.closed && collectedBars.length > 0) {
          this.emitBarsBackfilled({
            instrumentId,
            timeframe,
            bars: collectedBars,
            reason: "warmup",
          });
        }
        return totalIngested;
      } finally {
        this.warmupActiveCount = Math.max(0, this.warmupActiveCount - 1);
        const nextWaiter = this.warmupWaiters.shift();
        nextWaiter?.();
      }
    })();

    this.warmupInFlight.set(flightKey, promise);
    try {
      return await promise;
    } finally {
      if (this.warmupInFlight.get(flightKey) === promise) {
        this.warmupInFlight.delete(flightKey);
      }
    }
  }

  async ensureRecentHistory(
    instrumentId: string,
    timeframe: Timeframe,
    limitBars = 200,
    options?: {
      readonly persistTarget?: "auto" | "viewing";
      readonly includeDerivatives?: boolean;
      readonly signal?: AbortSignal;
      readonly shouldContinue?: () => boolean;
    },
  ): Promise<void> {
    this.assertOpen();
    if (this.readOnly) {
      return;
    }
    const isCancelled = (): boolean =>
      this.closed ||
      Boolean(options?.signal?.aborted) ||
      (options?.shouldContinue !== undefined && !options.shouldContinue());
    if (isCancelled()) {
      return;
    }
    const hasCancelGuard = options?.signal !== undefined || options?.shouldContinue !== undefined;
    const runTargetBackfill = async (
      flightKey: string,
      backfillOpts: BackfillOptions,
      target: "hot" | "viewing",
      cooldownKeys: readonly string[],
    ): Promise<{ readonly result: InternalBackfillResult; readonly coalesced: boolean }> => {
      if (!hasCancelGuard) {
        return this.runSafeSingleFlightTargetBackfill(flightKey, backfillOpts, target, cooldownKeys);
      }
      const requestedSinceTs = backfillOpts.sinceTs;
      const requestedUntilTs = backfillOpts.untilTs;
      const existing = this.autoBackfillInFlight.get(flightKey);
      const canReuseExisting =
        existing !== undefined &&
        existing.target === target &&
        existing.sinceTs !== undefined &&
        existing.untilTs !== undefined &&
        requestedSinceTs !== undefined &&
        requestedUntilTs !== undefined &&
        existing.sinceTs <= requestedSinceTs &&
        existing.untilTs >= requestedUntilTs;
      if (canReuseExisting && existing) {
        let onAbort: (() => void) | undefined;
        const settled = await (options?.signal
          ? Promise.race([
              existing.promise.then(
                (r) => ({ aborted: false as const, r }),
                () => ({
                  aborted: false as const,
                  r: TalariaDataFoundation.emptyDegradedBackfillResult(),
                }),
              ),
              new Promise<{ readonly aborted: true }>((resolve) => {
                if (this.closeAbortController.signal.aborted || options.signal!.aborted) {
                  resolve({ aborted: true });
                  return;
                }
                onAbort = () => resolve({ aborted: true });
                this.closeAbortController.signal.addEventListener("abort", onAbort, { once: true });
                options.signal!.addEventListener?.("abort", onAbort, { once: true });
              }),
            ]).finally(() => {
              if (onAbort !== undefined) {
                this.closeAbortController.signal.removeEventListener("abort", onAbort);
                options.signal!.removeEventListener?.("abort", onAbort);
              }
            })
          : existing.promise.then(
              (r) => ({ aborted: false as const, r }),
              () => ({
                aborted: false as const,
                r: TalariaDataFoundation.emptyDegradedBackfillResult(),
              }),
            ));
        if (settled.aborted || isCancelled()) {
          return { result: TalariaDataFoundation.emptyDegradedBackfillResult(), coalesced: true };
        }
        return { result: settled.r, coalesced: true };
      }
      const combinedController = new AbortController();
      const onParentAbort = (): void => {
        combinedController.abort();
      };
      if (this.closeAbortController.signal.aborted || options?.signal?.aborted) {
        combinedController.abort();
      } else {
        this.closeAbortController.signal.addEventListener("abort", onParentAbort, { once: true });
        options?.signal?.addEventListener?.("abort", onParentAbort, { once: true });
      }
      const trackedPromise = (async (): Promise<{
        readonly result: InternalBackfillResult;
        readonly coalesced: boolean;
      }> => {
        try {
          const res = await this.backfillIntoTarget(
            {
              ...backfillOpts,
              signal: combinedController.signal,
              shouldContinue: options?.shouldContinue,
            },
            target,
          );
          if (isCancelled()) {
            return { result: TalariaDataFoundation.emptyDegradedBackfillResult(), coalesced: false };
          }
          if (res.degraded && cooldownKeys.length > 0) {
            this.markCooldownKeys(cooldownKeys, res.accessBlocked ? "access_blocked" : "transient");
          }
          return { result: res, coalesced: false };
        } catch (error) {
          if (!isCancelled() && cooldownKeys.length > 0) {
            this.markCooldownKeys(
              cooldownKeys,
              isExchangeAccessBlockedError(error) ? "access_blocked" : "transient",
            );
          }
          return { result: TalariaDataFoundation.emptyDegradedBackfillResult(), coalesced: false };
        } finally {
          this.closeAbortController.signal.removeEventListener("abort", onParentAbort);
          options?.signal?.removeEventListener?.("abort", onParentAbort);
        }
      })();
      this.cancelGuardedBackfillsInFlight.add(trackedPromise);
      try {
        return await trackedPromise;
      } finally {
        this.cancelGuardedBackfillsInFlight.delete(trackedPromise);
      }
    };
    const instrument = this.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }
    const nowTs = this.now();
    const tfMs = timeframeToMs(timeframe);
    const includeDerivatives =
      (options?.includeDerivatives ?? true) && instrument.contractType === "perpetual";
    const archived =
      options?.persistTarget === "viewing" ? false : this.isArchivedInstrument(instrumentId);
    const streamKey = `${instrumentId}|${timeframe}`;

    if (!archived) {
      const recentLimit = Math.min(limitBars, this.viewingCacheMaxBars);
      const targetEndTs = latestClosedBarEndTs(nowTs, timeframe);
      const targetStartTs = stepBarWindowStart(
        targetEndTs,
        timeframe,
        Math.max(recentLimit, 200),
      );
      const covered = this.viewingCache.getBarCoverage(instrumentId, timeframe);
      const missing = subtractCoverageIntervals(
        { startTs: targetStartTs, endTs: targetEndTs },
        covered,
      );
      if (missing.length === 0) {
        return;
      }

      const maxViewingTs = this.viewingCache.getMaxBarTsEvent(instrumentId, timeframe);
      if (maxViewingTs === null && missing.length === 1) {
        const emptyCooldownKey = `${streamKey}|empty`;
        if (this.isGapInCooldown(emptyCooldownKey, nowTs)) {
          return;
        }
        const { result, coalesced } = await runTargetBackfill(
          streamKey,
          {
            instrumentId,
            timeframe,
            sinceTs: missing[0]!.startTs,
            untilTs: missing[0]!.endTs - 1,
            limit: recentLimit,
            granularity: timeframe,
            includeDerivatives,
          },
          "viewing",
          [emptyCooldownKey],
        );
        if (!isCancelled() && !coalesced && result.closedBars.length > 0) {
          this.emitBarsBackfilled({
            instrumentId,
            timeframe,
            bars: result.closedBars,
            reason: "catchup",
          });
        }
        return;
      }

      for (let i = missing.length - 1; i >= 0; i -= 1) {
        if (isCancelled()) {
          return;
        }
        const gap = missing[i]!;
        const gapKey = `${streamKey}|${gap.startTs}|${gap.endTs}`;
        const isTailGap = maxViewingTs !== null && gap.endTs > barCloseTs(maxViewingTs, timeframe);
        const cooldownKeys = isTailGap ? [gapKey, `${streamKey}|tail`] : [gapKey];
        if (this.areAnyCooldownKeysActive(cooldownKeys, this.now())) {
          continue;
        }
        const estBars = estimateBarsInInterval(gap, timeframe);
        const gapLimit = Math.min(1000, this.viewingCacheMaxBars, Math.max(recentLimit, estBars));
        const { result, coalesced } = await runTargetBackfill(
          i === missing.length - 1 ? streamKey : `${streamKey}|gap|${gap.startTs}|${gap.endTs}`,
          {
            instrumentId,
            timeframe,
            sinceTs: gap.startTs,
            untilTs: gap.endTs - 1,
            limit: gapLimit,
            granularity: timeframe,
            includeDerivatives: includeDerivatives && i === missing.length - 1,
            strictSince: true,
          },
          "viewing",
          cooldownKeys,
        );
        if (isCancelled()) {
          return;
        }
        if (!coalesced && result.closedBars.length > 0) {
          this.emitBarsBackfilled({
            instrumentId,
            timeframe,
            bars: result.closedBars,
            reason: "catchup",
          });
        }
      }
      return;
    }

    const maxTs = this.getMaxPersistedBarTs(instrumentId, timeframe);
    if (maxTs === null) {
      const emptyCooldownKey = `${streamKey}|empty`;
      if (this.isGapInCooldown(emptyCooldownKey, nowTs)) {
        return;
      }
      const { result, coalesced } = await runTargetBackfill(
        streamKey,
        {
          instrumentId,
          timeframe,
          sinceTs: this.computeDefaultBackfillSince(nowTs, timeframe, limitBars),
          untilTs: nowTs,
          limit: limitBars,
          granularity: timeframe,
          includeDerivatives,
        },
        "hot",
        [emptyCooldownKey],
      );
      if (!isCancelled() && !coalesced && result.closedBars.length > 0) {
        this.emitBarsBackfilled({
          instrumentId,
          timeframe,
          bars: result.closedBars,
          reason: "catchup",
        });
      }
      return;
    }

    if (nowTs - maxTs >= tfMs * 2) {
      const catchupCooldownKey = `${streamKey}|catchup|${maxTs}`;
      if (this.isGapInCooldown(catchupCooldownKey, nowTs)) {
        return;
      }
      const gapStart = barCloseTs(maxTs, timeframe);
      const { clampedStart, bridgeJobRange } = this.computeGapBridgeBounds(
        gapStart,
        nowTs,
        timeframe,
      );
      const { result, coalesced } = await runTargetBackfill(
        streamKey,
        {
          instrumentId,
          timeframe,
          sinceTs: clampedStart,
          untilTs: nowTs,
          limit: this.maxGapBars,
          granularity: timeframe,
          includeDerivatives,
          strictSince: true,
        },
        "hot",
        [catchupCooldownKey],
      );
      if (isCancelled()) {
        return;
      }
      if (!coalesced && result.closedBars.length > 0) {
        this.emitBarsBackfilled({
          instrumentId,
          timeframe,
          bars: result.closedBars,
          reason: "catchup",
        });
      }
      if (!isCancelled() && !result.degraded && bridgeJobRange) {
        await this.enqueueGapBridgeJob(
          instrument,
          timeframe,
          bridgeJobRange.startTs,
          bridgeJobRange.endTs,
        );
      }
    }
  }

  async refreshMarketData(
    instrumentId: string,
    timeframe: Timeframe,
    limitBars = 200,
  ): Promise<MarketDataRefreshResult> {
    this.assertOpen();
    if (this.readOnly) {
      return {
        instrumentId,
        timeframe,
        barsIngested: 0,
        gapsHealed: 0,
        remainingGaps: 0,
        reconnectedStream: false,
        degraded: false,
      };
    }
    const instrument = this.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }

    this.clearCooldownsForStream(instrumentId, timeframe);

    const nowTs = this.now();
    const effectiveLimit = Math.max(10, Math.min(limitBars, 1_000));
    const archived = this.isArchivedInstrument(instrumentId);
    const target: "hot" | "viewing" = archived ? "hot" : "viewing";
    const includeDerivatives = instrument.contractType === "perpetual";
    const streamKey = `${instrumentId}|${timeframe}`;
    const targetEndTs = latestClosedBarEndTs(nowTs, timeframe);
    const untilTs = targetEndTs > 0 ? targetEndTs - 1 : nowTs;

    let currentView = await this.readPitView(
      {
        instrumentId,
        timeframe,
        cutoffTs: nowTs,
        limitBars: effectiveLimit,
        includeDerivatives: false,
      },
      instrument,
    );

    let barsIngested = 0;
    let gapsHealed = 0;
    let degraded = false;
    const healedBarsByTs = new Map<number, BarRecord>();

    const runBoundedBackfill = async (
      flightKey: string,
      opts: BackfillOptions,
    ): Promise<InternalBackfillResult> => {
      try {
        const { result } = await this.runSingleFlightBackfill(flightKey, () =>
          this.backfillIntoTarget(opts, target),
        );
        barsIngested += result.barsIngested;
        for (const bar of result.closedBars) {
          healedBarsByTs.set(bar.tsEvent, bar);
        }
        if (result.degraded) {
          degraded = true;
        }
        return result;
      } catch {
        degraded = true;
        return {
          barsIngested: 0,
          derivativesIngested: 0,
          closedBars: [],
          coveredRanges: [],
          degraded: true,
        };
      }
    };

    if (currentView.bars.length === 0) {
      const limit = archived ? effectiveLimit : Math.min(effectiveLimit, this.viewingCacheMaxBars);
      const sinceTs = archived
        ? this.computeDefaultBackfillSince(nowTs, timeframe, effectiveLimit)
        : this.computeViewingWindowSince(nowTs, timeframe, limit);
      const res = await runBoundedBackfill(`${streamKey}|manual|empty`, {
        instrumentId,
        timeframe,
        sinceTs,
        untilTs,
        limit,
        granularity: timeframe,
        includeDerivatives,
      });
      if (res.barsIngested > 0) {
        currentView = await this.readPitView(
          {
            instrumentId,
            timeframe,
            cutoffTs: nowTs,
            limitBars: effectiveLimit,
            includeDerivatives: false,
          },
          instrument,
        );
      }
    } else {
      const latestTs = currentView.bars[currentView.bars.length - 1]!.tsEvent;
      const nextExpectedStart = barCloseTs(latestTs, timeframe);
      if (targetEndTs > nextExpectedStart) {
        let sinceTs: number;
        let bridgeJobRange: { readonly startTs: number; readonly endTs: number } | null = null;
        if (archived) {
          const bounds = this.computeGapBridgeBounds(nextExpectedStart, nowTs, timeframe);
          sinceTs = bounds.clampedStart;
          bridgeJobRange = bounds.bridgeJobRange;
        } else {
          const viewingLimit = Math.min(effectiveLimit, this.viewingCacheMaxBars);
          sinceTs = Math.max(
            nextExpectedStart,
            this.computeViewingWindowSince(nowTs, timeframe, viewingLimit),
          );
        }
        const tailLimit = archived
          ? this.maxGapBars
          : Math.min(this.maxGapBars, this.viewingCacheMaxBars);
        const tailRes = await runBoundedBackfill(`${streamKey}|manual|tail`, {
          instrumentId,
          timeframe,
          sinceTs,
          untilTs,
          limit: tailLimit,
          granularity: timeframe,
          includeDerivatives,
          strictSince: true,
        });
        if (bridgeJobRange) {
          await this.enqueueGapBridgeJob(
            instrument,
            timeframe,
            bridgeJobRange.startTs,
            bridgeJobRange.endTs,
          );
        }
        if (tailRes.barsIngested > 0) {
          currentView = await this.readPitView(
            {
              instrumentId,
              timeframe,
              cutoffTs: nowTs,
              limitBars: effectiveLimit,
              includeDerivatives: false,
            },
            instrument,
          );
        }
      }

      const internalGaps = findBarGaps(currentView.bars);
      let attemptedGaps = 0;
      const gapLimit = archived
        ? this.maxGapBars
        : Math.min(this.maxGapBars, this.viewingCacheMaxBars);
      for (let i = internalGaps.length - 1; i >= 0 && attemptedGaps < 6; i -= 1) {
        const gap = internalGaps[i]!;
        if (estimateBarsInInterval(gap, timeframe) > this.maxGapBars) {
          continue;
        }
        attemptedGaps += 1;
        const gapRes = await runBoundedBackfill(
          `${streamKey}|manual|gap|${gap.startTs}|${gap.endTs}`,
          {
            instrumentId,
            timeframe,
            sinceTs: gap.startTs,
            untilTs: gap.endTs - 1,
            limit: gapLimit,
            granularity: timeframe,
            includeDerivatives: false,
            strictSince: true,
          },
        );
        if (gapRes.barsIngested > 0) {
          gapsHealed += 1;
        }
      }
    }

    if (healedBarsByTs.size > 0 || !degraded) {
      this.clearBackgroundCatchupRetry(streamKey);
    }
    if (healedBarsByTs.size > 0) {
      this.emitBarsBackfilled({
        instrumentId,
        timeframe,
        bars: Array.from(healedBarsByTs.values()).sort((a, b) => a.tsEvent - b.tsEvent),
        reason: "gap_heal",
      });
    }

    const channelKey = `${instrumentId}:${timeframe}`;
    const channel = this.channels.get(channelKey);
    const feedStatus = this.feedStatuses.get(channelKey);
    let reconnectedStream = false;
    if (channel && !channel.abortController.signal.aborted && !channel.pumpEnded) {
      if (channel.wakeBackoff) {
        channel.wakeBackoff();
        reconnectedStream = true;
      } else if (
        feedStatus &&
        (feedStatus.mode === "RECONNECTING" ||
          feedStatus.mode === "STALE" ||
          feedStatus.mode === "OFFLINE") &&
        channel.abortAttempt
      ) {
        channel.abortAttempt();
        reconnectedStream = true;
      }
    } else if ((!channel || channel.pumpEnded) && feedStatus?.mode === "OFFLINE" && !degraded) {
      this.clearStreamHealthState(channelKey, "manual_refresh_recovered");
    }

    const finalView = await this.readPitView(
      {
        instrumentId,
        timeframe,
        cutoffTs: nowTs,
        limitBars: effectiveLimit,
        includeDerivatives: false,
      },
      instrument,
    );
    const remainingGaps = findBarGaps(finalView.bars).length;

    return {
      instrumentId,
      timeframe,
      barsIngested,
      gapsHealed,
      remainingGaps,
      reconnectedStream,
      degraded,
    };
  }

  async *subscribeDerivatives(
    instrumentId: string,
    kinds: readonly DerivativeKind[] = DERIVATIVE_KINDS,
    signal?: AbortSignalLike,
    options?: DerivativeSubscriptionOptions,
  ): AsyncIterable<DerivativeRecord> {
    this.assertOpen();
    const instrument = this.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }
    const streamFn = this.feed.streamDerivatives;
    if (!streamFn) {
      return;
    }
    const indexOnly = instrument.venue === OKX_VENUE && kinds.length > 0 &&
      kinds.every((kind) => kind === "index_price");
    yield* this.runSupervisedStream(
      `deriv:${instrumentId}`,
      instrument,
      "derivatives",
      indexOnly ? this.okxIndexStaleTimeoutMs : this.derivStaleTimeoutMs,
      (sig) => streamFn.call(this.feed, instrument, kinds, sig),
      (record) =>
        this.persistDerivativeForTier(
          DerivativeRecordSchema.parse(record),
          true,
          options?.persistTarget === "viewing"
            ? "viewing"
            : this.isArchivedInstrument(instrumentId)
              ? "hot"
              : "viewing",
        ),
      signal as AbortSignal | undefined,
      (record) =>
        this.integrityGuard.validateDerivative(DerivativeRecordSchema.parse(record), instrument, {
          isRealtime: true,
        }),
    );
  }

  private async *runSupervisedStream<T extends { readonly tsEvent: number; readonly tsAvailable: number }>(
    streamKey: string,
    instrument: Instrument,
    kind: FeedStreamStatus["kind"],
    staleTimeoutMs: number,
    openStream: (sig?: AbortSignal, onConnected?: () => void) => AsyncIterable<T>,
    onRecord: (record: T) => Promise<void>,
    signal?: AbortSignal,
    shouldAccept: (record: T) => boolean = () => true,
  ): AsyncIterable<T> {
    let reconnectAttempt = 0;
    let lastDisconnectMessage: string | undefined;
    let shouldEmitReconnectStatus = false;
    const effectiveSignal = signal
      ? AbortSignal.any([this.closeAbortController.signal, signal])
      : this.closeAbortController.signal;

    while (!this.closed && !effectiveSignal.aborted) {
      if (reconnectAttempt === 0 || shouldEmitReconnectStatus) {
        const mode = shouldEmitReconnectStatus ? "RECONNECTING" : this.feedMode;
        const message = shouldEmitReconnectStatus ? lastDisconnectMessage : undefined;
        shouldEmitReconnectStatus = false;
        this.updateFeedStatus(streamKey, {
          instrumentId: instrument.instrumentId,
          kind,
          mode,
          reconnectAttempt,
          gapCount: 0,
          ...(message !== undefined ? { message } : {}),
        });
      }

      const attemptController = new AbortController();
      const forwardAbort = (): void => {
        attemptController.abort();
      };
      if (effectiveSignal.aborted) {
        attemptController.abort();
      } else {
        effectiveSignal.addEventListener("abort", forwardAbort, { once: true });
      }

      let lastActivityTs = this.now();
      let lastEventTs: number | undefined;
      let lastAvailableTs: number | undefined;
      let stalledByWatchdog = false;
      let watchdogTimer: ReturnType<typeof setInterval> | null = null;

      if (
        this.feedMode === "LIVE" &&
        staleTimeoutMs > 0 &&
        this.auxStreamWatchdogIntervalMs > 0
      ) {
        const waitForSharedLink = this.createSharedLinkGuard(streamKey);
        watchdogTimer = setInterval(() => {
          if (
            this.closed ||
            effectiveSignal.aborted ||
            attemptController.signal.aborted
          ) {
            return;
          }
          if (waitForSharedLink()) return;
          const silentMs = this.now() - lastActivityTs;
          if (silentMs >= staleTimeoutMs) {
            stalledByWatchdog = true;
            const staleMessage = `${kind} stream silent for ${silentMs}ms (threshold ${staleTimeoutMs}ms); reconnecting`;
            lastDisconnectMessage = staleMessage;
            this.updateFeedStatus(streamKey, {
              instrumentId: instrument.instrumentId,
              kind,
              mode: "STALE",
              ...(lastEventTs !== undefined ? { lastEventTs } : {}),
              ...(lastAvailableTs !== undefined ? { lastAvailableTs } : {}),
              reconnectAttempt,
              gapCount: 0,
              message: staleMessage,
            });
            attemptController.abort(STALE_STREAM_ABORT_REASON);
            if (watchdogTimer !== null) {
              clearInterval(watchdogTimer);
              watchdogTimer = null;
            }
          }
        }, this.auxStreamWatchdogIntervalMs);
        watchdogTimer.unref?.();
      }

      const onConnected = (): void => {
        if (this.closed || effectiveSignal.aborted || attemptController.signal.aborted) {
          return;
        }
        lastActivityTs = this.now();
        if (reconnectAttempt > 0) {
          reconnectAttempt = 0;
          lastDisconnectMessage = undefined;
          this.updateFeedStatus(streamKey, {
            instrumentId: instrument.instrumentId,
            kind,
            mode: this.feedMode,
            ...(lastEventTs !== undefined ? { lastEventTs } : {}),
            ...(lastAvailableTs !== undefined ? { lastAvailableTs } : {}),
            reconnectAttempt: 0,
            gapCount: 0,
          });
        }
      };

      let nextBackoffMs: number | null = null;
      const iter = openStream(attemptController.signal, onConnected)[Symbol.asyncIterator]();
      try {
        while (!this.closed && !effectiveSignal.aborted && !attemptController.signal.aborted) {
          const raced = await raceWithAbort(iter.next(), attemptController.signal);
          if (raced.aborted) {
            break;
          }
          const step = raced.value;
          if (step.done) {
            if (!stalledByWatchdog) {
              return;
            }
            break;
          }
          const record = step.value;
          if (this.closed || effectiveSignal.aborted || attemptController.signal.aborted) {
            return;
          }
          lastActivityTs = this.now();
          reconnectAttempt = 0;
          lastDisconnectMessage = undefined;
          if (!shouldAccept(record)) {
            continue;
          }
          lastEventTs = record.tsEvent;
          lastAvailableTs = record.tsAvailable;
          await onRecord(record);
          this.updateFeedStatus(streamKey, {
            instrumentId: instrument.instrumentId,
            kind,
            mode: this.feedMode,
            lastEventTs: record.tsEvent,
            lastAvailableTs: record.tsAvailable,
            reconnectAttempt: 0,
            gapCount: 0,
          });
          yield record;
        }
      } catch (error) {
        if (this.closed || effectiveSignal.aborted) {
          return;
        }
        if (!stalledByWatchdog) {
          const message = error instanceof Error ? error.message : String(error);
          if (error instanceof UnsupportedDerivativeChannelError) {
            this.clearStreamHealthState(streamKey, "unsupported_derivative_channel");
            this.health.recordComponentCheck({
              componentId: `stream:${streamKey}`,
              sourceLayer: "data-foundation",
              status: "warn",
              venue: instrument.venue,
              instrumentId: instrument.instrumentId,
              streamKey,
              checkedTs: this.now(),
              message,
              details: { advisory: true },
            });
            return;
          }
          if (isExchangeAccessBlockedError(error)) {
            reconnectAttempt = Math.max(reconnectAttempt, 1);
            this.updateFeedStatus(streamKey, {
              instrumentId: instrument.instrumentId,
              kind,
              mode: "OFFLINE",
              reconnectAttempt,
              gapCount: 0,
              message,
            });
            return;
          }
          const retryUntilTs = extractRetryUntilTsFromError(error, this.now());
          lastDisconnectMessage = message;
          if (retryUntilTs !== null) {
            reconnectAttempt = Math.max(reconnectAttempt, 1);
            this.updateFeedStatus(streamKey, {
              instrumentId: instrument.instrumentId,
              kind,
              mode: "RECONNECTING",
              reconnectAttempt,
              gapCount: 0,
              message,
            });
            nextBackoffMs = Math.min(
              2_147_000_000,
              Math.max(this.initialBackoffMs, retryUntilTs - this.now() + 1_000),
            );
          } else {
            reconnectAttempt += 1;
            this.updateFeedStatus(streamKey, {
              instrumentId: instrument.instrumentId,
              kind,
              mode: "RECONNECTING",
              reconnectAttempt,
              gapCount: 0,
              message,
            });
            nextBackoffMs = Math.min(
              this.maxBackoffMs,
              this.initialBackoffMs * (1 << Math.min(reconnectAttempt - 1, 6)),
            );
          }
        }
      } finally {
        if (watchdogTimer !== null) {
          clearInterval(watchdogTimer);
          watchdogTimer = null;
        }
        effectiveSignal.removeEventListener("abort", forwardAbort);
        await iter.return?.().catch(() => {});
      }

      if (this.closed || effectiveSignal.aborted) {
        return;
      }
      if (nextBackoffMs !== null) {
        await sleepWithAbort(nextBackoffMs, effectiveSignal);
        continue;
      }
      if (stalledByWatchdog) {
        reconnectAttempt += 1;
        shouldEmitReconnectStatus = true;
        const backoff = Math.min(
          this.maxBackoffMs,
          this.initialBackoffMs * (1 << Math.min(reconnectAttempt - 1, 6)),
        );
        await sleepWithAbort(backoff, effectiveSignal);
      }
    }
  }

  subscribeRealtime(
    instrumentId: string,
    timeframe: Timeframe,
    options?: RealtimeSubscriptionOptions,
  ): AsyncIterable<MarketTickEvent> {
    this.assertOpen();
    const instrument = this.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }

    const wantArchivePersist = options?.persistTarget !== "viewing";
    const wantPreSubGapHeal = options?.healPreSubscriptionGap !== false;
    const wantDerivGapHeal = options?.healDerivatives !== false;
    const subSignal = options?.signal;

    const key = `${instrumentId}:${timeframe}`;
    const self = this;

    return {
      [Symbol.asyncIterator](): AsyncIterator<MarketTickEvent> {
        if (subSignal?.aborted || self.closed) {
          return {
            async next(): Promise<IteratorResult<MarketTickEvent>> {
              return { value: undefined as unknown as MarketTickEvent, done: true };
            },
            async return(): Promise<IteratorResult<MarketTickEvent>> {
              return { value: undefined as unknown as MarketTickEvent, done: true };
            },
            async throw(err?: unknown): Promise<IteratorResult<MarketTickEvent>> {
              throw err;
            },
          };
        }

        const channel = self.getOrCreateChannel(key);
        if (wantArchivePersist) channel.archivePersistRefCount += 1;
        if (wantPreSubGapHeal) channel.preSubGapHealRefCount += 1;
        if (wantDerivGapHeal) channel.derivGapHealRefCount += 1;
        const queue: MarketTickEvent[] = [];
        let notify: (() => void) | null = null;
        let streamDone = false;
        let cleanedUp = false;

        const wake = () => {
          const fn = notify;
          notify = null;
          fn?.();
        };
        const listener = (tick: MarketTickEvent) => {
          if (cleanedUp) return;
          queue.push(tick);
          options?.onTickBuffered?.(tick);
          wake();
        };
        const onClose = () => {
          streamDone = true;
          wake();
        };
        const cleanup = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          subSignal?.removeEventListener?.("abort", cleanup);
          if (wantArchivePersist) {
            channel.archivePersistRefCount = Math.max(0, channel.archivePersistRefCount - 1);
          }
          if (wantPreSubGapHeal) {
            channel.preSubGapHealRefCount = Math.max(0, channel.preSubGapHealRefCount - 1);
          }
          if (wantDerivGapHeal) {
            channel.derivGapHealRefCount = Math.max(0, channel.derivGapHealRefCount - 1);
          }
          channel.subscribers.delete(listener);
          channel.closeListeners.delete(onClose);
          if (channel.subscribers.size === 0) {
            channel.latestTick = undefined;
            channel.abortController.abort();
            if (self.channels.get(key) === channel) {
              self.channels.delete(key);
              const keepOfflineStatus =
                channel.endedByAccessBlock === true &&
                self.feedStatuses.get(key)?.mode === "OFFLINE";
              if (!keepOfflineStatus) {
                self.clearStreamHealthState(key, "stream_closed");
              }
            }
          }
          if (options?.onTickDiscarded && queue.length > 0) {
            for (const discarded of queue) {
              options.onTickDiscarded(discarded);
            }
          }
          queue.length = 0;
          streamDone = true;
          wake();
        };

        channel.subscribers.add(listener);
        channel.closeListeners.add(onClose);
        subSignal?.addEventListener?.("abort", cleanup, { once: true });

        if (
          channel.pumpStarted &&
          !channel.pumpEnded &&
          channel.latestTick &&
          !channel.abortController.signal.aborted &&
          !self.closed
        ) {
          queue.push(channel.latestTick);
          options?.onTickBuffered?.(channel.latestTick);
        }

        if (!channel.pumpStarted) {
          channel.pumpStarted = true;
          void (async () => {
            const isChannelActive = (): boolean =>
              !self.closed &&
              !channel.abortController.signal.aborted &&
              self.channels.get(key) === channel;
            const shouldWriteArchive = (): boolean =>
              channel.archivePersistRefCount > 0 && self.isArchivedInstrument(instrumentId);
            const shouldHealPreSubGap = (): boolean => channel.preSubGapHealRefCount > 0;
            const shouldHealDerivs = (): boolean =>
              channel.derivGapHealRefCount > 0 && instrument.contractType === "perpetual";
            let sessionLiveInitialized = false;
            let lastClosedTsEvent = shouldHealPreSubGap()
              ? (shouldWriteArchive()
                  ? self.getMaxPersistedBarTs(instrumentId, timeframe)
                  : self.viewingCache.getMaxBarTsEvent(instrumentId, timeframe)) ?? -1
              : -1;
            let reconnectAttempt = 0;
            let gapCount = 0;
            type GapWindow = { sinceTs: number; untilTs: number; barsOnly: boolean };
            const pendingGapWindows: GapWindow[] = [];
            const barRevisionKey = (bar: BarRecord): string =>
              `${bar.tsEvent}|${bar.sourceTsAvailable ?? bar.tsAvailable}|${bar.revision ?? 1}`;
            const deferredClosedBars = new Map<string, BarRecord>();
            const persistedByEvent = new Map<number, BarVersionWatermark>();
            const MAX_PERSISTED_EVENT_WATERMARKS = 4096;
            const recordPersistedBarWatermark = (bar: BarRecord): void => {
              const next = toBarVersion(bar);
              const prev = persistedByEvent.get(bar.tsEvent);
              if (!prev || compareBarVersion(next, prev) > 0) {
                persistedByEvent.set(bar.tsEvent, next);
                if (persistedByEvent.size > MAX_PERSISTED_EVENT_WATERMARKS) {
                  let protectedTsEvents: Set<number> | null = null;
                  if (deferredClosedBars.size > 0) {
                    protectedTsEvents = new Set<number>();
                    for (const deferredBar of deferredClosedBars.values()) {
                      protectedTsEvents.add(deferredBar.tsEvent);
                    }
                  }
                  while (persistedByEvent.size > MAX_PERSISTED_EVENT_WATERMARKS) {
                    let oldestKey: number | undefined;
                    for (const key of persistedByEvent.keys()) {
                      if (protectedTsEvents?.has(key)) {
                        continue;
                      }
                      if (oldestKey === undefined || key < oldestKey) {
                        oldestKey = key;
                      }
                    }
                    if (oldestKey === undefined) {
                      break;
                    }
                    persistedByEvent.delete(oldestKey);
                  }
                }
              }
            };
            const resolveClosedBarForAccept = async (
              bar: BarRecord,
            ): Promise<BarRecord | null> => {
              const prev = persistedByEvent.get(bar.tsEvent);
              if (prev) {
                return compareBarVersion(toBarVersion(bar), prev) > 0 ? bar : null;
              }
              if (bar.tsEvent <= lastClosedTsEvent && (bar.revision ?? 1) <= 1) {
                const stored = await self.lookupLatestStoredBar(
                  instrumentId,
                  timeframe,
                  bar.tsEvent,
                  shouldWriteArchive(),
                );
                if (!stored) {
                  return bar;
                }
                const hasNewerSourceTs =
                  bar.sourceTsAvailable !== undefined &&
                  stored.sourceTsAvailable !== undefined &&
                  bar.sourceTsAvailable > stored.sourceTsAvailable;
                const hasOlderSourceTs =
                  bar.sourceTsAvailable !== undefined &&
                  stored.sourceTsAvailable !== undefined &&
                  bar.sourceTsAvailable < stored.sourceTsAvailable;
                if (hasOlderSourceTs) {
                  return null;
                }
                const hasNewerTsAvailable = bar.tsAvailable > stored.tsAvailable;
                const hasPayloadChange = barPayloadSignature(bar) !== barPayloadSignature(stored);
                if (!hasNewerSourceTs && !hasNewerTsAvailable && !hasPayloadChange) {
                  return null;
                }
                const nextRevision = Math.max((stored.revision ?? 1) + 1, bar.revision ?? 1);
                return { ...bar, revision: nextRevision };
              }
              return bar;
            };
            const compareDeferredEntries = (a: BarRecord, b: BarRecord): number =>
              a.tsEvent - b.tsEvent || compareBarVersion(toBarVersion(a), toBarVersion(b));
            const sortedDeferredKeys = (): string[] =>
              Array.from(deferredClosedBars.entries())
                .sort(([, a], [, b]) => compareDeferredEntries(a, b))
                .map(([entryKey]) => entryKey);
            const MAX_DEFERRED_CLOSED_BARS = DEFAULT_MAX_GAP_BARS;
            let gapRetryTimer: ReturnType<typeof setTimeout> | null = null;
            let gapRetryAttempt = 0;
            let rateLimitRetryCount = 0;
            let gapFlushInFlight: Promise<void> | null = null;
            let lastBackfilledBar: BarRecord | undefined;
            let gapFlushRequested = false;
            let gapBackfillAccessBlocked = false;
            let gapBackfillAccessBlockedMessage: string | undefined;
            let deferredPersistAnomalyActive = false;
            let deferredOverflowAnomalyActive = false;
            let deferredQueueVersion = 0;
            let inBackoff = false;
            let receivedTickInAttempt = false;
            let markedStaleInAttempt = false;
            let awaitingSharedRecovery = false;
            let stalledByWatchdog = false;
            const MAX_PENDING_GAP_WINDOWS = 16;
            const MAX_RATE_LIMIT_GAP_RETRIES = 6;

            const isWsStreamHealthy = (): boolean =>
              !inBackoff &&
              !gapBackfillAccessBlocked &&
              !markedStaleInAttempt &&
              !awaitingSharedRecovery &&
              !stalledByWatchdog &&
              (receivedTickInAttempt || reconnectAttempt === 0);

            const reportDeferredPersistError = (error: unknown, barTsEvent?: number): void => {
              const message = error instanceof Error ? error.message : String(error);
              const venue =
                self.tryResolveInstrument(instrumentId)?.venue ??
                extractVenueFromInstrumentId(instrumentId);
              deferredPersistAnomalyActive = true;
              self.health.reportAnomaly({
                code: "STORAGE_PERSIST_FAILED",
                category: "storage",
                severity: "error",
                transient: false,
                sourceLayer: "data-foundation",
                ...(venue !== undefined ? { venue } : {}),
                instrumentId,
                streamKey: key,
                ts: self.now(),
                message:
                  barTsEvent !== undefined
                    ? `Failed to persist deferred closed bar for ${key} at ${barTsEvent}: ${message}`
                    : `Deferred gap flush failed for ${key}: ${message}`,
                metadata: {
                  componentId: `storage:${key}`,
                  ...(barTsEvent !== undefined ? { barTsEvent } : {}),
                },
              });
            };

            const resolveDeferredPersistAnomalyIfActive = (): void => {
              if (!deferredPersistAnomalyActive) {
                return;
              }
              deferredPersistAnomalyActive = false;
              const venue =
                self.tryResolveInstrument(instrumentId)?.venue ??
                extractVenueFromInstrumentId(instrumentId);
              self.health.resolveAnomaly({
                code: "STORAGE_PERSIST_FAILED",
                ...(venue !== undefined ? { venue } : {}),
                instrumentId,
                streamKey: key,
                ts: self.now(),
                reason: "deferred_persist_succeeded",
              });
            };

            const resolveDeferredOverflowAnomalyIfActive = (): void => {
              if (!deferredOverflowAnomalyActive) {
                return;
              }
              deferredOverflowAnomalyActive = false;
              const venue =
                self.tryResolveInstrument(instrumentId)?.venue ??
                extractVenueFromInstrumentId(instrumentId);
              self.health.resolveAnomaly({
                code: "STORAGE_DEFERRED_BAR_OVERFLOW",
                ...(venue !== undefined ? { venue } : {}),
                instrumentId,
                streamKey: key,
                ts: self.now(),
                reason: "deferred_queue_drained",
              });
            };

            const clearGapRetryTimer = (): void => {
              if (gapRetryTimer !== null) {
                clearTimeout(gapRetryTimer);
                gapRetryTimer = null;
              }
            };

            const enqueuePendingGapWindow = (sinceTs: number, untilTs: number, barsOnly = false): void => {
              if (untilTs < sinceTs) {
                return;
              }
              let mergedSince = sinceTs;
              let mergedUntil = untilTs;
              let i = 0;
              while (i < pendingGapWindows.length) {
                const win = pendingGapWindows[i]!;
                const overlapsOrAdjacent =
                  mergedSince <= barCloseTs(win.untilTs, timeframe) &&
                  win.sinceTs <= barCloseTs(mergedUntil, timeframe);
                if (overlapsOrAdjacent) {
                  if (win.sinceTs <= mergedSince && win.untilTs >= mergedUntil) return;
                  barsOnly = barsOnly && win.barsOnly;
                  mergedSince = Math.min(mergedSince, win.sinceTs);
                  mergedUntil = Math.max(mergedUntil, win.untilTs);
                  pendingGapWindows.splice(i, 1);
                  continue;
                }
                i += 1;
              }
              pendingGapWindows.push({ sinceTs: mergedSince, untilTs: mergedUntil, barsOnly });
              pendingGapWindows.sort((a, b) => a.sinceTs - b.sinceTs);
              if (pendingGapWindows.length > MAX_PENDING_GAP_WINDOWS) {
                pendingGapWindows.splice(0, pendingGapWindows.length - MAX_PENDING_GAP_WINDOWS);
              }
            };

            const subtractPendingGapRange = (coveredSinceTs: number, coveredUntilTs: number): void => {
              if (coveredUntilTs < coveredSinceTs || pendingGapWindows.length === 0) {
                return;
              }
              const nextWindows: GapWindow[] = [];
              for (const win of pendingGapWindows) {
                if (win.untilTs < coveredSinceTs || win.sinceTs > coveredUntilTs) {
                  nextWindows.push(win);
                  continue;
                }
                if (win.sinceTs < coveredSinceTs) {
                  const leftUntil = stepBarWindowStart(coveredSinceTs, timeframe, 1);
                  if (leftUntil >= win.sinceTs) {
                    nextWindows.push({ ...win, untilTs: leftUntil });
                  }
                }
                if (win.untilTs > coveredUntilTs) {
                  const rightSince = barCloseTs(coveredUntilTs, timeframe);
                  if (rightSince <= win.untilTs) {
                    nextWindows.push({ ...win, sinceTs: rightSince });
                  }
                }
              }
              pendingGapWindows.length = 0;
              for (const w of nextWindows) {
                enqueuePendingGapWindow(w.sinceTs, w.untilTs, w.barsOnly);
              }
              if (pendingGapWindows.length === 0) {
                clearGapRetryTimer();
                gapRetryAttempt = 0;
                rateLimitRetryCount = 0;
              }
            };

            const pruneGapWindowsFromStorage = (): void => {
              if (pendingGapWindows.length === 0) {
                return;
              }
              let covered: readonly BarCoverageInterval[];
              if (shouldWriteArchive()) {
                let minSince = pendingGapWindows[0]!.sinceTs;
                let maxUntil = pendingGapWindows[0]!.untilTs;
                for (let i = 1; i < pendingGapWindows.length; i += 1) {
                  const w = pendingGapWindows[i]!;
                  if (w.sinceTs < minSince) minSince = w.sinceTs;
                  if (w.untilTs > maxUntil) maxUntil = w.untilTs;
                }
                const hotRows = self.hotStore.readBarsInEventRange(
                  instrumentId,
                  timeframe,
                  minSince,
                  maxUntil,
                  Number.MAX_SAFE_INTEGER,
                );
                covered = mergeCoverageIntervals([
                  ...self.manifestStore.getBarCoverage(instrumentId, timeframe),
                  ...deriveCoverageFromBars(hotRows.map((row) => row.bar)),
                ]);
              } else {
                covered = self.viewingCache.getBarCoverage(instrumentId, timeframe);
              }
              const remaining: GapWindow[] = [];
              for (const win of pendingGapWindows) {
                const targetEndTs = barCloseTs(win.untilTs, timeframe);
                const missing = subtractCoverageIntervals(
                  { startTs: win.sinceTs, endTs: targetEndTs },
                  covered,
                );
                for (const gap of missing) {
                  const gapUntilTs = stepBarWindowStart(gap.endTs, timeframe, 1);
                  if (gapUntilTs >= gap.startTs) {
                    remaining.push({ ...win, sinceTs: gap.startTs, untilTs: gapUntilTs });
                  }
                }
              }
              pendingGapWindows.length = 0;
              for (const w of remaining) {
                enqueuePendingGapWindow(w.sinceTs, w.untilTs, w.barsOnly);
              }
              if (pendingGapWindows.length === 0) {
                clearGapRetryTimer();
                gapRetryAttempt = 0;
                rateLimitRetryCount = 0;
              }
            };

            const syncLastClosedAndPruneGaps = (): void => {
              if (!shouldHealPreSubGap() && !sessionLiveInitialized) {
                return;
              }
              const refreshedMaxTs = shouldWriteArchive()
                ? self.getMaxPersistedBarTs(instrumentId, timeframe)
                : self.viewingCache.getMaxBarTsEvent(instrumentId, timeframe);
              if (refreshedMaxTs !== null && refreshedMaxTs > lastClosedTsEvent) {
                lastClosedTsEvent = refreshedMaxTs;
              }
              pruneGapWindowsFromStorage();
            };

            const scheduleGapRetry = (retryUntilTs?: number): void => {
              if (
                gapBackfillAccessBlocked ||
                !isChannelActive() ||
                (pendingGapWindows.length === 0 && deferredClosedBars.size === 0) ||
                gapRetryTimer !== null
              ) {
                return;
              }
              const nowTs = self.now();
              let delayMs: number;
              if (retryUntilTs !== undefined && retryUntilTs > nowTs) {
                if (rateLimitRetryCount >= MAX_RATE_LIMIT_GAP_RETRIES) {
                  return;
                }
                rateLimitRetryCount += 1;
                delayMs = Math.max(self.gapRetryBaseMs, retryUntilTs - nowTs + 250);
              } else {
                if (gapRetryAttempt >= self.gapRetryMaxAttempts) {
                  return;
                }
                delayMs = Math.min(
                  self.gapRetryMaxMs,
                  self.gapRetryBaseMs * (1 << Math.min(gapRetryAttempt, 4)),
                );
                gapRetryAttempt += 1;
              }
              gapRetryTimer = setTimeout(() => {
                gapRetryTimer = null;
                void flushPendingGaps().catch(reportDeferredPersistError);
              }, delayMs);
              gapRetryTimer.unref?.();
            };

            const retainEvictedDeferredBar = (evictedBar: BarRecord): void => {
              const venue =
                self.tryResolveInstrument(instrumentId)?.venue ??
                extractVenueFromInstrumentId(instrumentId);
              if (shouldWriteArchive()) {
                const targetTs = Math.max(
                  evictedBar.tsEvent,
                  pendingGapWindows[pendingGapWindows.length - 1]?.untilTs ?? evictedBar.tsEvent,
                );
                const { clampedStart, bridgeJobRange } = self.computeGapBridgeBounds(
                  evictedBar.tsEvent,
                  targetTs,
                  timeframe,
                );
                if (bridgeJobRange) {
                  gapCount += 1;
                  void self.enqueueGapBridgeJob(
                    instrument,
                    timeframe,
                    bridgeJobRange.startTs,
                    bridgeJobRange.endTs,
                  );
                }
                if (evictedBar.tsEvent >= clampedStart) {
                  enqueuePendingGapWindow(evictedBar.tsEvent, evictedBar.tsEvent);
                }
              } else {
                enqueuePendingGapWindow(evictedBar.tsEvent, evictedBar.tsEvent);
              }
              deferredOverflowAnomalyActive = true;
              self.health.reportAnomaly({
                code: "STORAGE_DEFERRED_BAR_OVERFLOW",
                category: "storage",
                severity: "warn",
                transient: false,
                sourceLayer: "data-foundation",
                ...(venue !== undefined ? { venue } : {}),
                instrumentId,
                streamKey: key,
                ts: self.now(),
                message: `Deferred closed-bar queue exceeded ${MAX_DEFERRED_CLOSED_BARS} entries for ${key}; expanding gap-heal bounds to cover tsEvent=${evictedBar.tsEvent}`,
                metadata: {
                  componentId: `storage:${key}`,
                  evictedTsEvent: evictedBar.tsEvent,
                  evictedRevision: evictedBar.revision ?? 1,
                  maxDeferredBars: MAX_DEFERRED_CLOSED_BARS,
                  deferredCount: deferredClosedBars.size,
                },
              });
            };

            const queueDeferredClosedBar = async (bar: BarRecord): Promise<void> => {
              const acceptedBar = await resolveClosedBarForAccept(bar);
              if (!acceptedBar || !isChannelActive()) {
                return;
              }
              deferredClosedBars.set(barRevisionKey(acceptedBar), acceptedBar);
              deferredQueueVersion += 1;
              while (deferredClosedBars.size > MAX_DEFERRED_CLOSED_BARS) {
                const oldestKey = sortedDeferredKeys()[0];
                if (oldestKey === undefined) break;
                const evictedBar = deferredClosedBars.get(oldestKey);
                deferredClosedBars.delete(oldestKey);
                if (evictedBar) {
                  retainEvictedDeferredBar(evictedBar);
                }
              }
            };

            const drainDeferredClosedBars = async (
              maxCompletedUntilTs: number,
            ): Promise<{
              readonly enqueuedNewGap: boolean;
              readonly persistFailed: boolean;
              readonly errorMessage?: string;
            }> => {
              let enqueuedNewGap = false;
              let persistFailed = false;
              let errorMessage: string | undefined;
              let orderedKeys: string[] = [];
              let orderedIdx = 0;
              let observedVersion = -1;
              while (
                deferredClosedBars.size > 0 &&
                pendingGapWindows.length === 0 &&
                isChannelActive() &&
                !gapBackfillAccessBlocked
              ) {
                if (observedVersion !== deferredQueueVersion || orderedIdx >= orderedKeys.length) {
                  orderedKeys = sortedDeferredKeys();
                  orderedIdx = 0;
                  observedVersion = deferredQueueVersion;
                }
                const nextKey = orderedKeys[orderedIdx++]!;
                const bar = deferredClosedBars.get(nextKey);
                if (!bar) {
                  continue;
                }
                const nextTs = bar.tsEvent;
                const acceptedBar = await resolveClosedBarForAccept(bar);
                if (!isChannelActive() || gapBackfillAccessBlocked) {
                  return { enqueuedNewGap: false, persistFailed: false };
                }
                if (!acceptedBar) {
                  deferredClosedBars.delete(nextKey);
                  continue;
                }
                const barPriorTs = stepBarWindowStart(nextTs, timeframe, 1);
                if (
                  lastClosedTsEvent >= 0 &&
                  nextTs > barCloseTs(lastClosedTsEvent, timeframe) &&
                  barPriorTs > maxCompletedUntilTs
                ) {
                  const rawStart = barCloseTs(lastClosedTsEvent, timeframe);
                  const writeArchive = shouldWriteArchive();
                  if (writeArchive) {
                    const { clampedStart, bridgeJobRange } = self.computeGapBridgeBounds(
                      rawStart,
                      barPriorTs,
                      timeframe,
                    );
                    if (bridgeJobRange) {
                      gapCount += 1;
                      void self.enqueueGapBridgeJob(
                        instrument,
                        timeframe,
                        bridgeJobRange.startTs,
                        bridgeJobRange.endTs,
                      );
                    }
                    enqueuePendingGapWindow(clampedStart, barPriorTs);
                  } else {
                    const recentSince = self.computeViewingWindowSince(
                      barCloseTs(barPriorTs, timeframe),
                      timeframe,
                      self.viewingCacheMaxBars,
                    );
                    const sinceTs = Math.max(rawStart, recentSince);
                    if (sinceTs <= barPriorTs) {
                      enqueuePendingGapWindow(sinceTs, barPriorTs);
                    }
                  }
                  if (pendingGapWindows.length > 0) {
                    enqueuedNewGap = true;
                    break;
                  }
                }
                try {
                  await self.persistClosedBarForTier(
                    acceptedBar,
                    shouldWriteArchive() ? "hot" : "viewing",
                  );
                } catch (error) {
                  persistFailed = true;
                  errorMessage = error instanceof Error ? error.message : String(error);
                  reportDeferredPersistError(error, nextTs);
                  break;
                }
                deferredClosedBars.delete(nextKey);
                recordPersistedBarWatermark(acceptedBar);
                if (!isChannelActive() || gapBackfillAccessBlocked) {
                  return { enqueuedNewGap: false, persistFailed: false };
                }
                if (nextTs > lastClosedTsEvent) {
                  lastClosedTsEvent = nextTs;
                }
              }
              if (!persistFailed && deferredClosedBars.size === 0) {
                resolveDeferredPersistAnomalyIfActive();
                if (pendingGapWindows.length === 0) {
                  resolveDeferredOverflowAnomalyIfActive();
                }
              }
              return {
                enqueuedNewGap,
                persistFailed,
                ...(errorMessage !== undefined ? { errorMessage } : {}),
              };
            };

            const flushPendingGaps = async (): Promise<void> => {
              // Live ticks can extend the window, but cannot bypass a pending retry or Retry-After.
              if (gapBackfillAccessBlocked || gapRetryTimer !== null) {
                return;
              }
              if (gapFlushInFlight !== null) {
                gapFlushRequested = true;
                await gapFlushInFlight;
                return;
              }
              gapFlushInFlight = (async () => {
                let failed = false;
                let blockedError: unknown = null;
                let lastErrorMessage: string | undefined;
                let rateLimitRetryUntilTs: number | undefined;
                let maxCompletedUntilTs = -1;
                let drainedEnqueuedGap = false;
                let drainPersistFailed = false;
                do {
                  gapFlushRequested = false;
                  drainedEnqueuedGap = false;
                  drainPersistFailed = false;
                  failed = false;
                  rateLimitRetryUntilTs = undefined;
                  while (
                    pendingGapWindows.length > 0 &&
                    isChannelActive() &&
                    !gapBackfillAccessBlocked
                  ) {
                    const win = pendingGapWindows[0]!;
                    const fetchedSince = win.sinceTs;
                    const fetchedUntil = win.untilTs;
                    if (isWsStreamHealthy()) {
                      self.updateFeedStatus(key, {
                        instrumentId,
                        timeframe,
                        kind: "bars",
                        mode: "BACKFILLING",
                        lastEventTs: lastClosedTsEvent >= 0 ? lastClosedTsEvent : undefined,
                        reconnectAttempt,
                        gapCount,
                        message: `Backfilling gap [${fetchedSince}..${fetchedUntil}]`,
                      });
                    }
                    try {
                      const writeArchive = shouldWriteArchive();
                      const estGapBars = Math.max(
                        1,
                        estimateBarsInInterval(
                          { startTs: fetchedSince, endTs: barCloseTs(fetchedUntil, timeframe) },
                          timeframe,
                        ),
                      );
                      const res = await self.backfillIntoTarget(
                        {
                          instrumentId,
                          timeframe,
                          sinceTs: fetchedSince,
                          untilTs: fetchedUntil,
                          limit: writeArchive
                            ? self.maxGapBars
                            : Math.min(self.maxGapBars, self.viewingCacheMaxBars, estGapBars),
                          includeDerivatives: !win.barsOnly && shouldHealDerivs(),
                          strictSince: true,
                          signal: channel.abortController.signal,
                          shouldContinue: () =>
                            isChannelActive() &&
                            !gapBackfillAccessBlocked &&
                            (!writeArchive || shouldWriteArchive()),
                        },
                        writeArchive ? "hot" : "viewing",
                      );
                      if (!isChannelActive() || gapBackfillAccessBlocked) {
                        return;
                      }
                      if (!res.degraded) {
                        subtractPendingGapRange(fetchedSince, fetchedUntil);
                        if (fetchedUntil > maxCompletedUntilTs) {
                          maxCompletedUntilTs = fetchedUntil;
                        }
                      }
                      if (res.closedBars.length > 0) {
                        for (const closedBar of res.closedBars) {
                          recordPersistedBarWatermark(closedBar);
                          if (
                            !lastBackfilledBar ||
                            closedBar.tsEvent > lastBackfilledBar.tsEvent ||
                            (closedBar.tsEvent === lastBackfilledBar.tsEvent &&
                              compareBarVersion(
                                toBarVersion(closedBar),
                                toBarVersion(lastBackfilledBar),
                              ) > 0)
                          ) {
                            lastBackfilledBar = closedBar;
                          }
                          if (closedBar.tsEvent > lastClosedTsEvent) {
                            lastClosedTsEvent = closedBar.tsEvent;
                          }
                        }
                        self.emitBarsBackfilled({
                          instrumentId,
                          timeframe,
                          bars: res.closedBars,
                          reason: "gap_heal",
                        });
                      }
                      if (res.degraded) {
                        failed = true;
                        lastErrorMessage = "Gap backfill degraded; retrying";
                        break;
                      }
                    } catch (error) {
                      if (isExchangeAccessBlockedError(error)) {
                        // Decision A1: keep live WS streaming when REST gap backfill hits 451/403,
                        // halt gap retries, report access-block anomaly, and block post-gap closed-bar
                        // persistence so no sandwich gaps enter hot/viewing/cold stores.
                        blockedError = error;
                        gapBackfillAccessBlocked = true;
                        gapBackfillAccessBlockedMessage =
                          error instanceof Error ? error.message : String(error);
                        pendingGapWindows.length = 0;
                        deferredClosedBars.clear();
                        clearGapRetryTimer();
                        const blockedStatus = parseExchangeAccessBlockedStatus(error);
                        const blockedCode: ExchangeAccessErrorCode =
                          error instanceof ExchangeAccessBlockedError
                            ? error.code
                            : blockedStatus === 403
                              ? "EXCHANGE_ACCESS_FORBIDDEN"
                              : "EXCHANGE_GEO_BLOCKED";
                        const blockedVenue =
                          (error instanceof ExchangeAccessBlockedError ? error.venue : undefined) ??
                          self.tryResolveInstrument(instrumentId)?.venue ??
                          extractVenueFromInstrumentId(instrumentId);
                        self.health.reportAnomaly({
                          code: blockedCode,
                          category: "network",
                          severity: "error",
                          transient: false,
                          sourceLayer: "data-foundation",
                          ...(blockedVenue !== undefined ? { venue: blockedVenue } : {}),
                          instrumentId,
                          streamKey: key,
                          ts: self.now(),
                          message: gapBackfillAccessBlockedMessage,
                          metadata: {
                            componentId: `stream:${key}`,
                            kind: "bars",
                            ...(blockedStatus !== null ? { status: blockedStatus } : {}),
                            ...(error instanceof ExchangeAccessBlockedError
                              ? { scope: error.scope }
                              : {}),
                            phase: "gap_backfill",
                          },
                        });
                        self.updateFeedStatus(key, {
                          instrumentId,
                          timeframe,
                          kind: "bars",
                          mode: "STALE",
                          lastEventTs: lastClosedTsEvent >= 0 ? lastClosedTsEvent : undefined,
                          reconnectAttempt,
                          gapCount,
                          message: gapBackfillAccessBlockedMessage,
                        });
                        break;
                      }
                      const retryUntil = extractRetryUntilTsFromError(error, self.now());
                      if (retryUntil !== null) {
                        rateLimitRetryUntilTs = retryUntil;
                      }
                      lastErrorMessage = error instanceof Error ? error.message : String(error);
                      failed = true;
                      break; // Keep in pendingGapWindows and retry via bounded backoff timer
                    }
                  }
                  if (
                    blockedError === null &&
                    !gapBackfillAccessBlocked &&
                    !failed &&
                    pendingGapWindows.length === 0 &&
                    deferredClosedBars.size > 0
                  ) {
                    const drainResult = await drainDeferredClosedBars(maxCompletedUntilTs);
                    drainedEnqueuedGap = drainResult.enqueuedNewGap;
                    drainPersistFailed = drainResult.persistFailed;
                    if (drainPersistFailed) {
                      failed = true;
                      lastErrorMessage =
                        drainResult.errorMessage ?? "Failed to persist deferred closed bar";
                    }
                  }
                } while (
                  blockedError === null &&
                  !gapBackfillAccessBlocked &&
                  (gapFlushRequested || drainedEnqueuedGap) &&
                  isChannelActive() &&
                  pendingGapWindows.length > 0 &&
                  !failed
                );
                if (blockedError !== null || gapBackfillAccessBlocked) {
                  return;
                }
                if (pendingGapWindows.length === 0 && !drainPersistFailed) {
                  if (deferredClosedBars.size === 0) {
                    resolveDeferredOverflowAnomalyIfActive();
                  }
                  gapRetryAttempt = 0;
                  rateLimitRetryCount = 0;
                  clearGapRetryTimer();
                  if (
                    isChannelActive() &&
                    isWsStreamHealthy() &&
                    self.feedStatuses.get(key)?.mode === "BACKFILLING"
                  ) {
                    self.updateFeedStatus(key, {
                      instrumentId,
                      timeframe,
                      kind: "bars",
                      mode: self.feedMode,
                      lastEventTs: lastClosedTsEvent >= 0 ? lastClosedTsEvent : undefined,
                      reconnectAttempt: 0,
                      gapCount,
                    });
                  }
                } else if (isChannelActive()) {
                  if (self.feedStatuses.get(key)?.mode === "BACKFILLING") {
                    self.updateFeedStatus(key, {
                      instrumentId,
                      timeframe,
                      kind: "bars",
                      mode: "STALE",
                      lastEventTs: lastClosedTsEvent >= 0 ? lastClosedTsEvent : undefined,
                      reconnectAttempt,
                      gapCount,
                      message: lastErrorMessage ?? "Gap backfill degraded; retrying",
                    });
                  }
                  scheduleGapRetry(rateLimitRetryUntilTs);
                }
              })().finally(() => {
                gapFlushInFlight = null;
              });
              await gapFlushInFlight;
            };

            const enqueueGapAndFlush = (
              tickTsEvent: number,
              replaySinceTs?: number,
            ): Promise<void> => {
              if (!isChannelActive() || gapBackfillAccessBlocked) {
                return Promise.resolve();
              }
              // Hub derivative channels recover their own replay gaps.
              const barsOnly = replaySinceTs !== undefined;
              const rawStart = replaySinceTs ?? barCloseTs(lastClosedTsEvent, timeframe);
              // The event is already a bar boundary on the feed's own grid.
              // Preserve its offset for fixed intervals and UTC month steps for 1M.
              const targetTs = stepBarWindowStart(tickTsEvent, timeframe, 1);
              if (targetTs < rawStart) {
                return Promise.resolve();
              }
              const writeArchive = shouldWriteArchive();
              if (writeArchive) {
                const { clampedStart, bridgeJobRange } = self.computeGapBridgeBounds(
                  rawStart,
                  targetTs,
                  timeframe,
                );
                if (bridgeJobRange) {
                  gapCount += 1;
                }
                enqueuePendingGapWindow(clampedStart, targetTs, barsOnly);
                const flushPromise = flushPendingGaps();
                if (bridgeJobRange) {
                  return flushPromise.then(async () => {
                    if (!isChannelActive() || gapBackfillAccessBlocked || !shouldWriteArchive()) {
                      return;
                    }
                    await self.enqueueGapBridgeJob(
                      instrument,
                      timeframe,
                      bridgeJobRange.startTs,
                      bridgeJobRange.endTs,
                    );
                  });
                }
                return flushPromise;
              }
              const recentSince = self.computeViewingWindowSince(
                barCloseTs(targetTs, timeframe),
                timeframe,
                self.viewingCacheMaxBars,
              );
              const sinceTs = Math.max(rawStart, recentSince);
              if (sinceTs > targetTs) {
                return Promise.resolve();
              }
              enqueuePendingGapWindow(sinceTs, targetTs, barsOnly);
              return flushPendingGaps();
            };

            try {
              const sleepBackoff = async (ms: number): Promise<boolean> => {
                if (ms <= 0) {
                  return false;
                }
                const wakeController = new AbortController();
                let woken = false;
                const forwardParentAbort = (): void => {
                  wakeController.abort();
                };
                if (channel.abortController.signal.aborted) {
                  wakeController.abort();
                } else {
                  channel.abortController.signal.addEventListener("abort", forwardParentAbort, {
                    once: true,
                  });
                }
                channel.wakeBackoff = () => {
                  woken = true;
                  wakeController.abort();
                };
                inBackoff = true;
                try {
                  await sleepWithAbort(ms, wakeController.signal);
                } finally {
                  inBackoff = false;
                  channel.wakeBackoff = undefined;
                  channel.abortController.signal.removeEventListener("abort", forwardParentAbort);
                }
                return woken;
              };

              while (isChannelActive()) {
                const mode: FeedConnectionMode =
                  reconnectAttempt > 0
                    ? "RECONNECTING"
                    : gapBackfillAccessBlocked
                      ? "STALE"
                      : self.feedMode;
                self.updateFeedStatus(key, {
                  instrumentId,
                  timeframe,
                  kind: "bars",
                  mode,
                  lastEventTs: lastClosedTsEvent >= 0 ? lastClosedTsEvent : undefined,
                  reconnectAttempt,
                  gapCount,
                  ...(gapBackfillAccessBlocked && gapBackfillAccessBlockedMessage !== undefined
                    ? { message: gapBackfillAccessBlockedMessage }
                    : {}),
                });

                const attemptController = new AbortController();
                let manualReconnectRequested = false;
                channel.abortAttempt = () => {
                  manualReconnectRequested = true;
                  attemptController.abort(MANUAL_RECONNECT_ABORT_REASON);
                };
                const forwardAbort = (): void => {
                  attemptController.abort();
                };
                if (channel.abortController.signal.aborted) {
                  attemptController.abort();
                } else {
                  channel.abortController.signal.addEventListener("abort", forwardAbort, {
                    once: true,
                  });
                }

                const attemptStartedAt = self.now();
                receivedTickInAttempt = false;
                markedStaleInAttempt = false;
                stalledByWatchdog = false;
                let lastTickAvailableTs: number | undefined;
                let lastTickMarkPriceValue: string | undefined;
                let highestSeenBarTsEvent = lastClosedTsEvent;
                let lastIntraBarGapCheckTsEvent = -1;
                let watchdogTimer: ReturnType<typeof setInterval> | null = null;

                awaitingSharedRecovery = false;
                const recoverStalledStream = (): void => {
                  awaitingSharedRecovery = self.feed.probeBarConnection?.(instrument, timeframe) ?? false;
                  if (!awaitingSharedRecovery) {
                    stalledByWatchdog = true;
                    attemptController.abort(STALE_STREAM_ABORT_REASON);
                  }
                };

                if (self.feedMode === "LIVE" && self.barStreamWatchdogIntervalMs > 0) {
                  const waitForSharedLink = self.createSharedLinkGuard(key);
                  watchdogTimer = setInterval(() => {
                    if (!isChannelActive() || attemptController.signal.aborted) {
                      return;
                    }
                    if (waitForSharedLink()) return;
                    if (awaitingSharedRecovery) {
                      recoverStalledStream();
                      return;
                    }
                    const nowTs = self.now();
                    const transportAlive =
                      self.feed.isBarTransportAlive?.(instrument, timeframe) === true;
                    if (receivedTickInAttempt) {
                      const deadline =
                        highestSeenBarTsEvent > lastClosedTsEvent
                          ? barCloseTs(highestSeenBarTsEvent, timeframe) +
                            self.barStreamCloseGraceMs
                          : lastClosedTsEvent >= 0
                            ? barCloseTs(barCloseTs(lastClosedTsEvent, timeframe), timeframe) +
                              self.barStreamCloseGraceMs
                            : undefined;
                      if (deadline !== undefined && nowTs >= deadline) {
                        markedStaleInAttempt = true;
                        self.updateFeedStatus(key, {
                          instrumentId,
                          timeframe,
                          kind: "bars",
                          mode: "STALE",
                          lastEventTs:
                            highestSeenBarTsEvent >= 0 ? highestSeenBarTsEvent : undefined,
                          lastAvailableTs: lastTickAvailableTs,
                          reconnectAttempt,
                          gapCount,
                          message: "Missed bar close; catching up and reconnecting",
                        });
                        recoverStalledStream();
                        return;
                      }

                      if (transportAlive) {
                        return;
                      }

                      const currentMark = self.latestDerivativesByInstrument
                        .get(instrumentId)
                        ?.get("mark_price");
                      const markActiveAfterBarSilence =
                        self.barStreamMidBarStaleMs > 0 &&
                        lastTickAvailableTs !== undefined &&
                        nowTs - lastTickAvailableTs >= self.barStreamMidBarStaleMs &&
                        currentMark !== undefined &&
                        currentMark.tsAvailable >=
                          lastTickAvailableTs + Math.floor(self.barStreamMidBarStaleMs / 2) &&
                        (lastTickMarkPriceValue === undefined ||
                          currentMark.value !== lastTickMarkPriceValue);
                      if (markActiveAfterBarSilence) {
                        markedStaleInAttempt = true;
                        self.updateFeedStatus(key, {
                          instrumentId,
                          timeframe,
                          kind: "bars",
                          mode: "STALE",
                          lastEventTs:
                            highestSeenBarTsEvent >= 0 ? highestSeenBarTsEvent : undefined,
                          lastAvailableTs: lastTickAvailableTs,
                          reconnectAttempt,
                          gapCount,
                          message: "Kline stream silent while mark price is updating; reconnecting",
                        });
                        recoverStalledStream();
                        return;
                      }

                      const prolongedSilence =
                        self.barStreamMaxSilenceMs > 0 &&
                        lastTickAvailableTs !== undefined &&
                        nowTs - lastTickAvailableTs >= self.barStreamMaxSilenceMs;
                      if (prolongedSilence) {
                        markedStaleInAttempt = true;
                        self.updateFeedStatus(key, {
                          instrumentId,
                          timeframe,
                          kind: "bars",
                          mode: "STALE",
                          lastEventTs:
                            highestSeenBarTsEvent >= 0 ? highestSeenBarTsEvent : undefined,
                          lastAvailableTs: lastTickAvailableTs,
                          reconnectAttempt,
                          gapCount,
                          message: "No kline ticks received for prolonged period; reconnecting",
                        });
                        recoverStalledStream();
                      }
                    } else {
                      const elapsed = nowTs - attemptStartedAt;
                      const expectedFirstCloseDeadline =
                        lastClosedTsEvent >= 0
                          ? barCloseTs(barCloseTs(lastClosedTsEvent, timeframe), timeframe) +
                            self.barStreamCloseGraceMs
                          : barCloseTs(alignBarOpenFloor(attemptStartedAt, timeframe), timeframe) +
                            self.barStreamCloseGraceMs;
                      const missedCloseWhileSilent =
                        elapsed >= self.barStreamInitialTickTimeoutMs &&
                        nowTs >= expectedFirstCloseDeadline;
                      const silentReconnectThreshold = self.barStreamInitialTickTimeoutMs * 3;
                      if (missedCloseWhileSilent) {
                        markedStaleInAttempt = true;
                        self.updateFeedStatus(key, {
                          instrumentId,
                          timeframe,
                          kind: "bars",
                          mode: "STALE",
                          lastEventTs: lastClosedTsEvent >= 0 ? lastClosedTsEvent : undefined,
                          lastAvailableTs: lastTickAvailableTs,
                          reconnectAttempt,
                          gapCount,
                          message:
                            "Missed bar close while stream was silent; catching up and reconnecting",
                        });
                        recoverStalledStream();
                      } else if (!transportAlive) {
                        if (elapsed >= silentReconnectThreshold) {
                          markedStaleInAttempt = true;
                          self.updateFeedStatus(key, {
                            instrumentId,
                            timeframe,
                            kind: "bars",
                            mode: "STALE",
                            lastEventTs: lastClosedTsEvent >= 0 ? lastClosedTsEvent : undefined,
                            lastAvailableTs: lastTickAvailableTs,
                            reconnectAttempt,
                            gapCount,
                            message: "No live kline ticks received; reconnecting",
                          });
                          recoverStalledStream();
                        } else if (
                          !markedStaleInAttempt &&
                          elapsed >= self.barStreamInitialTickTimeoutMs
                        ) {
                          markedStaleInAttempt = true;
                          self.updateFeedStatus(key, {
                            instrumentId,
                            timeframe,
                            kind: "bars",
                            mode: "STALE",
                            lastEventTs: lastClosedTsEvent >= 0 ? lastClosedTsEvent : undefined,
                            lastAvailableTs: lastTickAvailableTs,
                            reconnectAttempt,
                            gapCount,
                            message: "No live kline ticks received since stream connected",
                          });
                        }
                      }
                    }
                  }, self.barStreamWatchdogIntervalMs);
                  watchdogTimer.unref?.();
                }

                let attemptError: unknown = null;
                let exitedCleanly = false;
                try {
                  for await (const tick of self.feed.streamBars(
                    instrument,
                    timeframe,
                    attemptController.signal,
                    {
                      onReplayGap: async (sinceTs) => {
                        if (!isChannelActive() || attemptController.signal.aborted) return;
                        awaitingSharedRecovery = false;
                        // Re-read the boundary itself for point-in-time corrections.
                        // Ordinary gaps begin at the following candle instead.
                        const closedEnd = latestClosedBarEndTs(self.now(), timeframe);
                        const start = lastClosedTsEvent < 0
                          ? alignBarOpenFloor(sinceTs, timeframe)
                          : Math.min(lastClosedTsEvent, sinceTs);
                        await enqueueGapAndFlush(closedEnd, start);
                        return lastBackfilledBar;
                      },
                      onReconnected: () => {
                        if (gapBackfillAccessBlocked || !isChannelActive() || attemptController.signal.aborted) {
                          return;
                        }
                        awaitingSharedRecovery = false;
                        gapRetryAttempt = 0;
                        rateLimitRetryCount = 0;
                        if (
                          (shouldHealPreSubGap() || sessionLiveInitialized) &&
                          lastClosedTsEvent >= 0
                        ) {
                          const closedEndTs = latestClosedBarEndTs(self.now(), timeframe);
                          if (closedEndTs > barCloseTs(lastClosedTsEvent, timeframe)) {
                            void enqueueGapAndFlush(closedEndTs).catch(reportDeferredPersistError);
                            return;
                          }
                        }
                        if (pendingGapWindows.length > 0) {
                          void flushPendingGaps().catch(reportDeferredPersistError);
                        }
                      },
                    },
                  )) {
                    if (!isChannelActive() || attemptController.signal.aborted) {
                      break;
                    }
                    const recoveredFromReconnect = reconnectAttempt > 0 || markedStaleInAttempt;
                    reconnectAttempt = 0;
                    receivedTickInAttempt = true;
                    markedStaleInAttempt = false;
                    if (recoveredFromReconnect) {
                      gapRetryAttempt = 0;
                      rateLimitRetryCount = 0;
                    }
                    lastTickAvailableTs = tick.tsAvailable;
                    lastTickMarkPriceValue = self.latestDerivativesByInstrument
                      .get(instrumentId)
                      ?.get("mark_price")?.value;
                    if (!self.integrityGuard.validateBarTick(tick, instrument)) {
                      continue;
                    }
                    awaitingSharedRecovery = false;
                    const isFirstLiveTick = !sessionLiveInitialized;
                    if (isFirstLiveTick) {
                      sessionLiveInitialized = true;
                      if (!shouldHealPreSubGap()) {
                        lastClosedTsEvent = stepBarWindowStart(
                          alignBarOpenFloor(tick.tsEvent, timeframe),
                          timeframe,
                          1,
                        );
                      }
                    }
                    const skipGapCheckForInitialTick =
                      isFirstLiveTick && !shouldHealPreSubGap();
                    if (tick.tsEvent > highestSeenBarTsEvent) {
                      highestSeenBarTsEvent = tick.tsEvent;
                    }

                    if (tick.isBarClosed && tick.bar.isClosed) {
                      gapRetryAttempt = 0;
                      const hasGapAhead =
                        !skipGapCheckForInitialTick &&
                        lastClosedTsEvent >= 0 &&
                        tick.tsEvent > barCloseTs(lastClosedTsEvent, timeframe);
                      if (gapBackfillAccessBlocked) {
                        // Decision A1: do not persist post-gap closed bars while REST backfill is blocked
                        // so no sandwich gaps enter hot/viewing/cold stores; live ticks continue flowing.
                      } else if (hasGapAhead) {
                        const parsedClosedBar = BarRecordSchema.parse(tick.bar);
                        await queueDeferredClosedBar(parsedClosedBar);
                        if (!isChannelActive() || attemptController.signal.aborted) {
                          break;
                        }
                        void enqueueGapAndFlush(tick.tsEvent).catch(reportDeferredPersistError);
                      } else if (pendingGapWindows.length > 0) {
                        const parsedClosedBar = BarRecordSchema.parse(tick.bar);
                        await queueDeferredClosedBar(parsedClosedBar);
                        if (!isChannelActive() || attemptController.signal.aborted) {
                          break;
                        }
                        void flushPendingGaps().catch(reportDeferredPersistError);
                      } else {
                        const parsedClosedBar = BarRecordSchema.parse(tick.bar);
                        const acceptedBar =
                          parsedClosedBar.tsEvent <= lastClosedTsEvent &&
                          !persistedByEvent.has(parsedClosedBar.tsEvent) &&
                          (parsedClosedBar.revision ?? 1) <= 1
                            ? await resolveClosedBarForAccept(parsedClosedBar)
                            : parsedClosedBar;
                        if (!isChannelActive() || attemptController.signal.aborted) {
                          break;
                        }
                        if (!acceptedBar) {
                          continue;
                        }
                        await self.persistClosedBarForTier(
                          acceptedBar,
                          shouldWriteArchive() ? "hot" : "viewing",
                        );
                        recordPersistedBarWatermark(acceptedBar);
                        if (!isChannelActive() || attemptController.signal.aborted) {
                          break;
                        }
                        if (tick.tsEvent > lastClosedTsEvent) {
                          lastClosedTsEvent = tick.tsEvent;
                        }
                      }
                    } else if (
                      !gapBackfillAccessBlocked &&
                      !skipGapCheckForInitialTick &&
                      lastClosedTsEvent >= 0 &&
                      tick.tsEvent > barCloseTs(lastClosedTsEvent, timeframe) &&
                      tick.tsEvent > lastIntraBarGapCheckTsEvent
                    ) {
                      lastIntraBarGapCheckTsEvent = tick.tsEvent;
                      void enqueueGapAndFlush(tick.tsEvent).catch(reportDeferredPersistError);
                    } else if (
                      recoveredFromReconnect &&
                      pendingGapWindows.length > 0 &&
                      !gapFlushInFlight &&
                      !gapBackfillAccessBlocked
                    ) {
                      void flushPendingGaps().catch(reportDeferredPersistError);
                    }

                    if (!isChannelActive() || attemptController.signal.aborted) {
                      break;
                    }
                    if (!gapBackfillAccessBlocked && pendingGapWindows.length === 0) {
                      self.updateFeedStatus(key, {
                        instrumentId,
                        timeframe,
                        kind: "bars",
                        mode: self.feedMode,
                        lastEventTs: tick.tsEvent,
                        lastAvailableTs: tick.tsAvailable,
                        reconnectAttempt: 0,
                        gapCount,
                      });
                    }
                    self.broadcastTick(tick, channel);
                  }
                  exitedCleanly = true;
                } catch (error) {
                  attemptError = error;
                } finally {
                  channel.abortAttempt = undefined;
                  if (watchdogTimer !== null) {
                    clearInterval(watchdogTimer);
                    watchdogTimer = null;
                  }
                  channel.abortController.signal.removeEventListener("abort", forwardAbort);
                }

                if (!isChannelActive()) {
                  break;
                }

                if (manualReconnectRequested) {
                  reconnectAttempt = 0;
                  syncLastClosedAndPruneGaps();
                  continue;
                }

                if (stalledByWatchdog) {
                  if (!gapBackfillAccessBlocked && shouldHealPreSubGap()) {
                    const writeArchive = shouldWriteArchive();
                    await self
                      .ensureRecentHistory(instrumentId, timeframe, 200, {
                        persistTarget: writeArchive ? "auto" : "viewing",
                        includeDerivatives: shouldHealDerivs(),
                        signal: channel.abortController.signal,
                        shouldContinue: () =>
                          isChannelActive() &&
                          !gapBackfillAccessBlocked &&
                          shouldHealPreSubGap() &&
                          (!writeArchive || shouldWriteArchive()),
                      })
                      .catch(() => {});
                    if (!isChannelActive()) {
                      break;
                    }
                    syncLastClosedAndPruneGaps();
                  } else if (!gapBackfillAccessBlocked && sessionLiveInitialized && lastClosedTsEvent >= 0) {
                    const closedEndTs = latestClosedBarEndTs(self.now(), timeframe);
                    if (closedEndTs > barCloseTs(lastClosedTsEvent, timeframe)) {
                      await enqueueGapAndFlush(closedEndTs).catch(reportDeferredPersistError);
                      if (!isChannelActive()) {
                        break;
                      }
                    }
                    syncLastClosedAndPruneGaps();
                  }
                  reconnectAttempt += 1;
                  const backoff = Math.min(
                    self.maxBackoffMs,
                    self.initialBackoffMs * (1 << Math.min(reconnectAttempt - 1, 6)),
                  );
                  const woken = await sleepBackoff(backoff);
                  if (!isChannelActive()) {
                    break;
                  }
                  if (woken) {
                    reconnectAttempt = 0;
                    syncLastClosedAndPruneGaps();
                  }
                  continue;
                }

                if (exitedCleanly) {
                  break;
                }

                reconnectAttempt += 1;
                const message =
                  attemptError instanceof Error ? attemptError.message : String(attemptError);
                if (!isChannelActive()) {
                  break;
                }
                if (isExchangeAccessBlockedError(attemptError)) {
                  channel.endedByAccessBlock = true;
                  self.updateFeedStatus(key, {
                    instrumentId,
                    timeframe,
                    kind: "bars",
                    mode: "OFFLINE",
                    lastEventTs: lastClosedTsEvent >= 0 ? lastClosedTsEvent : undefined,
                    reconnectAttempt,
                    gapCount,
                    message,
                  });
                  break;
                }
                self.updateFeedStatus(key, {
                  instrumentId,
                  timeframe,
                  kind: "bars",
                  mode: "RECONNECTING",
                  lastEventTs: lastClosedTsEvent >= 0 ? lastClosedTsEvent : undefined,
                  reconnectAttempt,
                  gapCount,
                  message,
                });
                const backoff = Math.min(
                  self.maxBackoffMs,
                  self.initialBackoffMs * (1 << Math.min(reconnectAttempt - 1, 6)),
                );
                const woken = await sleepBackoff(backoff);
                if (!isChannelActive()) {
                  break;
                }
                if (woken) {
                  reconnectAttempt = 0;
                  syncLastClosedAndPruneGaps();
                }
              }
            } finally {
              clearGapRetryTimer();
              streamDone = true;
              channel.pumpEnded = true;
              channel.latestTick = undefined;
              for (const wakeFn of channel.closeListeners) {
                wakeFn();
              }
            }
          })();
        }

        return {
          async next(): Promise<IteratorResult<MarketTickEvent>> {
            while (!self.closed && !cleanedUp) {
              if (queue.length > 0) {
                const next = queue.shift();
                if (next) {
                  return { value: next, done: false };
                }
                continue;
              }
              if (streamDone || channel.pumpEnded || channel.abortController.signal.aborted) {
                cleanup();
                return { value: undefined as unknown as MarketTickEvent, done: true };
              }
              await new Promise<void>((resolve) => {
                if (
                  cleanedUp ||
                  streamDone ||
                  channel.pumpEnded ||
                  channel.abortController.signal.aborted ||
                  queue.length > 0
                ) {
                  resolve();
                  return;
                }
                notify = resolve;
              });
            }
            cleanup();
            return { value: undefined as unknown as MarketTickEvent, done: true };
          },
          async return(): Promise<IteratorResult<MarketTickEvent>> {
            cleanup();
            return { value: undefined as unknown as MarketTickEvent, done: true };
          },
          async throw(err?: unknown): Promise<IteratorResult<MarketTickEvent>> {
            cleanup();
            throw err;
          },
        };
      },
    };
  }

  private async maybeAutoFlush(): Promise<void> {
    try {
      if (
        this.flushThreshold > 0 &&
        this.hotStore.getStats().totalHotCount >= this.flushThreshold
      ) {
        await this.flushColdStore();
      }
    } finally {
      this.checkHotBacklog();
    }
  }

  async flushColdStore(): Promise<FlushResult> {
    this.assertWritable("flushColdStore");
    const run = this.flushQueue.then(async () => {
      try {
        const res = await this.performFlush();
        if (this.storageFlushFailedActive) {
          this.storageFlushFailedActive = false;
          const nowTs = this.now();
          this.health.resolveAnomaly({
            code: "STORAGE_FLUSH_FAILED",
            streamKey: "cold_store",
            ts: nowTs,
            reason: "flush_succeeded",
          });
          this.health.recordComponentCheck({
            componentId: "storage:cold_store",
            sourceLayer: "data-foundation",
            status: "pass",
            streamKey: "cold_store",
            checkedTs: nowTs,
          });
        }
        return res;
      } catch (error) {
        this.storageFlushFailedActive = true;
        const nowTs = this.now();
        const message = error instanceof Error ? error.message : String(error);
        this.health.reportAnomaly({
          code: "STORAGE_FLUSH_FAILED",
          category: "storage",
          severity: "error",
          sourceLayer: "data-foundation",
          streamKey: "cold_store",
          ts: nowTs,
          message: `Cold-store flush failed: ${message}`,
          metadata: { componentId: "storage:cold_store" },
        });
        this.health.recordComponentCheck({
          componentId: "storage:cold_store",
          sourceLayer: "data-foundation",
          status: "fail",
          streamKey: "cold_store",
          checkedTs: nowTs,
          message: `Cold-store flush failed: ${message}`,
        });
        this.checkHotBacklog();
        throw error;
      }
    });
    this.flushQueue = run.catch(() => ({
      flushedBars: 0,
      flushedDerivatives: 0,
      partitions: [],
    }));
    return run;
  }

  private async performFlush(): Promise<FlushResult> {
    const hotBars = this.hotStore.readAllBarsForFlush();
    const hotDerivs = this.hotStore.readAllDerivativesForFlush();

    if (hotBars.length === 0 && hotDerivs.length === 0) {
      return {
        flushedBars: 0,
        flushedDerivatives: 0,
        partitions: [],
      };
    }

    const createdTs = this.now();
    const createdPartitions: ColdPartitionEntry[] = [];
    interface FlushBucket<TRow, TSubKey> {
      readonly instrumentId: string;
      readonly subKey: TSubKey;
      readonly monthKey: string;
      readonly rows: TRow[];
    }
    const flushBucketedRows = async <TRow extends { readonly rowId: number }, TSubKey>(
      rows: readonly TRow[],
      getMeta: (row: TRow) => {
        readonly instrumentId: string;
        readonly subKey: TSubKey;
        readonly monthKey: string;
      },
      exportFn: (
        instrument: Instrument,
        subKey: TSubKey,
        monthKey: string,
        bucketRows: readonly TRow[],
      ) => Promise<ColdPartitionEntry>,
    ): Promise<number[]> => {
      const buckets = new Map<string, FlushBucket<TRow, TSubKey>>();
      for (const row of rows) {
        const meta = getMeta(row);
        const groupKey = `${meta.instrumentId}|${String(meta.subKey)}|${meta.monthKey}`;
        let bucket = buckets.get(groupKey);
        if (!bucket) {
          bucket = {
            instrumentId: meta.instrumentId,
            subKey: meta.subKey,
            monthKey: meta.monthKey,
            rows: [],
          };
          buckets.set(groupKey, bucket);
        }
        bucket.rows.push(row);
      }

      const rowIds: number[] = [];
      for (const bucket of buckets.values()) {
        const instrument = this.instruments.get(bucket.instrumentId);
        if (!instrument) {
          throw new Error(`Missing instrument in catalog during flush: ${bucket.instrumentId}`);
        }
        const partition = await exportFn(
          instrument,
          bucket.subKey,
          bucket.monthKey,
          bucket.rows,
        );
        createdPartitions.push(partition);
        for (const r of bucket.rows) {
          rowIds.push(r.rowId);
        }
      }
      return rowIds;
    };

    const flushedBarRowIds = await flushBucketedRows(
      hotBars,
      (row) => ({
        instrumentId: row.bar.instrumentId,
        subKey: row.bar.timeframe,
        monthKey: utcMonthKey(row.bar.tsEvent),
      }),
      (inst, tf, mk, rows) => this.coldStore.exportBarsPartition(inst, tf, mk, rows, createdTs),
    );
    const flushedDerivRowIds = await flushBucketedRows(
      hotDerivs,
      (row) => {
        const gran = row.record.granularity;
        const subKey =
          gran && gran !== "settlement" ? `${row.record.kind}__${gran}` : row.record.kind;
        return {
          instrumentId: row.record.instrumentId,
          subKey,
          monthKey: utcMonthKey(row.record.tsEvent),
        };
      },
      (inst, subKey, mk, rows) => {
        const sepIdx = subKey.indexOf("__");
        const kind = (sepIdx > 0 ? subKey.slice(0, sepIdx) : subKey) as DerivativeKind;
        const gran =
          sepIdx > 0 ? subKey.slice(sepIdx + 2) : rows[0]?.record.granularity;
        return this.coldStore.exportDerivativesPartition(inst, kind, mk, rows, createdTs, gran);
      },
    );
    this.hotStore.commitFlushWithManifest(
      this.manifestStore.dbPath,
      createdPartitions,
      flushedBarRowIds,
      flushedDerivRowIds,
    );
    this.checkHotBacklog();

    if (!this.closed && createdPartitions.length > 0) {
      this.scheduleBackgroundCompactionBatch(this.autoCompactionDelayMs);
    }

    return {
      flushedBars: flushedBarRowIds.length,
      flushedDerivatives: flushedDerivRowIds.length,
      partitions: createdPartitions,
    };
  }

  /**
   * Schedules a low-priority background compaction batch if fragmented buckets exist,
   * debouncing rapid consecutive flushes and chaining remaining batches safely until closed.
   */
  private scheduleBackgroundCompactionBatch(
    delayMs: number,
    maxBuckets = DEFAULT_AUTO_COMPACTION_MAX_BUCKETS,
  ): void {
    if (this.closed || this.readOnly) {
      return;
    }
    if (this.compactionTimer !== null) {
      clearTimeout(this.compactionTimer);
      this.compactionTimer = null;
      this.compactionScheduled = false;
    }
    if (this.compactionScheduled) {
      return;
    }
    const compactable = this.manifestStore.listCompactableBuckets(
      DEFAULT_AUTO_COMPACTION_MIN_PARTITIONS,
    );
    if (compactable.length === 0) {
      return;
    }
    this.compactionScheduled = true;
    this.compactionTimer = setTimeout(() => {
      this.compactionTimer = null;
      if (this.closed) {
        this.compactionScheduled = false;
        return;
      }
      void this.compactColdPartitions({
        minPartitions: DEFAULT_AUTO_COMPACTION_MIN_PARTITIONS,
        maxBuckets,
      })
        .then((res) => {
          this.compactionScheduled = false;
          if (!this.closed && res.bucketsCompacted >= maxBuckets) {
            this.scheduleBackgroundCompactionBatch(
              Math.max(50, this.autoCompactionDelayMs),
              maxBuckets,
            );
          }
        })
        .catch(() => {
          this.compactionScheduled = false;
        });
    }, Math.max(0, delayMs));
    this.compactionTimer.unref?.();
  }

  private drainPendingUnlinkPaths(): void {
    for (const absPath of Array.from(this.pendingUnlinkPaths)) {
      try {
        if (existsSync(absPath)) {
          unlinkSync(absPath);
        }
      } catch {
        // Ignore transient unlink errors; will retry on next drain or close
      }
      this.pendingUnlinkPaths.delete(absPath);
    }
  }

  private scheduleOrUnlinkPartitionFiles(relPaths: readonly string[]): void {
    for (const relPath of relPaths) {
      const absPath = resolvePathInsideRoot(this.dataDir, relPath);
      this.pendingUnlinkPaths.add(absPath);
    }
    if (this.activeColdQueryCount === 0) {
      this.drainPendingUnlinkPaths();
    }
  }

  async compactColdPartitions(options?: {
    readonly minPartitions?: number;
    readonly maxBuckets?: number;
  }): Promise<{ readonly bucketsCompacted: number; readonly partitionsRemoved: number }> {
    this.assertWritable("compactColdPartitions");
    if (this.compactionTimer !== null) {
      clearTimeout(this.compactionTimer);
      this.compactionTimer = null;
      this.compactionScheduled = false;
    }
    const minPartitions = Math.max(
      2,
      options?.minPartitions ?? DEFAULT_AUTO_COMPACTION_MIN_PARTITIONS,
    );
    const maxBuckets = options?.maxBuckets ?? Number.POSITIVE_INFINITY;
    const run = this.flushQueue.then(() => this.performCompaction(minPartitions, maxBuckets));
    this.flushQueue = run.then(
      () => ({
        flushedBars: 0,
        flushedDerivatives: 0,
        partitions: [],
      }),
      () => ({
        flushedBars: 0,
        flushedDerivatives: 0,
        partitions: [],
      }),
    );
    return run;
  }

  private async performCompaction(
    minPartitions: number,
    maxBuckets: number,
  ): Promise<{ readonly bucketsCompacted: number; readonly partitionsRemoved: number }> {
    const candidates = this.manifestStore.listCompactableBuckets(minPartitions);
    let bucketsCompacted = 0;
    let partitionsRemoved = 0;

    for (const bucket of candidates) {
      for (let y = 0; y < 3 && this.activeColdQueryCount > 0 && !this.closed; y += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      if (this.closed || bucketsCompacted >= maxBuckets) {
        break;
      }
      const instrument = this.instruments.get(bucket.instrumentId);
      if (!instrument) {
        continue;
      }
      const partitions = this.manifestStore.listBucketPartitions(
        bucket.dataKind,
        bucket.instrumentId,
        bucket.subKey,
        bucket.monthKey,
      );
      if (partitions.length < minPartitions) {
        continue;
      }

      const newPartition = await this.coldStore.compactPartitionGroup(
        instrument,
        bucket.dataKind,
        bucket.subKey,
        bucket.monthKey,
        partitions,
        this.now(),
      );
      const replaced = this.manifestStore.replaceCompactedPartitions(
        partitions.map((p) => p.partitionId),
        newPartition,
      );
      if (!replaced.replaced) {
        try {
          const orphanPath = resolvePathInsideRoot(this.dataDir, newPartition.filePath);
          if (existsSync(orphanPath)) {
            unlinkSync(orphanPath);
          }
        } catch {
          // Ignore orphan cleanup errors
        }
        continue;
      }

      this.scheduleOrUnlinkPartitionFiles(replaced.oldFilePaths);
      if (bucket.dataKind === "bars") {
        this.coldCoverageMemCache.delete(`bars:${bucket.instrumentId}:${bucket.subKey}`);
      } else if (bucket.dataKind === "derivatives") {
        this.coldCoverageMemCache.delete(`deriv:${bucket.instrumentId}:${bucket.subKey}`);
      }
      bucketsCompacted += 1;
      partitionsRemoved += partitions.length - 1;

      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    return { bucketsCompacted, partitionsRemoved };
  }

  private async readPitView(
    parsed: PitQueryOptions,
    instrument: Instrument,
  ): Promise<PointInTimeView> {
    const archived = this.isArchivedInstrument(parsed.instrumentId);

    const sessionBars = this.getSessionHistoryHotRows(
      parsed.instrumentId,
      parsed.timeframe,
      parsed.cutoffTs,
      parsed.beforeTs,
      parsed.maxEventTs,
    );

    const sessionDerivs = parsed.includeDerivatives
      ? this.getSessionHistoryDerivativeRows(
          parsed.instrumentId,
          parsed.cutoffTs,
          parsed.maxEventTs,
        )
      : [];

    if (!archived) {
      const viewingBars = this.viewingCache.readBarsForQuery(
        parsed.instrumentId,
        parsed.timeframe,
        parsed.cutoffTs,
      );
      const mergedViewingBars =
        sessionBars.length > 0 ? [...viewingBars, ...sessionBars] : viewingBars;
      const viewingDerivs = parsed.includeDerivatives
        ? this.viewingCache.readDerivativesForQuery(parsed.instrumentId, parsed.cutoffTs)
        : [];
      const mergedViewingDerivs =
        sessionDerivs.length > 0 ? [...viewingDerivs, ...sessionDerivs] : viewingDerivs;

      return this.coldStore.queryPit(
        parsed,
        instrument,
        [],
        [],
        mergedViewingBars,
        mergedViewingDerivs,
      );
    }

    const barPartitions = this.manifestStore.listActivePartitions({
      dataKind: "bars",
      instrumentId: parsed.instrumentId,
      subKey: parsed.timeframe,
      maxMinTsAvailable: parsed.cutoffTs,
    });
    const derivPartitions = parsed.includeDerivatives
      ? this.manifestStore.listActivePartitions({
          dataKind: "derivatives",
          instrumentId: parsed.instrumentId,
          maxMinTsAvailable: parsed.cutoffTs,
        })
      : [];

    const viewingBars = this.viewingCache.readBarsForQuery(
      parsed.instrumentId,
      parsed.timeframe,
      parsed.cutoffTs,
    );
    const hotBars = this.hotStore.readBarsForQuery(
      parsed.instrumentId,
      parsed.timeframe,
      parsed.cutoffTs,
    );
    const mergedHotBars =
      viewingBars.length > 0 || sessionBars.length > 0
        ? [...viewingBars, ...hotBars, ...sessionBars]
        : hotBars;
    const viewingDerivs = parsed.includeDerivatives
      ? this.viewingCache.readDerivativesForQuery(parsed.instrumentId, parsed.cutoffTs)
      : [];
    const hotDerivs = parsed.includeDerivatives
      ? this.hotStore.readDerivativesForQuery(parsed.instrumentId, parsed.cutoffTs)
      : [];
    const mergedHotDerivs =
      viewingDerivs.length > 0 || sessionDerivs.length > 0
        ? [...viewingDerivs, ...hotDerivs, ...sessionDerivs]
        : hotDerivs;

    this.activeColdQueryCount += 1;
    try {
      return await this.coldStore.queryPit(
        parsed,
        instrument,
        barPartitions,
        derivPartitions,
        mergedHotBars,
        mergedHotDerivs,
      );
    } finally {
      this.activeColdQueryCount = Math.max(0, this.activeColdQueryCount - 1);
      if (this.activeColdQueryCount === 0) {
        this.drainPendingUnlinkPaths();
      }
    }
  }

  private async fetchAndStoreSessionHistory(
    instrument: Instrument,
    timeframe: Timeframe,
    sinceTs: number,
    untilTs: number,
    limit: number,
    minTsEvent?: number,
    onFetched?: (
      closedBars: readonly BarRecord[],
      meta: {
        readonly coveredRanges: readonly BarCoverageInterval[];
        readonly degraded: boolean;
      },
    ) => void,
  ): Promise<InternalBackfillResult> {
    try {
      const fetched = await this.fetchBarsWithCoverage(instrument, timeframe, {
        sinceTs,
        untilTs,
        limit,
        ...(minTsEvent !== undefined ? { strictSince: true } : {}),
      });
      const closedBars = this.integrityGuard.filterValidBarsForBatch(
        fetched.bars.filter(
          (bar) =>
            bar.isClosed &&
            bar.tsEvent <= untilTs &&
            (minTsEvent === undefined || bar.tsEvent >= minTsEvent),
        ),
        instrument,
        { seedLatestClose: true },
      );
      let maxTsAvailable: number | undefined;
      for (const bar of closedBars) {
        if (maxTsAvailable === undefined || bar.tsAvailable > maxTsAvailable) {
          maxTsAvailable = bar.tsAvailable;
        }
      }
      onFetched?.(closedBars, {
        coveredRanges: fetched.coveredRanges,
        degraded: fetched.degraded,
      });
      if (closedBars.length > 0) {
        this.addSessionHistoryBars(instrument.instrumentId, timeframe, closedBars);
      }
      return {
        barsIngested: closedBars.length,
        derivativesIngested: 0,
        closedBars,
        coveredRanges: fetched.coveredRanges,
        degraded: fetched.degraded,
        ...(maxTsAvailable !== undefined ? { maxTsAvailable } : {}),
      };
    } catch {
      return {
        barsIngested: 0,
        derivativesIngested: 0,
        closedBars: [],
        coveredRanges: [],
        degraded: true,
      };
    }
  }

  private async fillDeepSessionHistory(params: {
    readonly instrument: Instrument;
    readonly timeframe: Timeframe;
    readonly targetEndTs: number;
    readonly targetLimit: number;
    readonly initialView: PointInTimeView;
    readonly parsed: PitQueryOptions;
    readonly maxBackfilledTsAvailable: number | undefined;
    readonly resolveEffectiveCutoff: (maxTs: number | undefined) => number;
    readonly archived: boolean;
    readonly maxChunks?: number;
  }): Promise<{
    readonly view: PointInTimeView;
    readonly maxBackfilledTsAvailable: number | undefined;
    readonly degraded: boolean;
  }> {
    const streamKey = `${params.instrument.instrumentId}|${params.timeframe}`;
    const maxChunks = params.maxChunks ?? MAX_SESSION_BACKFILL_CHUNKS;
    let currentView = params.initialView;
    let maxBackfilledTsAvailable = params.maxBackfilledTsAvailable;
    let degraded = false;
    const nowTs = this.now();

    for (let chunk = 0; chunk < maxChunks; chunk += 1) {
      if (currentView.bars.length >= params.targetLimit) {
        break;
      }
      const genesisTs = this.historyGenesisTs.get(streamKey);
      const oldestLoadedTs = currentView.bars[0]?.tsEvent;
      const chunkEndTs =
        oldestLoadedTs !== undefined
          ? Math.min(params.targetEndTs, oldestLoadedTs)
          : params.targetEndTs;
      if (genesisTs !== undefined && chunkEndTs - 1 <= genesisTs) {
        break;
      }

      const remaining = params.targetLimit - currentView.bars.length;
      const rawChunkStartTs = stepBarWindowStart(
        chunkEndTs,
        params.timeframe,
        Math.min(1_000, remaining) + 2,
      );
      const chunkStartTs =
        genesisTs !== undefined ? Math.max(rawChunkStartTs, genesisTs + 1) : rawChunkStartTs;
      if (chunkStartTs >= chunkEndTs) {
        break;
      }

      const covered = mergeCoverageIntervals([
        ...(params.archived
          ? [
              ...deriveCoverageFromBars(currentView.bars),
              ...this.manifestStore.getBarCoverage(params.instrument.instrumentId, params.timeframe),
            ]
          : this.viewingCache.getBarCoverage(params.instrument.instrumentId, params.timeframe)),
        ...(this.sessionHistoryCoverage.get(streamKey) ?? []),
      ]);
      const missing = subtractCoverageIntervals(
        { startTs: chunkStartTs, endTs: chunkEndTs },
        covered,
      );
      if (missing.length === 0) {
        break;
      }

      const gap = missing[missing.length - 1]!;
      const gapStart = Math.max(
        gap.startTs,
        stepBarWindowStart(gap.endTs, params.timeframe, Math.min(1_000, remaining + 2)),
      );
      if (gapStart >= gap.endTs) {
        break;
      }
      const gapKey = `${streamKey}|${gapStart}|${gap.endTs}`;
      if (this.isGapInCooldown(gapKey, nowTs)) {
        degraded = true;
        break;
      }

      const estBars = estimateBarsInInterval({ startTs: gapStart, endTs: gap.endTs }, params.timeframe);
      const fetchLimit = Math.min(1_000, Math.max(estBars + 2, 1));
      const prevOldestTs = oldestLoadedTs;
      const { result: res } = await this.runSingleFlightBackfill(
        `${streamKey}|deep|${gapStart}|${gap.endTs}`,
        () =>
          this.fetchAndStoreSessionHistory(
            params.instrument,
            params.timeframe,
            gapStart,
            gap.endTs - 1,
            fetchLimit,
            gapStart,
            (closedBars, meta) => {
              if (meta.degraded) {
                this.markGapCooldown(gapKey, this.now());
                return;
              }
              if (meta.coveredRanges.length > 0) {
                this.addSessionHistoryCoverage(streamKey, meta.coveredRanges);
              } else {
                this.addSessionHistoryCoverage(streamKey, [
                  { startTs: gapStart, endTs: gap.endTs },
                ]);
              }
              if (closedBars.length === 0 && gap.endTs <= chunkEndTs) {
                this.historyGenesisTs.set(streamKey, gap.endTs - 1);
              }
            },
          ),
      );
      if (res.degraded) {
        degraded = true;
        this.markGapCooldown(gapKey, this.now());
        break;
      }
      if (res.maxTsAvailable !== undefined) {
        maxBackfilledTsAvailable =
          maxBackfilledTsAvailable === undefined
            ? res.maxTsAvailable
            : Math.max(maxBackfilledTsAvailable, res.maxTsAvailable);
      }
      if (res.barsIngested === 0) {
        break;
      }
      const effectiveCutoffTs = params.resolveEffectiveCutoff(maxBackfilledTsAvailable);
      currentView = await this.readPitView(
        { ...params.parsed, cutoffTs: effectiveCutoffTs },
        params.instrument,
      );
      const nextOldestTs = currentView.bars[0]?.tsEvent;
      if (prevOldestTs !== undefined && nextOldestTs !== undefined && nextOldestTs >= prevOldestTs) {
        break;
      }
    }

    return { view: currentView, maxBackfilledTsAvailable, degraded };
  }

  private appendLiveFormingBarIfEligible(
    parsed: PitQueryOptions,
    view: PointInTimeView,
    nowTs: number,
  ): PointInTimeView {
    if (
      parsed.includeLiveFormingBar !== true ||
      parsed.strictCutoff ||
      parsed.localOnly ||
      parsed.beforeTs !== undefined
    ) {
      return view;
    }
    const tfMs = timeframeToMs(parsed.timeframe);
    const liveRefTs =
      parsed.maxEventTs !== undefined
        ? Math.min(parsed.cutoffTs, parsed.maxEventTs)
        : parsed.cutoffTs;
    if (Math.abs(nowTs - liveRefTs) > tfMs * 4) {
      return view;
    }
    const channelKey = `${parsed.instrumentId}:${parsed.timeframe}`;
    const latestTick = this.channels.get(channelKey)?.latestTick;
    if (
      !latestTick ||
      latestTick.isBarClosed ||
      latestTick.bar.isClosed ||
      latestTick.instrumentId !== parsed.instrumentId ||
      latestTick.timeframe !== parsed.timeframe
    ) {
      return view;
    }
    const maxAllowedTs = parsed.maxEventTs ?? Math.max(parsed.cutoffTs, nowTs);
    if (latestTick.bar.tsEvent > maxAllowedTs) {
      return view;
    }
    // Freshness guard: never attach a stale unclosed preview from an older bar window.
    if (barCloseTs(latestTick.bar.tsEvent, parsed.timeframe) <= nowTs - Math.min(tfMs, 10_000)) {
      return view;
    }
    // Strict contiguity guard: never attach across an unhealed gap or duplicate a closed bar.
    if (view.bars.length > 0) {
      const lastClosed = view.bars[view.bars.length - 1]!;
      if (latestTick.bar.tsEvent !== barCloseTs(lastClosed.tsEvent, parsed.timeframe)) {
        return view;
      }
    } else if (latestTick.bar.tsEvent > parsed.cutoffTs) {
      return view;
    }
    const nextBars =
      parsed.limitBars <= 1
        ? [latestTick.bar]
        : view.bars.length >= parsed.limitBars
          ? [...view.bars.slice(-(parsed.limitBars - 1)), latestTick.bar]
          : [...view.bars, latestTick.bar];
    return {
      ...view,
      cutoffTs: Math.max(view.cutoffTs, latestTick.bar.tsAvailable),
      bars: nextBars,
    };
  }

  async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
    this.assertOpen();
    const parsed = PitQueryOptionsSchema.parse(options);
    const instrument = this.instruments.get(parsed.instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${parsed.instrumentId}`);
    }

    const view = await this.readPitView(parsed, instrument);
    const nowTs = this.now();
    const tfMs = timeframeToMs(parsed.timeframe);
    const liveRefTs =
      parsed.maxEventTs !== undefined
        ? Math.min(parsed.cutoffTs, parsed.maxEventTs)
        : parsed.cutoffTs;
    const isLiveQuery = Math.abs(nowTs - liveRefTs) <= tfMs * 4;
    if (this.readOnly || parsed.localOnly || !this.autoBackfillOnEmpty || !isLiveQuery) {
      return this.readOnly
        ? view
        : this.appendLiveFormingBarIfEligible(parsed, view, this.now());
    }

    const maxDefinedTs = (a: number | undefined, b: number | undefined): number | undefined => {
      if (a === undefined) return b;
      if (b === undefined) return a;
      return Math.max(a, b);
    };
    const resolveEffectiveCutoff = (maxTs: number | undefined): number => {
      if (parsed.strictCutoff) {
        return parsed.cutoffTs;
      }
      return maxTs !== undefined ? Math.max(parsed.cutoffTs, maxTs, this.now()) : parsed.cutoffTs;
    };

    if (parsed.beforeTs !== undefined) {
      const maybeWarmBeforeRange = (resultView: PointInTimeView): PointInTimeView => {
        if (
          parsed.includeDerivatives &&
          instrument.contractType === "perpetual" &&
          resultView.bars.length > 0
        ) {
          const barStart = resultView.bars[0]!.tsEvent;
          const barEnd = barCloseTs(
            resultView.bars[resultView.bars.length - 1]!.tsEvent,
            parsed.timeframe,
          );
          const checkSince = Math.max(barStart, barEnd - DERIV_WARMUP_MAX_DAYS * DAY_MS);
          if (
            !this.hasDerivativeCoverageForRange(
              resultView.derivatives,
              checkSince,
              parsed.timeframe,
              Math.min(barEnd, resultView.cutoffTs),
            )
          ) {
            this.scheduleBackgroundDerivativeRangeWarmup(
              instrument,
              parsed.timeframe,
              barStart,
              barEnd,
              resultView.cutoffTs,
            );
          }
        }
        return resultView;
      };

      const streamKey = `${parsed.instrumentId}|${parsed.timeframe}`;
      const archived = this.isArchivedInstrument(parsed.instrumentId);
      const genesisTs = this.historyGenesisTs.get(streamKey);
      let currentView = view;
      const lastLoaded = currentView.bars[currentView.bars.length - 1];
      const lastLoadedCloseTs =
        lastLoaded !== undefined ? barCloseTs(lastLoaded.tsEvent, parsed.timeframe) : undefined;
      const eligibleClosedEnd = latestClosedBarEndTs(
        Math.min(parsed.cutoffTs, nowTs),
        parsed.timeframe,
      );
      let targetEndTs = parsed.beforeTs;
      if (
        lastLoaded !== undefined &&
        lastLoadedCloseTs !== undefined &&
        lastLoaded.tsEvent < parsed.beforeTs &&
        lastLoadedCloseTs > parsed.beforeTs
      ) {
        targetEndTs = lastLoadedCloseTs;
      } else if (
        parsed.beforeTs > 0 &&
        alignBarOpenFloor(parsed.beforeTs - 1, parsed.timeframe) === parsed.beforeTs - 1
      ) {
        const inclusiveBarClose = barCloseTs(parsed.beforeTs - 1, parsed.timeframe);
        targetEndTs =
          eligibleClosedEnd > 0
            ? Math.min(inclusiveBarClose, eligibleClosedEnd)
            : inclusiveBarClose;
      } else if (
        eligibleClosedEnd > 0 &&
        targetEndTs > eligibleClosedEnd &&
        (lastLoadedCloseTs === undefined || lastLoadedCloseTs <= eligibleClosedEnd)
      ) {
        targetEndTs = eligibleClosedEnd;
      }

      if (genesisTs !== undefined && targetEndTs - 1 <= genesisTs) {
        return maybeWarmBeforeRange(currentView);
      }

      let maxBackfilledTsAvailable: number | undefined;
      const rawTargetStartTs = stepBarWindowStart(
        targetEndTs,
        parsed.timeframe,
        parsed.limitBars,
      );
      const targetStartTs =
        genesisTs !== undefined ? Math.max(rawTargetStartTs, genesisTs + 1) : rawTargetStartTs;

      const covered = mergeCoverageIntervals([
        ...(archived
          ? [
              ...deriveCoverageFromBars(currentView.bars),
              ...this.manifestStore.getBarCoverage(parsed.instrumentId, parsed.timeframe),
            ]
          : this.viewingCache.getBarCoverage(parsed.instrumentId, parsed.timeframe)),
        ...(this.sessionHistoryCoverage.get(streamKey) ?? []),
      ]);
      const missing = subtractCoverageIntervals(
        { startTs: targetStartTs, endTs: targetEndTs },
        covered,
      );

      const maxSpanLimit = Math.min(1000, parsed.limitBars);
      let didHealGaps = false;
      let filledCount = 0;

      for (let i = missing.length - 1; i >= 0; i -= 1) {
        if (filledCount >= MAX_SESSION_BACKFILL_CHUNKS) {
          break;
        }
        const gap = missing[i]!;
        const gapStart = Math.max(
          gap.startTs,
          stepBarWindowStart(gap.endTs, parsed.timeframe, maxSpanLimit),
        );
        if (gapStart >= gap.endTs) {
          continue;
        }
        const gapKey = `${streamKey}|${gapStart}|${gap.endTs}`;
        if (this.isGapInCooldown(gapKey, nowTs)) {
          continue;
        }
        filledCount += 1;
        const estBars = estimateBarsInInterval({ startTs: gapStart, endTs: gap.endTs }, parsed.timeframe);
        const fetchLimit = Math.min(1000, Math.max(estBars + 2, parsed.limitBars));
        const { result: res } = await this.runSingleFlightBackfill(
          `${streamKey}|before|${gapStart}|${gap.endTs}`,
          () =>
            this.fetchAndStoreSessionHistory(
              instrument,
              parsed.timeframe,
              gapStart,
              gap.endTs - 1,
              fetchLimit,
              gapStart,
              (closedBars, meta) => {
                if (meta.degraded) {
                  this.markGapCooldown(gapKey, this.now());
                  return;
                }
                if (meta.coveredRanges.length > 0) {
                  this.addSessionHistoryCoverage(streamKey, meta.coveredRanges);
                } else {
                  this.addSessionHistoryCoverage(streamKey, [
                    { startTs: gapStart, endTs: gap.endTs },
                  ]);
                }
                if (
                  closedBars.length === 0 &&
                  currentView.bars.length === 0 &&
                  gap.endTs <= targetEndTs
                ) {
                  this.historyGenesisTs.set(streamKey, targetEndTs - 1);
                }
              },
            ),
        );
        if (res.degraded) {
          this.markGapCooldown(gapKey, this.now());
        }
        maxBackfilledTsAvailable = maxDefinedTs(maxBackfilledTsAvailable, res.maxTsAvailable);
        if (res.barsIngested > 0) {
          didHealGaps = true;
        }
      }

      if (didHealGaps) {
        const effectiveCutoffTs = resolveEffectiveCutoff(maxBackfilledTsAvailable);
        currentView = await this.readPitView({ ...parsed, cutoffTs: effectiveCutoffTs }, instrument);
      }

      const cappedBeforeLimit = Math.min(parsed.limitBars, MAX_LIVE_SESSION_QUERY_BARS);
      if (
        parsed.limitBars > 1_000 &&
        filledCount < MAX_SESSION_BACKFILL_CHUNKS &&
        currentView.bars.length < cappedBeforeLimit
      ) {
        const deepResult = await this.fillDeepSessionHistory({
          instrument,
          timeframe: parsed.timeframe,
          targetEndTs,
          targetLimit: cappedBeforeLimit,
          initialView: currentView,
          parsed,
          maxBackfilledTsAvailable,
          resolveEffectiveCutoff,
          archived,
          maxChunks: MAX_SESSION_BACKFILL_CHUNKS - filledCount,
        });
        currentView = deepResult.view;
        maxBackfilledTsAvailable = deepResult.maxBackfilledTsAvailable;
      }

      // If the window was pre-covered with genuine downtime gaps and bars remain short of limitBars,
      // reach one step earlier past targetStartTs when not yet at genesis.
      if (
        missing.length === 0 &&
        currentView.bars.length < parsed.limitBars &&
        (genesisTs === undefined || targetStartTs - 1 > genesisTs)
      ) {
        const remaining = parsed.limitBars - currentView.bars.length;
        const olderEndTs =
          currentView.bars.length > 0 ? Math.min(targetStartTs, currentView.bars[0]!.tsEvent) : targetStartTs;
        const olderStartTs = stepBarWindowStart(olderEndTs, parsed.timeframe, remaining + 6);
        const olderKey = `${streamKey}|${olderStartTs}|${olderEndTs}`;
        if (olderStartTs < olderEndTs && !this.isGapInCooldown(olderKey, nowTs)) {
          const fetchLimit = Math.min(1000, remaining + 6);
          const { result: olderRes } = await this.runSingleFlightBackfill(
            `${streamKey}|before|${olderStartTs}|${olderEndTs}`,
            () =>
              this.fetchAndStoreSessionHistory(
                instrument,
                parsed.timeframe,
                olderStartTs,
                olderEndTs - 1,
                fetchLimit,
                undefined,
                (closedBars, meta) => {
                  if (meta.degraded) {
                    this.markGapCooldown(olderKey, this.now());
                    return;
                  }
                  if (meta.coveredRanges.length > 0) {
                    this.addSessionHistoryCoverage(streamKey, meta.coveredRanges);
                  } else {
                    this.addSessionHistoryCoverage(streamKey, [
                      { startTs: olderStartTs, endTs: olderEndTs },
                    ]);
                  }
                  if (closedBars.length === 0) {
                    this.historyGenesisTs.set(streamKey, olderEndTs - 1);
                  }
                },
              ),
          );
          if (olderRes.degraded) {
            this.markGapCooldown(olderKey, this.now());
          }
          maxBackfilledTsAvailable = maxDefinedTs(
            maxBackfilledTsAvailable,
            olderRes.maxTsAvailable,
          );
          const effectiveCutoffTs = resolveEffectiveCutoff(maxBackfilledTsAvailable);
          currentView = await this.readPitView(
            { ...parsed, cutoffTs: effectiveCutoffTs },
            instrument,
          );
        }
      }
      return maybeWarmBeforeRange(currentView);
    }

    const archived = this.isArchivedInstrument(parsed.instrumentId);

    if (!archived) {
      const promise = this.queryPitViewingLive({
        parsed,
        instrument,
        initialView: view,
        nowTs,
        maxDefinedTs,
        resolveEffectiveCutoff,
      });
      return parsed.includeLiveFormingBar === true
        ? this.appendLiveFormingBarIfEligible(parsed, await promise, this.now())
        : promise;
    }

    const promise = this.queryPitArchivedLive({
      parsed,
      instrument,
      initialView: view,
      nowTs,
      maxDefinedTs,
      resolveEffectiveCutoff,
    });
    return parsed.includeLiveFormingBar === true
      ? this.appendLiveFormingBarIfEligible(parsed, await promise, this.now())
      : promise;
  }

  async queryHistoricalRange(
    options: HistoricalRangeQueryOptions,
  ): Promise<HistoricalRangeDataset> {
    this.assertOpen();
    const parsed = HistoricalRangeQueryOptionsSchema.parse(options);
    const instrument = this.instruments.get(parsed.instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${parsed.instrumentId}`);
    }
    const wantDerivatives = parsed.includeDerivatives ?? true;
    const want1m = parsed.includeExecutionBars1m ?? true;
    const useSourceTsAvailable = parsed.useSourceTsAvailable === true;
    const archived = this.isArchivedInstrument(parsed.instrumentId);

    const sessionPrimaryBars = this.getSessionHistoryHotRows(
      parsed.instrumentId,
      parsed.timeframe,
      parsed.cutoffTs,
      undefined,
      parsed.endTs,
      useSourceTsAvailable,
    );
    const session1mBars =
      want1m && parsed.timeframe !== "1m"
        ? this.getSessionHistoryHotRows(
            parsed.instrumentId,
            "1m",
            parsed.cutoffTs,
            undefined,
            parsed.endTs,
            useSourceTsAvailable,
          )
        : [];
    const sessionDerivs = wantDerivatives
      ? this.getSessionHistoryDerivativeRows(
          parsed.instrumentId,
          parsed.cutoffTs,
          parsed.endTs,
          useSourceTsAvailable,
        )
      : [];

    if (!archived) {
      const viewingPrimary = this.viewingCache.readBarsForQuery(
        parsed.instrumentId,
        parsed.timeframe,
        parsed.cutoffTs,
        useSourceTsAvailable,
      );
      const viewing1m =
        want1m && parsed.timeframe !== "1m"
          ? this.viewingCache.readBarsForQuery(
              parsed.instrumentId,
              "1m",
              parsed.cutoffTs,
              useSourceTsAvailable,
            )
          : [];
      const viewingDerivs = wantDerivatives
        ? this.viewingCache.readDerivativesForQuery(
            parsed.instrumentId,
            parsed.cutoffTs,
            useSourceTsAvailable,
          )
        : [];

      return this.coldStore.queryRange(parsed, instrument, {
        primaryBarPartitions: [],
        execution1mPartitions: [],
        derivPartitions: [],
        hotPrimaryBars:
          sessionPrimaryBars.length > 0
            ? [...viewingPrimary, ...sessionPrimaryBars]
            : viewingPrimary,
        hot1mBars: session1mBars.length > 0 ? [...viewing1m, ...session1mBars] : viewing1m,
        hotDerivatives:
          sessionDerivs.length > 0 ? [...viewingDerivs, ...sessionDerivs] : viewingDerivs,
      });
    }

    const partitionCutoffFilter = useSourceTsAvailable
      ? {}
      : { maxMinTsAvailable: parsed.cutoffTs };
    const primaryBarPartitions = this.manifestStore.listActivePartitions({
      dataKind: "bars",
      instrumentId: parsed.instrumentId,
      subKey: parsed.timeframe,
      ...partitionCutoffFilter,
    });
    const execution1mPartitions =
      want1m && parsed.timeframe !== "1m"
        ? this.manifestStore.listActivePartitions({
            dataKind: "bars",
            instrumentId: parsed.instrumentId,
            subKey: "1m",
            ...partitionCutoffFilter,
          })
        : [];
    const derivPartitions = wantDerivatives
      ? this.manifestStore.listActivePartitions({
          dataKind: "derivatives",
          instrumentId: parsed.instrumentId,
          ...partitionCutoffFilter,
        })
      : [];

    const hotPrimaryBars = this.hotStore.readBarsForQuery(
      parsed.instrumentId,
      parsed.timeframe,
      parsed.cutoffTs,
      useSourceTsAvailable,
    );
    const hot1mBars =
      want1m && parsed.timeframe !== "1m"
        ? this.hotStore.readBarsForQuery(
            parsed.instrumentId,
            "1m",
            parsed.cutoffTs,
            useSourceTsAvailable,
          )
        : [];
    const hotDerivs = wantDerivatives
      ? this.hotStore.readDerivativesForQuery(
          parsed.instrumentId,
          parsed.cutoffTs,
          useSourceTsAvailable,
        )
      : [];

    this.activeColdQueryCount += 1;
    try {
      return await this.coldStore.queryRange(parsed, instrument, {
        primaryBarPartitions,
        execution1mPartitions,
        derivPartitions,
        hotPrimaryBars:
          sessionPrimaryBars.length > 0
            ? [...hotPrimaryBars, ...sessionPrimaryBars]
            : hotPrimaryBars,
        hot1mBars: session1mBars.length > 0 ? [...hot1mBars, ...session1mBars] : hot1mBars,
        hotDerivatives:
          sessionDerivs.length > 0 ? [...hotDerivs, ...sessionDerivs] : hotDerivs,
      });
    } finally {
      this.activeColdQueryCount = Math.max(0, this.activeColdQueryCount - 1);
      if (this.activeColdQueryCount === 0) {
        this.drainPendingUnlinkPaths();
      }
    }
  }

  private emitNewlyLoadedBars(
    instrumentId: string,
    timeframe: Timeframe,
    previousBars: readonly BarRecord[],
    nextBars: readonly BarRecord[],
  ): void {
    if (this.closed) {
      return;
    }
    const existingTs = new Set(previousBars.map((b) => b.tsEvent));
    const added = nextBars.filter((b) => !existingTs.has(b.tsEvent));
    if (added.length > 0) {
      this.emitBarsBackfilled({
        instrumentId,
        timeframe,
        bars: added,
        reason: "catchup",
      });
    }
  }

  private async queryPitViewingLive(params: {
    readonly parsed: PitQueryOptions;
    readonly instrument: Instrument;
    readonly initialView: PointInTimeView;
    readonly nowTs: number;
    readonly maxDefinedTs: (a: number | undefined, b: number | undefined) => number | undefined;
    readonly resolveEffectiveCutoff: (maxTs: number | undefined) => number;
  }): Promise<PointInTimeView> {
    const { parsed, instrument, initialView, nowTs, maxDefinedTs, resolveEffectiveCutoff } = params;
    const streamKey = `${parsed.instrumentId}|${parsed.timeframe}`;
    const targetEndTs = latestClosedBarEndTs(parsed.cutoffTs, parsed.timeframe);
    const effectiveLimit = Math.min(parsed.limitBars ?? 200, this.viewingCacheMaxBars);
    const targetStartTs = stepBarWindowStart(targetEndTs, parsed.timeframe, effectiveLimit);
    const covered = mergeCoverageIntervals([
      ...this.viewingCache.getBarCoverage(parsed.instrumentId, parsed.timeframe),
      ...(this.sessionHistoryCoverage.get(streamKey) ?? []),
    ]);
    const missing = subtractCoverageIntervals(
      { startTs: targetStartTs, endTs: targetEndTs },
      covered,
    );

    const shouldWarmDerivatives =
      parsed.includeDerivatives &&
      instrument.contractType === "perpetual" &&
      (missing.length > 0 ||
        this.needsDerivativeWarmup(
          initialView,
          parsed.timeframe,
          parsed.cutoffTs,
          parsed.limitBars ?? 200,
        ));

    const requestedLimit = Math.min(parsed.limitBars ?? 200, MAX_LIVE_SESSION_QUERY_BARS);
    const fullTargetStartTs = stepBarWindowStart(targetEndTs, parsed.timeframe, requestedLimit);
    const retentionFloorTs = targetEndTs - this.viewingCache.getBarRetentionSpanMs(parsed.timeframe);
    const exceedsViewingRetention =
      requestedLimit > this.viewingCacheMaxBars || fullTargetStartTs < retentionFloorTs;

    const runViewingMissingPass = async (
      emitAllClosed: boolean,
      options?: { readonly mode?: "all" | "tail_only" | "non_tail_only" },
    ): Promise<{
      readonly barsIngested: number;
      readonly maxBackfilledTsAvailable: number | undefined;
      readonly coalescedAny: boolean;
      readonly hadDegraded: boolean;
      readonly hadRetryableDegraded: boolean;
      readonly hadCooldownSkipped: boolean;
    }> => {
      const currentCovered = mergeCoverageIntervals([
        ...this.viewingCache.getBarCoverage(parsed.instrumentId, parsed.timeframe),
        ...(this.sessionHistoryCoverage.get(streamKey) ?? []),
      ]);
      const currentMissing = subtractCoverageIntervals(
        { startTs: targetStartTs, endTs: targetEndTs },
        currentCovered,
      );
      const maxPersistedBefore = this.viewingCache.getMaxBarTsEvent(
        parsed.instrumentId,
        parsed.timeframe,
      );
      const tailRefTs =
        maxPersistedBefore ??
        initialView.bars[initialView.bars.length - 1]?.tsEvent ??
        null;
      const mode = options?.mode ?? "all";
      const emptyCooldownKey = `${streamKey}|empty`;
      const tailCooldownKey = `${streamKey}|tail`;
      let barsIngested = 0;
      let maxBackfilledTsAvailable: number | undefined;
      let coalescedAny = false;
      let hadDegraded = false;
      let hadRetryableDegraded = false;
      let hadCooldownSkipped = false;
      let filledGaps = 0;

      for (let i = currentMissing.length - 1; i >= 0; i -= 1) {
        if (this.closed || filledGaps >= 4) {
          break;
        }
        const gap = currentMissing[i]!;
        const gapKey = `${streamKey}|${gap.startTs}|${gap.endTs}`;
        const isTailGap =
          maxPersistedBefore !== null && gap.endTs > barCloseTs(maxPersistedBefore, parsed.timeframe);
        const isTailRefGap =
          tailRefTs !== null && gap.endTs > barCloseTs(tailRefTs, parsed.timeframe);
        if (mode === "tail_only" && !isTailRefGap) {
          continue;
        }
        if (mode === "non_tail_only" && isTailRefGap) {
          continue;
        }
        const cooldownKeys = [gapKey];
        if (initialView.bars.length === 0) {
          cooldownKeys.push(emptyCooldownKey);
        }
        if (isTailGap) {
          cooldownKeys.push(tailCooldownKey);
        }
        const cooldown = this.classifyCooldownKeys(cooldownKeys, this.now());
        if (cooldown.active) {
          if (cooldown.hasRetryable) {
            hadCooldownSkipped = true;
          }
          continue;
        }
        filledGaps += 1;
        const estBars = estimateBarsInInterval(gap, parsed.timeframe);
        const gapLimit = Math.min(1000, this.viewingCacheMaxBars, Math.max(estBars + 2, 1));
        const flightKey =
          i === currentMissing.length - 1 ? streamKey : `${streamKey}|gap|${gap.startTs}|${gap.endTs}`;
        const { result, coalesced } = await this.runSafeSingleFlightTargetBackfill(
          flightKey,
          {
            instrumentId: parsed.instrumentId,
            timeframe: parsed.timeframe,
            sinceTs: gap.startTs,
            untilTs: gap.endTs - 1,
            limit: gapLimit,
            granularity: parsed.timeframe,
            includeDerivatives: false,
            ...(maxPersistedBefore !== null ? { strictSince: true } : {}),
          },
          "viewing",
          cooldownKeys,
        );
        if (!this.closed && !coalesced && result.closedBars.length > 0 && (emitAllClosed || isTailGap)) {
          this.emitBarsBackfilled({
            instrumentId: parsed.instrumentId,
            timeframe: parsed.timeframe,
            bars: result.closedBars,
            reason: "catchup",
          });
        }
        barsIngested += result.barsIngested;
        maxBackfilledTsAvailable = maxDefinedTs(maxBackfilledTsAvailable, result.maxTsAvailable);
        if (coalesced) {
          coalescedAny = true;
        }
        if (result.degraded) {
          hadDegraded = true;
          if (!result.accessBlocked) {
            hadRetryableDegraded = true;
          }
        }
      }
      return {
        barsIngested,
        maxBackfilledTsAvailable,
        coalescedAny,
        hadDegraded,
        hadRetryableDegraded,
        hadCooldownSkipped,
      };
    };

    const enqueueViewingBackgroundCatchup = (cfg: {
      readonly initialMaxTs: number | undefined;
      readonly runMissingMode: "all" | "tail_only" | "non_tail_only" | null;
      readonly needsDeep: boolean;
      readonly deferInitial?: boolean;
    }): void => {
      this.scheduleBackgroundCatchupWithRetry(
        streamKey,
        async () => {
          let bgMaxTs = cfg.initialMaxTs;
          let retryNeeded = false;
          if (cfg.runMissingMode !== null) {
            const passRes = await runViewingMissingPass(true, { mode: cfg.runMissingMode });
            bgMaxTs = maxDefinedTs(bgMaxTs, passRes.maxBackfilledTsAvailable);
            if (passRes.hadRetryableDegraded || passRes.hadCooldownSkipped) {
              retryNeeded = true;
            }
          }
          if (this.closed || !cfg.needsDeep) {
            return retryNeeded;
          }
          const effectiveCutoffTs = resolveEffectiveCutoff(bgMaxTs);
          const refreshed = await this.readPitView(
            { ...parsed, cutoffTs: effectiveCutoffTs },
            instrument,
          );
          if (
            !this.closed &&
            refreshed.bars.length > 0 &&
            refreshed.bars.length < requestedLimit
          ) {
            const deepRes = await this.fillDeepSessionHistory({
              instrument,
              timeframe: parsed.timeframe,
              targetEndTs,
              targetLimit: requestedLimit,
              initialView: refreshed,
              parsed,
              maxBackfilledTsAvailable: bgMaxTs,
              resolveEffectiveCutoff,
              archived: false,
            });
            this.emitNewlyLoadedBars(
              parsed.instrumentId,
              parsed.timeframe,
              refreshed.bars,
              deepRes.view.bars,
            );
          }
          return retryNeeded;
        },
        cfg.deferInitial ? { deferInitial: true } : undefined,
      );
    };

    // SWR local-first: when local bars already exist for a non-strict live query,
    // return immediately and catch up missing/tail bars in the background (unless awaitTailCatchup is requested).
    if (!parsed.strictCutoff && initialView.bars.length > 0) {
      if (shouldWarmDerivatives) {
        this.scheduleBackgroundDerivativeWarmup(
          instrument,
          parsed.timeframe,
          parsed.cutoffTs,
          parsed.limitBars ?? 200,
          initialView.derivatives,
        );
      }
      const needsDeepWarm = exceedsViewingRetention && initialView.bars.length < requestedLimit;
      if (parsed.awaitTailCatchup === true) {
        const maxViewingBefore = this.viewingCache.getMaxBarTsEvent(
          parsed.instrumentId,
          parsed.timeframe,
        );
        let currentView = initialView;
        let maxBackfilledTsAvailable: number | undefined;
        const maxAllowedBarTs = parsed.maxEventTs ?? parsed.cutoffTs;
        const initialLastTs = currentView.bars[currentView.bars.length - 1]?.tsEvent;
        if (
          maxViewingBefore !== null &&
          initialLastTs !== undefined &&
          maxViewingBefore > initialLastTs &&
          maxViewingBefore <= maxAllowedBarTs
        ) {
          currentView = await this.readPitView(
            { ...parsed, cutoffTs: resolveEffectiveCutoff(this.now()) },
            instrument,
          );
        }
        const latestLocalTs =
          maxViewingBefore ?? currentView.bars[currentView.bars.length - 1]?.tsEvent ?? null;
        const hasTailGap =
          latestLocalTs !== null &&
          missing.some((gap) => gap.endTs > barCloseTs(latestLocalTs, parsed.timeframe));
        const hasNonTailGap =
          latestLocalTs === null
            ? missing.length > 0
            : missing.some((gap) => gap.endTs <= barCloseTs(latestLocalTs, parsed.timeframe));

        let tailNeedsRetry = false;
        if (hasTailGap) {
          const race = await this.raceWithTimeout(
            runViewingMissingPass(true, { mode: "tail_only" }),
            this.awaitTailCatchupTimeoutMs,
          );
          if (race.timedOut) {
            tailNeedsRetry = true;
          } else if (!this.closed) {
            if (race.value.hadRetryableDegraded || race.value.hadCooldownSkipped) {
              tailNeedsRetry = true;
            }
            maxBackfilledTsAvailable = maxDefinedTs(
              maxBackfilledTsAvailable,
              race.value.maxBackfilledTsAvailable,
            );
            const postMaxViewing = this.viewingCache.getMaxBarTsEvent(
              parsed.instrumentId,
              parsed.timeframe,
            );
            const currentLastTs = currentView.bars[currentView.bars.length - 1]?.tsEvent;
            const hasNewerViewing =
              postMaxViewing !== null &&
              (currentLastTs === undefined || postMaxViewing > currentLastTs) &&
              postMaxViewing <= maxAllowedBarTs;
            if (
              race.value.barsIngested > 0 ||
              race.value.maxBackfilledTsAvailable !== undefined ||
              hasNewerViewing
            ) {
              currentView = await this.readPitView(
                { ...parsed, cutoffTs: resolveEffectiveCutoff(maxBackfilledTsAvailable ?? this.now()) },
                instrument,
              );
            }
          }
        }

        if (!this.closed && (hasNonTailGap || needsDeepWarm || tailNeedsRetry)) {
          enqueueViewingBackgroundCatchup({
            initialMaxTs: maxBackfilledTsAvailable,
            runMissingMode:
              tailNeedsRetry || hasNonTailGap
                ? tailNeedsRetry
                  ? hasNonTailGap
                    ? "all"
                    : "tail_only"
                  : "non_tail_only"
                : null,
            needsDeep: needsDeepWarm,
            deferInitial: tailNeedsRetry && !hasNonTailGap && !needsDeepWarm,
          });
        }
        return currentView;
      }

      if (missing.length > 0 || needsDeepWarm) {
        enqueueViewingBackgroundCatchup({
          initialMaxTs: undefined,
          runMissingMode: missing.length > 0 ? "all" : null,
          needsDeep: needsDeepWarm,
        });
      }
      return initialView;
    }

    const inFlight = this.autoBackfillInFlight.get(streamKey);
    let maxBackfilledTsAvailable: number | undefined;
    if (missing.length > 0) {
      const passRes = await runViewingMissingPass(false);
      maxBackfilledTsAvailable = passRes.maxBackfilledTsAvailable;

      let effectiveCutoffTs = resolveEffectiveCutoff(maxBackfilledTsAvailable);
      let refreshed = await this.readPitView({ ...parsed, cutoffTs: effectiveCutoffTs }, instrument);
      const emptyCooldownKey = `${streamKey}|empty`;
      if (
        passRes.coalescedAny &&
        !passRes.hadDegraded &&
        initialView.bars.length === 0 &&
        refreshed.bars.length === 0 &&
        targetStartTs < targetEndTs &&
        !this.isGapInCooldown(emptyCooldownKey, this.now())
      ) {
        const { result: retryRes } = await this.runSafeSingleFlightTargetBackfill(
          streamKey,
          {
            instrumentId: parsed.instrumentId,
            timeframe: parsed.timeframe,
            sinceTs: targetStartTs,
            untilTs: targetEndTs - 1,
            limit: Math.min(1000, effectiveLimit),
            granularity: parsed.timeframe,
            includeDerivatives: false,
          },
          "viewing",
          [emptyCooldownKey],
        );
        maxBackfilledTsAvailable = maxDefinedTs(maxBackfilledTsAvailable, retryRes.maxTsAvailable);
        effectiveCutoffTs = resolveEffectiveCutoff(maxBackfilledTsAvailable);
        refreshed = await this.readPitView({ ...parsed, cutoffTs: effectiveCutoffTs }, instrument);
      }

      if (exceedsViewingRetention && refreshed.bars.length > 0 && refreshed.bars.length < requestedLimit) {
        const deepRes = await this.fillDeepSessionHistory({
          instrument,
          timeframe: parsed.timeframe,
          targetEndTs,
          targetLimit: requestedLimit,
          initialView: refreshed,
          parsed,
          maxBackfilledTsAvailable,
          resolveEffectiveCutoff,
          archived: false,
        });
        refreshed = deepRes.view;
        maxBackfilledTsAvailable = deepRes.maxBackfilledTsAvailable;
        effectiveCutoffTs = resolveEffectiveCutoff(maxBackfilledTsAvailable);
      }

      if (shouldWarmDerivatives) {
        this.scheduleBackgroundDerivativeWarmup(
          instrument,
          parsed.timeframe,
          effectiveCutoffTs,
          parsed.limitBars ?? 200,
          refreshed.derivatives,
        );
      }
      return refreshed;
    }

    let currentView = initialView;
    if (currentView.bars.length === 0) {
      if (inFlight) {
        const inFlightRes = await inFlight.promise.catch(() => undefined);
        maxBackfilledTsAvailable = maxDefinedTs(
          maxBackfilledTsAvailable,
          inFlightRes?.maxTsAvailable,
        );
      }
      if (maxBackfilledTsAvailable === undefined) {
        const allStored = this.viewingCache.readBarsForQuery(
          parsed.instrumentId,
          parsed.timeframe,
          Number.MAX_SAFE_INTEGER,
        );
        for (const row of allStored) {
          maxBackfilledTsAvailable = maxDefinedTs(maxBackfilledTsAvailable, row.bar.tsAvailable);
        }
      }
      if (maxBackfilledTsAvailable !== undefined && maxBackfilledTsAvailable > parsed.cutoffTs) {
        const effectiveCutoffTs = resolveEffectiveCutoff(maxBackfilledTsAvailable);
        currentView = await this.readPitView(
          { ...parsed, cutoffTs: effectiveCutoffTs },
          instrument,
        );
      }
    }

    if (exceedsViewingRetention && currentView.bars.length > 0 && currentView.bars.length < requestedLimit) {
      const deepRes = await this.fillDeepSessionHistory({
        instrument,
        timeframe: parsed.timeframe,
        targetEndTs,
        targetLimit: requestedLimit,
        initialView: currentView,
        parsed,
        maxBackfilledTsAvailable,
        resolveEffectiveCutoff,
        archived: false,
      });
      currentView = deepRes.view;
      maxBackfilledTsAvailable = deepRes.maxBackfilledTsAvailable;
    }

    if (shouldWarmDerivatives) {
      this.scheduleBackgroundDerivativeWarmup(
        instrument,
        parsed.timeframe,
        resolveEffectiveCutoff(maxBackfilledTsAvailable),
        parsed.limitBars ?? 200,
        currentView.derivatives,
      );
    }
    return currentView;
  }

  private async queryPitArchivedLive(params: {
    readonly parsed: PitQueryOptions;
    readonly instrument: Instrument;
    readonly initialView: PointInTimeView;
    readonly nowTs: number;
    readonly maxDefinedTs: (a: number | undefined, b: number | undefined) => number | undefined;
    readonly resolveEffectiveCutoff: (maxTs: number | undefined) => number;
  }): Promise<PointInTimeView> {
    const { parsed, instrument, initialView, nowTs, maxDefinedTs, resolveEffectiveCutoff } =
      params;
    const streamKey = `${parsed.instrumentId}|${parsed.timeframe}`;
    const maxPersisted = this.getMaxPersistedBarTs(parsed.instrumentId, parsed.timeframe);
    const archivedEndTs = latestClosedBarEndTs(parsed.cutoffTs, parsed.timeframe);
    const needsEmptyFill = initialView.bars.length === 0;
    const needsForwardCatchup =
      maxPersisted !== null && barCloseTs(maxPersisted, parsed.timeframe) < archivedEndTs;
    const shouldWarmDerivatives =
      parsed.includeDerivatives &&
      instrument.contractType === "perpetual" &&
      (needsEmptyFill ||
        needsForwardCatchup ||
        this.needsDerivativeWarmup(
          initialView,
          parsed.timeframe,
          parsed.cutoffTs,
          parsed.limitBars ?? 200,
        ));

    const archivedRequestedLimit = Math.min(parsed.limitBars ?? 200, MAX_LIVE_SESSION_QUERY_BARS);
    const archivedTargetStartTs = stepBarWindowStart(
      archivedEndTs,
      parsed.timeframe,
      archivedRequestedLimit,
    );
    const archivedRetentionFloorTs =
      archivedEndTs - this.viewingCache.getBarRetentionSpanMs(parsed.timeframe);
    const archivedExceedsRetention =
      archivedRequestedLimit > this.viewingCacheMaxBars ||
      archivedTargetStartTs < archivedRetentionFloorTs;

    const attemptKey = `${parsed.instrumentId}|${parsed.timeframe}|${needsForwardCatchup ? maxPersisted : "empty"}`;
    const catchupCooldownKey =
      needsForwardCatchup && maxPersisted !== null
        ? `${streamKey}|catchup|${maxPersisted}`
        : `${streamKey}|empty`;

    const runArchivedEmptyOrForwardPass = async (): Promise<
      | {
          readonly status: "ran";
          readonly result: InternalBackfillResult;
          readonly coalesced: boolean;
        }
      | { readonly status: "skipped_cooldown"; readonly retryable: boolean }
      | { readonly status: "noop" }
    > => {
      const curMaxPersisted = this.getMaxPersistedBarTs(parsed.instrumentId, parsed.timeframe);
      const curNeedsEmptyFill = needsEmptyFill && curMaxPersisted === null;
      const curNeedsForwardCatchup =
        curMaxPersisted !== null && barCloseTs(curMaxPersisted, parsed.timeframe) < archivedEndTs;
      if (!(curNeedsEmptyFill || curNeedsForwardCatchup)) {
        return { status: "noop" };
      }
      const curAttemptKey = `${parsed.instrumentId}|${parsed.timeframe}|${curNeedsForwardCatchup ? curMaxPersisted : "empty"}`;
      const curCatchupCooldownKey =
        curNeedsForwardCatchup && curMaxPersisted !== null
          ? `${streamKey}|catchup|${curMaxPersisted}`
          : `${streamKey}|empty`;
      if (this.autoBackfilledKeys.has(curAttemptKey)) {
        return { status: "noop" };
      }
      const cooldownReason = this.getGapCooldownReason(curCatchupCooldownKey, this.now());
      if (cooldownReason !== null) {
        return { status: "skipped_cooldown", retryable: cooldownReason === "transient" };
      }
      const targetEndTs = latestClosedBarEndTs(parsed.cutoffTs, parsed.timeframe);
      const untilTs = targetEndTs > 0 ? targetEndTs - 1 : parsed.cutoffTs;
      const limit = curNeedsForwardCatchup ? this.maxGapBars : (parsed.limitBars ?? 200);
      let sinceTs: number;
      let bridgeJobRange: { readonly startTs: number; readonly endTs: number } | null = null;
      if (curNeedsForwardCatchup && curMaxPersisted !== null) {
        const gapStart = barCloseTs(curMaxPersisted, parsed.timeframe);
        const bounds = this.computeGapBridgeBounds(gapStart, parsed.cutoffTs, parsed.timeframe);
        sinceTs = bounds.clampedStart;
        bridgeJobRange = bounds.bridgeJobRange;
      } else {
        sinceTs = this.computeDefaultBackfillSince(parsed.cutoffTs, parsed.timeframe, limit);
      }

      const { result, coalesced } = await this.runSafeSingleFlightTargetBackfill(
        streamKey,
        {
          instrumentId: parsed.instrumentId,
          timeframe: parsed.timeframe,
          sinceTs,
          untilTs,
          limit,
          granularity: parsed.timeframe,
          includeDerivatives: false,
          ...(curNeedsForwardCatchup ? { strictSince: true } : {}),
        },
        "hot",
        [curCatchupCooldownKey],
      );
      if (!result.degraded && result.barsIngested > 0) {
        this.autoBackfilledKeys.add(curAttemptKey);
      }
      if (!this.closed && curNeedsForwardCatchup && !coalesced && result.closedBars.length > 0) {
        this.emitBarsBackfilled({
          instrumentId: parsed.instrumentId,
          timeframe: parsed.timeframe,
          bars: result.closedBars,
          reason: "catchup",
        });
      }
      if (!this.closed && !result.degraded && bridgeJobRange) {
        await this.enqueueGapBridgeJob(
          instrument,
          parsed.timeframe,
          bridgeJobRange.startTs,
          bridgeJobRange.endTs,
        );
      }
      return { status: "ran", result, coalesced };
    };

    const runArchivedInternalGapsPass = async (
      viewToInspect: PointInTimeView,
      emitHealed: boolean,
    ): Promise<{
      readonly healedInternal: boolean;
      readonly maxTsAvailable: number | undefined;
      readonly hadDegraded: boolean;
      readonly hadCooldownSkipped: boolean;
    }> => {
      if (this.closed || viewToInspect.bars.length <= 1) {
        return {
          healedInternal: false,
          maxTsAvailable: undefined,
          hadDegraded: false,
          hadCooldownSkipped: false,
        };
      }
      const internalGaps = findBarGaps(viewToInspect.bars);
      let healedInternal = false;
      let hadDegraded = false;
      let hadCooldownSkipped = false;
      let maxTsAvailable: number | undefined;
      let count = 0;
      for (let i = internalGaps.length - 1; i >= 0; i -= 1) {
        if (this.closed || count >= 2) {
          break;
        }
        const gap = internalGaps[i]!;
        if (estimateBarsInInterval(gap, parsed.timeframe) > this.maxGapBars) {
          continue;
        }
        const gapKey = `${streamKey}|${gap.startTs}|${gap.endTs}`;
        const gapCooldownReason = this.getGapCooldownReason(gapKey, this.now());
        if (gapCooldownReason !== null) {
          if (gapCooldownReason === "transient") {
            hadCooldownSkipped = true;
          }
          continue;
        }
        count += 1;
        const { result: res, coalesced } = await this.runSingleFlightBackfill(
          `${streamKey}|hotgap|${gap.startTs}|${gap.endTs}`,
          async () => {
            try {
              const inner = await this.backfillIntoTarget(
                {
                  instrumentId: parsed.instrumentId,
                  timeframe: parsed.timeframe,
                  sinceTs: gap.startTs,
                  untilTs: gap.endTs - 1,
                  limit: this.maxGapBars,
                  granularity: parsed.timeframe,
                  includeDerivatives: false,
                  strictSince: true,
                },
                "hot",
              );
              if (inner.degraded) {
                this.markGapCooldown(
                  gapKey,
                  this.now(),
                  inner.accessBlocked ? "access_blocked" : "transient",
                );
              } else if (inner.closedBars.length === 0) {
                this.markGapCooldown(gapKey, this.now(), "empty");
              }
              return inner;
            } catch (error) {
              const accessBlocked = isExchangeAccessBlockedError(error);
              this.markGapCooldown(
                gapKey,
                this.now(),
                accessBlocked ? "access_blocked" : "transient",
              );
              return {
                ...TalariaDataFoundation.emptyDegradedBackfillResult(),
                ...(accessBlocked ? { accessBlocked: true } : {}),
              };
            }
          },
        );
        if (!this.closed && emitHealed && !coalesced && res.closedBars.length > 0) {
          this.emitBarsBackfilled({
            instrumentId: parsed.instrumentId,
            timeframe: parsed.timeframe,
            bars: res.closedBars,
            reason: "catchup",
          });
        }
        maxTsAvailable = maxDefinedTs(maxTsAvailable, res.maxTsAvailable);
        if (res.degraded && !res.accessBlocked) {
          hadDegraded = true;
        }
        if (res.barsIngested > 0) {
          healedInternal = true;
        }
      }
      return { healedInternal, maxTsAvailable, hadDegraded, hadCooldownSkipped };
    };

    const enqueueArchivedBackgroundCatchup = (cfg: {
      readonly initialMaxTs: number | undefined;
      readonly runForward: boolean;
      readonly deferInitial?: boolean;
      readonly initialView?: PointInTimeView;
    }): void => {
      let reusableInitialView = cfg.deferInitial ? undefined : cfg.initialView;
      this.scheduleBackgroundCatchupWithRetry(
        streamKey,
        async () => {
          const attemptInitialView = reusableInitialView;
          reusableInitialView = undefined;
          let bgMaxTs = cfg.initialMaxTs;
          let retryNeeded = false;
          let ranForwardIngested = false;
          if (cfg.runForward) {
            const passRes = await runArchivedEmptyOrForwardPass();
            if (passRes.status === "skipped_cooldown" && passRes.retryable) {
              retryNeeded = true;
            } else if (passRes.status === "ran") {
              ranForwardIngested = passRes.result.barsIngested > 0;
              bgMaxTs = maxDefinedTs(bgMaxTs, passRes.result.maxTsAvailable);
              if (passRes.result.degraded && !passRes.result.accessBlocked) {
                retryNeeded = true;
              }
            }
          }
          if (this.closed) {
            return false;
          }
          let latestView =
            !ranForwardIngested && attemptInitialView !== undefined && bgMaxTs === cfg.initialMaxTs
              ? attemptInitialView
              : await this.readPitView(
                  { ...parsed, cutoffTs: resolveEffectiveCutoff(bgMaxTs) },
                  instrument,
                );
          const gapPass = await runArchivedInternalGapsPass(latestView, true);
          bgMaxTs = maxDefinedTs(bgMaxTs, gapPass.maxTsAvailable);
          if (gapPass.hadDegraded || gapPass.hadCooldownSkipped) {
            retryNeeded = true;
          }
          if (!this.closed && gapPass.healedInternal) {
            latestView = await this.readPitView(
              { ...parsed, cutoffTs: resolveEffectiveCutoff(bgMaxTs) },
              instrument,
            );
          }
          if (
            !this.closed &&
            archivedExceedsRetention &&
            latestView.bars.length > 0 &&
            latestView.bars.length < archivedRequestedLimit
          ) {
            const deepArchived = await this.fillDeepSessionHistory({
              instrument,
              timeframe: parsed.timeframe,
              targetEndTs: archivedEndTs,
              targetLimit: archivedRequestedLimit,
              initialView: latestView,
              parsed,
              maxBackfilledTsAvailable: bgMaxTs,
              resolveEffectiveCutoff,
              archived: true,
            });
            this.emitNewlyLoadedBars(
              parsed.instrumentId,
              parsed.timeframe,
              latestView.bars,
              deepArchived.view.bars,
            );
          }
          return retryNeeded;
        },
        cfg.deferInitial ? { deferInitial: true } : undefined,
      );
    };

    // SWR local-first: when archived local bars already exist for a non-strict live query,
    // return immediately and catch up tail/gaps/deep history in the background.
    if (!parsed.strictCutoff && !needsEmptyFill) {
      if (shouldWarmDerivatives) {
        this.scheduleBackgroundDerivativeWarmup(
          instrument,
          parsed.timeframe,
          initialView.cutoffTs,
          parsed.limitBars ?? 200,
          initialView.derivatives,
        );
      }
      const catchupEligible = needsForwardCatchup && !this.autoBackfilledKeys.has(attemptKey);
      const catchupCooldownReason = catchupEligible
        ? this.getGapCooldownReason(catchupCooldownKey, nowTs)
        : null;
      const shouldRunCatchup = catchupEligible && catchupCooldownReason === null;
      const catchupInTransientCooldown =
        catchupEligible && catchupCooldownReason === "transient";
      const classifyInternalGaps = (
        bars: readonly BarRecord[],
        ts: number,
      ): { readonly hasReady: boolean; readonly hasDeferred: boolean } => {
        if (bars.length <= 1) {
          return { hasReady: false, hasDeferred: false };
        }
        let hasReady = false;
        let hasDeferred = false;
        for (const gap of findBarGaps(bars)) {
          if (estimateBarsInInterval(gap, parsed.timeframe) > this.maxGapBars) {
            continue;
          }
          const reason = this.getGapCooldownReason(
            `${streamKey}|${gap.startTs}|${gap.endTs}`,
            ts,
          );
          if (reason === null) {
            hasReady = true;
          } else if (reason === "transient") {
            hasDeferred = true;
          }
        }
        return { hasReady, hasDeferred };
      };
      const initialInternalGaps = classifyInternalGaps(initialView.bars, nowTs);
      const shouldRunDeep =
        archivedExceedsRetention && initialView.bars.length < archivedRequestedLimit;

      if (parsed.awaitTailCatchup === true) {
        let currentView = initialView;
        let maxBackfilledTsAvailable: number | undefined;
        const maxAllowedBarTs = parsed.maxEventTs ?? parsed.cutoffTs;
        const initialLastTs = currentView.bars[currentView.bars.length - 1]?.tsEvent;
        if (
          maxPersisted !== null &&
          initialLastTs !== undefined &&
          maxPersisted > initialLastTs &&
          maxPersisted <= maxAllowedBarTs
        ) {
          currentView = await this.readPitView(
            { ...parsed, cutoffTs: resolveEffectiveCutoff(this.now()) },
            instrument,
          );
        }
        let tailNeedsRetry = catchupInTransientCooldown;
        if (shouldRunCatchup) {
          const race = await this.raceWithTimeout(
            runArchivedEmptyOrForwardPass(),
            this.awaitTailCatchupTimeoutMs,
          );
          if (race.timedOut) {
            tailNeedsRetry = true;
          } else if (race.value.status === "skipped_cooldown" && race.value.retryable) {
            tailNeedsRetry = true;
          } else if (race.value.status === "ran" && !this.closed) {
            if (race.value.result.degraded && !race.value.result.accessBlocked) {
              tailNeedsRetry = true;
            }
            maxBackfilledTsAvailable = maxDefinedTs(
              maxBackfilledTsAvailable,
              race.value.result.maxTsAvailable,
            );
            const postMaxPersisted = this.getMaxPersistedBarTs(
              parsed.instrumentId,
              parsed.timeframe,
            );
            const currentLastTs = currentView.bars[currentView.bars.length - 1]?.tsEvent;
            const hasNewerPersisted =
              postMaxPersisted !== null &&
              (currentLastTs === undefined || postMaxPersisted > currentLastTs) &&
              postMaxPersisted <= maxAllowedBarTs;
            if (race.value.result.barsIngested > 0 || hasNewerPersisted) {
              currentView = await this.readPitView(
                { ...parsed, cutoffTs: resolveEffectiveCutoff(maxBackfilledTsAvailable ?? this.now()) },
                instrument,
              );
            }
          }
        }

        const stillInternalGaps = classifyInternalGaps(currentView.bars, this.now());
        const stillHasInternalGap = stillInternalGaps.hasReady || stillInternalGaps.hasDeferred;
        const stillNeedsDeep =
          archivedExceedsRetention && currentView.bars.length < archivedRequestedLimit;

        if (!this.closed && (tailNeedsRetry || stillHasInternalGap || stillNeedsDeep)) {
          enqueueArchivedBackgroundCatchup({
            initialMaxTs: maxBackfilledTsAvailable,
            runForward: tailNeedsRetry,
            deferInitial: !stillInternalGaps.hasReady && !stillNeedsDeep,
            initialView: currentView,
          });
        }
        return currentView;
      }

      const hasAnyInternalGap = initialInternalGaps.hasReady || initialInternalGaps.hasDeferred;
      if (shouldRunCatchup || catchupInTransientCooldown || hasAnyInternalGap || shouldRunDeep) {
        enqueueArchivedBackgroundCatchup({
          initialMaxTs: undefined,
          runForward: shouldRunCatchup || catchupInTransientCooldown,
          deferInitial: !shouldRunCatchup && !initialInternalGaps.hasReady && !shouldRunDeep,
          initialView,
        });
      }
      return initialView;
    }

    let currentView = initialView;
    let maxBackfilledTsAvailable: number | undefined;
    const firstPass = await runArchivedEmptyOrForwardPass();
    if (firstPass.status === "ran") {
      maxBackfilledTsAvailable = maxDefinedTs(
        maxBackfilledTsAvailable,
        firstPass.result.maxTsAvailable,
      );
      let effectiveCutoffTs = resolveEffectiveCutoff(maxBackfilledTsAvailable);
      currentView = await this.readPitView({ ...parsed, cutoffTs: effectiveCutoffTs }, instrument);
      if (
        firstPass.coalesced &&
        !firstPass.result.degraded &&
        needsEmptyFill &&
        currentView.bars.length === 0 &&
        !this.autoBackfilledKeys.has(attemptKey) &&
        !this.isGapInCooldown(catchupCooldownKey, this.now())
      ) {
        const retryPass = await runArchivedEmptyOrForwardPass();
        if (retryPass.status === "ran") {
          maxBackfilledTsAvailable = maxDefinedTs(
            maxBackfilledTsAvailable,
            retryPass.result.maxTsAvailable,
          );
          effectiveCutoffTs = resolveEffectiveCutoff(maxBackfilledTsAvailable);
          currentView = await this.readPitView(
            { ...parsed, cutoffTs: effectiveCutoffTs },
            instrument,
          );
        }
      }
    }

    const gapPass = await runArchivedInternalGapsPass(currentView, false);
    maxBackfilledTsAvailable = maxDefinedTs(maxBackfilledTsAvailable, gapPass.maxTsAvailable);
    if (gapPass.healedInternal) {
      const effectiveCutoffTs = resolveEffectiveCutoff(maxBackfilledTsAvailable);
      currentView = await this.readPitView({ ...parsed, cutoffTs: effectiveCutoffTs }, instrument);
    }

    if (
      archivedExceedsRetention &&
      currentView.bars.length > 0 &&
      currentView.bars.length < archivedRequestedLimit
    ) {
      const deepArchived = await this.fillDeepSessionHistory({
        instrument,
        timeframe: parsed.timeframe,
        targetEndTs: archivedEndTs,
        targetLimit: archivedRequestedLimit,
        initialView: currentView,
        parsed,
        maxBackfilledTsAvailable,
        resolveEffectiveCutoff,
        archived: true,
      });
      currentView = deepArchived.view;
      maxBackfilledTsAvailable = deepArchived.maxBackfilledTsAvailable;
    }

    if (shouldWarmDerivatives) {
      this.scheduleBackgroundDerivativeWarmup(
        instrument,
        parsed.timeframe,
        currentView.cutoffTs,
        parsed.limitBars ?? 200,
        currentView.derivatives,
      );
    }
    return currentView;
  }

  async freezeEvidenceSnapshot(
    options: PitQueryOptions,
    reason: SnapshotReason,
    freezeOptions?: FreezeEvidenceSnapshotOptions,
  ): Promise<EvidenceSnapshot> {
    this.assertWritable("freezeEvidenceSnapshot");
    const parsedReason = SnapshotReasonSchema.parse(reason);
    let baseView: PointInTimeView;
    if (freezeOptions?.evaluatedView !== undefined) {
      const ev = freezeOptions.evaluatedView;
      if (
        ev.instrument.instrumentId !== options.instrumentId ||
        ev.timeframe !== options.timeframe ||
        ev.cutoffTs !== options.cutoffTs
      ) {
        throw new Error(
          "evaluatedView must match options.instrumentId, options.timeframe, and options.cutoffTs",
        );
      }
      for (const bar of ev.bars) {
        if (bar.instrumentId !== options.instrumentId) {
          throw new Error(
            `evaluatedView bar instrumentId mismatch: ${bar.instrumentId} !== ${options.instrumentId}`,
          );
        }
        if (bar.timeframe !== options.timeframe) {
          throw new Error(
            `evaluatedView bar timeframe mismatch: ${bar.timeframe} !== ${options.timeframe}`,
          );
        }
        if (!bar.isClosed) {
          throw new Error(`evaluatedView bar must be closed at tsEvent=${bar.tsEvent}`);
        }
        if (barCloseTs(bar.tsEvent, options.timeframe) > options.cutoffTs) {
          throw new Error(
            `evaluatedView bar closeTs violates PIT cutoffTs: ${barCloseTs(bar.tsEvent, options.timeframe)} > ${options.cutoffTs}`,
          );
        }
        if (bar.tsAvailable > options.cutoffTs) {
          throw new Error(
            `evaluatedView bar violates PIT cutoffTs: ${bar.tsAvailable} > ${options.cutoffTs}`,
          );
        }
      }
      for (const deriv of ev.derivatives) {
        if (deriv.instrumentId !== options.instrumentId) {
          throw new Error(
            `evaluatedView derivative instrumentId mismatch: ${deriv.instrumentId} !== ${options.instrumentId}`,
          );
        }
        if (deriv.tsAvailable > options.cutoffTs) {
          throw new Error(
            `evaluatedView derivative violates PIT cutoffTs: ${deriv.tsAvailable} > ${options.cutoffTs}`,
          );
        }
      }
      baseView = ev;
    } else {
      baseView = await this.queryPit({ ...options, strictCutoff: true });
    }
    const mergedExtra = freezeOptions?.extraTimeframeBars ?? baseView.extraTimeframeBars;
    if (mergedExtra !== undefined) {
      for (const [tf, bars] of Object.entries(mergedExtra)) {
        const expectedTf = TimeframeSchema.parse(tf);
        if (!bars) continue;
        for (const bar of bars) {
          if (bar.instrumentId !== options.instrumentId) {
            throw new Error(
              `extraTimeframeBars[${expectedTf}] bar instrumentId mismatch: ${bar.instrumentId} !== ${options.instrumentId}`,
            );
          }
          if (bar.timeframe !== expectedTf) {
            throw new Error(
              `extraTimeframeBars[${expectedTf}] bar timeframe mismatch: ${bar.timeframe} !== ${expectedTf}`,
            );
          }
          if (!bar.isClosed) {
            throw new Error(
              `extraTimeframeBars[${expectedTf}] bar must be closed at tsEvent=${bar.tsEvent}`,
            );
          }
          if (barCloseTs(bar.tsEvent, expectedTf) > options.cutoffTs) {
            throw new Error(
              `extraTimeframeBars[${expectedTf}] bar closeTs violates PIT cutoffTs: ${barCloseTs(bar.tsEvent, expectedTf)} > ${options.cutoffTs}`,
            );
          }
          if (bar.tsAvailable > options.cutoffTs) {
            throw new Error(
              `extraTimeframeBars[${expectedTf}] bar violates PIT cutoffTs: ${bar.tsAvailable} > ${options.cutoffTs}`,
            );
          }
        }
      }
    }
    const pairedSpotInstrumentId =
      freezeOptions?.pairedSpotInstrumentId ?? baseView.pairedSpotInstrumentId;
    const pairedSpotBars = freezeOptions?.pairedSpotBars ?? baseView.pairedSpotBars;
    if (pairedSpotBars !== undefined) {
      if (pairedSpotBars.length > 0 && !pairedSpotInstrumentId) {
        throw new Error("pairedSpotInstrumentId is required when pairedSpotBars is non-empty");
      }
      for (const bar of pairedSpotBars) {
        if (bar.instrumentId !== pairedSpotInstrumentId) {
          throw new Error(
            `pairedSpotBars bar instrumentId mismatch: ${bar.instrumentId} !== ${String(pairedSpotInstrumentId)}`,
          );
        }
        if (!bar.isClosed) {
          throw new Error(`pairedSpotBars bar must be closed at tsEvent=${bar.tsEvent}`);
        }
        if (barCloseTs(bar.tsEvent, bar.timeframe) > options.cutoffTs) {
          throw new Error(
            `pairedSpotBars bar closeTs violates PIT cutoffTs: ${barCloseTs(bar.tsEvent, bar.timeframe)} > ${options.cutoffTs}`,
          );
        }
        if (bar.tsAvailable > options.cutoffTs) {
          throw new Error(
            `pairedSpotBars bar violates PIT cutoffTs: ${bar.tsAvailable} > ${options.cutoffTs}`,
          );
        }
      }
    }
    const explicitFrozenExtra = freezeOptions?.frozenExtraTimeframes ?? baseView.frozenExtraTimeframes;
    const view: PointInTimeView = {
      ...baseView,
      ...(mergedExtra !== undefined ? { extraTimeframeBars: mergedExtra } : {}),
      ...(explicitFrozenExtra !== undefined ? { frozenExtraTimeframes: explicitFrozenExtra } : {}),
      ...(pairedSpotInstrumentId !== undefined ? { pairedSpotInstrumentId } : {}),
      ...(pairedSpotBars !== undefined ? { pairedSpotBars } : {}),
    };
    return this.snapshotStore.freeze(view, parsedReason, this.now(), freezeOptions);
  }

  async getEvidenceSnapshot(snapshotId: string): Promise<EvidenceSnapshot | null> {
    this.assertOpen();
    return this.snapshotStore.getVerified(snapshotId);
  }

  async listEvidenceSnapshots(
    filter?: ListEvidenceSnapshotsFilter,
  ): Promise<readonly EvidenceSnapshot[]> {
    this.assertOpen();
    return this.snapshotStore.list(filter);
  }

  getHotStats(): HotStoreStats {
    return this.hotStore.getStats();
  }

  getManifestPartitions(): readonly ColdPartitionEntry[] {
    return this.manifestStore.listActivePartitions();
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    while (this.warmupWaiters.length > 0) {
      this.warmupWaiters.shift()?.();
    }
    if (this.compactionTimer !== null) {
      clearTimeout(this.compactionTimer);
      this.compactionTimer = null;
      this.compactionScheduled = false;
    }
    this.clearBackgroundCatchupRetriesByPrefix();
    this.closeAbortController.abort();
    for (const channel of this.channels.values()) {
      channel.latestTick = undefined;
      channel.abortController.abort();
      for (const wake of channel.closeListeners) {
        wake();
      }
    }
    this.channels.clear();
    this.feedStatuses.clear();
    this.streamHealthStates.clear();
    for (const sup of this.marketTickerSupervisors.values()) {
      sup.abortController.abort();
    }
    const tickerTasks = Array.from(this.marketTickerSupervisors.values(), (s) => s.done);
    this.marketTickerSupervisors.clear();
    this.marketTickerListeners.clear();
    this.latestMarketTickersByInstrument.clear();
    await this.feed.close?.();
    await this.downloadManager.close();
    await Promise.allSettled([
      ...tickerTasks,
      ...this.warmupInFlight.values(),
      ...this.backgroundDerivWarmupInFlight.values(),
      ...this.backgroundCatchupInFlight.values(),
      ...this.cancelGuardedBackfillsInFlight,
      ...Array.from(this.autoBackfillInFlight.values(), (entry) => entry.promise),
    ]);
    await this.flushQueue.catch(() => {});
    await this.promotionQueue.catch(() => {});
    this.drainPendingUnlinkPaths();
    this.clearSessionHistoryForInstrument();
    this.snapshotStore.close();
    this.manifestStore.close();
    this.hotStore.close();
    this.viewingCache.close();
    this.coldStore.close();
    this.duckSession.close();
  }
}

export function createDataFoundation(options: TalariaDataFoundationOptions): TalariaDataFoundation {
  return new TalariaDataFoundation(options);
}
