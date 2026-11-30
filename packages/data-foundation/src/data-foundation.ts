import { mkdirSync } from "node:fs";
import {
  BarRecordSchema,
  DERIVATIVE_KINDS,
  DerivativeRecordSchema,
  LiquidationRecordSchema,
  MicrostructureCoverageNoticeSchema,
  OrderBookSummaryRecordSchema,
  PitQueryOptionsSchema,
  SnapshotReasonSchema,
  type BarRecord,
  type ContractType,
  type CreateDownloadJobInput,
  type DataFoundation,
  type DerivativeKind,
  type DerivativeRecord,
  type DownloadJob,
  type EvidenceSnapshot,
  type FeedConnectionMode,
  type FeedStreamStatus,
  type Instrument,
  type LiquidationRecord,
  type MarketTickEvent,
  type MicrostructureCoverageNotice,
  type OrderBookSummaryRecord,
  type PitQueryOptions,
  type PointInTimeView,
  type SnapshotReason,
  type Timeframe,
  type VenueDescriptor,
} from "@talaria/types";
import {
  BINANCE_EXCHANGE_MARKETS,
  DEFAULT_VENUES,
  FileInstrumentCatalog,
  OKX_EXCHANGE_MARKETS,
  OKX_VENUE,
  type InstrumentInput,
} from "./catalog.js";
import { ColdStore } from "./cold-store.js";
import { timeframeToMs, utcMonthKey } from "./decimal-normalize.js";
import { DownloadManager } from "./download-manager.js";
import { DuckDbSession } from "./duckdb-session.js";
import {
  HotStore,
  type HotBarRow,
  type HotDerivativeRow,
  type HotLiquidationRow,
  type HotOrderBookSummaryRow,
  type HotStoreStats,
} from "./hot-store.js";
import { ManifestStore, type ColdPartitionEntry } from "./manifest-store.js";
import { FixtureMarketFeed, type HistoricalQueryOptions, type MarketFeed } from "./market-feed.js";
import { MultiVenueMarketFeed } from "./multi-venue-feed.js";
import { SnapshotStore } from "./snapshot-store.js";

export interface TalariaDataFoundationOptions {
  readonly dataDir: string;
  readonly feed?: MarketFeed;
  readonly flushThreshold?: number;
  readonly autoBackfillOnEmpty?: boolean;
  readonly feedMode?: "LIVE" | "DEMO";
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxGapBars?: number;
  readonly now?: () => number;
  readonly initialInstruments?: readonly InstrumentInput[];
}

export interface FlushResult {
  readonly flushedBars: number;
  readonly flushedDerivatives: number;
  readonly flushedLiquidations?: number;
  readonly flushedOrderBookSummaries?: number;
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

interface ChannelState {
  readonly subscribers: Set<(tick: MarketTickEvent) => void>;
  readonly closeListeners: Set<() => void>;
  readonly abortController: AbortController;
  pumpStarted: boolean;
}

interface ThrottleEntry {
  readonly bucket: number;
  readonly value: string;
  readonly nextFundingTs?: number;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
  private readonly feedMode: "LIVE" | "DEMO";
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxGapBars: number;
  private readonly now: () => number;
  private readonly hotStore: HotStore;
  private readonly manifestStore: ManifestStore;
  private readonly duckSession: DuckDbSession;
  private readonly coldStore: ColdStore;
  private readonly snapshotStore: SnapshotStore;
  private readonly downloadManager: DownloadManager;

  private readonly channels = new Map<string, ChannelState>();
  private readonly autoBackfilledKeys = new Set<string>();
  private readonly autoBackfillInFlight = new Map<string, Promise<void>>();
  private readonly discoveredByVenue = new Map<string, readonly Instrument[]>();
  private readonly latestDerivativesByInstrument = new Map<string, Map<DerivativeKind, DerivativeRecord>>();
  private readonly throttledDerivativeBuckets = new Map<string, ThrottleEntry>();
  private readonly latestOrderBookByInstrument = new Map<string, OrderBookSummaryRecord>();
  private readonly recentLiquidationsByInstrument = new Map<string, LiquidationRecord[]>();
  private readonly throttledOrderBookBuckets = new Map<string, number>();
  private readonly feedStatuses = new Map<string, FeedStreamStatus>();
  private readonly feedStatusListeners = new Set<(status: FeedStreamStatus) => void>();
  private readonly derivativeListeners = new Set<(record: DerivativeRecord) => void>();
  private readonly liquidationListeners = new Set<(record: LiquidationRecord) => void>();
  private readonly orderBookListeners = new Set<(record: OrderBookSummaryRecord) => void>();
  private readonly downloadListeners = new Set<(job: DownloadJob) => void>();

  private flushQueue: Promise<FlushResult> = Promise.resolve({
    flushedBars: 0,
    flushedDerivatives: 0,
    flushedLiquidations: 0,
    flushedOrderBookSummaries: 0,
    partitions: [],
  });
  private closed = false;

  constructor(options: TalariaDataFoundationOptions) {
    this.dataDir = options.dataDir;
    mkdirSync(this.dataDir, { recursive: true });
    this.instruments = new FileInstrumentCatalog(this.dataDir);
    if (options.initialInstruments) {
      for (const item of options.initialInstruments) {
        this.instruments.add(item);
      }
    }
    this.feed = options.feed ?? new MultiVenueMarketFeed({ now: options.now });
    this.flushThreshold = options.flushThreshold ?? DEFAULT_FLUSH_THRESHOLD;
    this.autoBackfillOnEmpty = options.autoBackfillOnEmpty ?? false;
    this.feedMode =
      options.feedMode ?? (this.feed instanceof FixtureMarketFeed ? "DEMO" : "LIVE");
    this.initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.maxGapBars = options.maxGapBars ?? DEFAULT_MAX_GAP_BARS;
    this.now = options.now ?? (() => Date.now());
    this.hotStore = new HotStore(this.dataDir);
    this.manifestStore = new ManifestStore(this.dataDir);
    this.duckSession = new DuckDbSession();
    this.coldStore = new ColdStore(this.dataDir, this.duckSession);
    this.snapshotStore = new SnapshotStore(this.dataDir, this.duckSession);
    this.downloadManager = new DownloadManager({
      dataDir: this.dataDir,
      hotStore: this.hotStore,
      manifestStore: this.manifestStore,
      now: this.now,
      runner: {
        resolveInstrument: (instrumentId) => this.resolveOrDiscoverInstrument(instrumentId),
        backfillChunk: async ({ instrument, timeframe, sinceTs, untilTs }) => {
          const bars = await this.feed.fetchHistoricalBars(instrument, timeframe, {
            sinceTs,
            untilTs,
          });
          let count = 0;
          for (const bar of bars) {
            if (bar.isClosed) {
              this.hotStore.appendBar(bar);
              count += 1;
            }
          }
          return count;
        },
        backfillDerivativesChunk: async ({ instrument, sinceTs, untilTs }) => {
          if (instrument.contractType === "spot") {
            return 0;
          }
          const derivs = await this.feed.fetchHistoricalDerivatives(
            instrument,
            DERIVATIVE_KINDS,
            { sinceTs, untilTs },
          );
          for (const d of derivs) {
            this.recordLatestDerivative(d);
            this.hotStore.appendDerivative(d);
          }
          return derivs.length;
        },
        flushColdStore: async () => {
          await this.flushColdStore();
        },
      },
    });
    this.downloadManager.onUpdated((job) => {
      for (const listener of this.downloadListeners) {
        listener(job);
      }
    });
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("TalariaDataFoundation is closed");
    }
  }

  private resolveOrDiscoverInstrument(instrumentId: string): Instrument {
    const existing = this.instruments.get(instrumentId);
    if (existing) {
      return existing;
    }
    const candidate =
      OKX_EXCHANGE_MARKETS.find((m) => m.instrumentId === instrumentId) ??
      BINANCE_EXCHANGE_MARKETS.find((m) => m.instrumentId === instrumentId);
    if (candidate) {
      return this.instruments.add(candidate);
    }
    throw new Error(`Unknown instrumentId: ${instrumentId}`);
  }

  private updateFeedStatus(
    streamKey: string,
    patch: Omit<FeedStreamStatus, "streamKey" | "updatedTs">,
  ): void {
    const status: FeedStreamStatus = {
      streamKey,
      ...patch,
      updatedTs: this.now(),
    };
    this.feedStatuses.set(streamKey, status);
    for (const listener of this.feedStatusListeners) {
      listener(status);
    }
  }

  getFeedStatuses(): readonly FeedStreamStatus[] {
    return Array.from(this.feedStatuses.values());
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

  onLiquidationTick(listener: (record: LiquidationRecord) => void): () => void {
    this.liquidationListeners.add(listener);
    return () => {
      this.liquidationListeners.delete(listener);
    };
  }

  onOrderBookSummaryTick(listener: (record: OrderBookSummaryRecord) => void): () => void {
    this.orderBookListeners.add(listener);
    return () => {
      this.orderBookListeners.delete(listener);
    };
  }

  onDownloadJobUpdated(listener: (job: DownloadJob) => void): () => void {
    this.downloadListeners.add(listener);
    return () => {
      this.downloadListeners.delete(listener);
    };
  }

  enqueueDownloadJob(input: CreateDownloadJobInput): Promise<DownloadJob> {
    this.assertOpen();
    return this.downloadManager.enqueue(input);
  }

  listDownloadJobs(): readonly DownloadJob[] {
    return this.downloadManager.listJobs();
  }

  controlDownloadJob(
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<DownloadJob | null> {
    this.assertOpen();
    return this.downloadManager.control(jobId, action);
  }

  waitForDownloadsIdle(): Promise<void> {
    return this.downloadManager.waitForIdle();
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

  getLatestOrderBookSummary(instrumentId: string): OrderBookSummaryRecord | null {
    return (
      this.latestOrderBookByInstrument.get(instrumentId) ??
      this.hotStore.readLatestOrderBookSummary(instrumentId)
    );
  }

  getRecentLiquidations(instrumentId: string, limit = 100): readonly LiquidationRecord[] {
    if (limit <= 0) {
      return [];
    }
    const cached = this.recentLiquidationsByInstrument.get(instrumentId);
    if (cached && cached.length > 0) {
      return cached.slice(-limit);
    }
    return this.hotStore.readRecentLiquidations(instrumentId, limit);
  }

  getMicrostructureCoverage(instrumentId: string): MicrostructureCoverageNotice {
    const instrument = this.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }
    const cold = this.manifestStore.getMicrostructureCoverageSummary(instrumentId);
    const hot = this.hotStore.getMicrostructureTsBounds(instrumentId);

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

    const earliestLiquidationTs = minDefined(cold.earliestLiquidationTs, hot.earliestLiquidationTs);
    const latestLiquidationTs = maxDefined(cold.latestLiquidationTs, hot.latestLiquidationTs);
    const earliestOrderBookTs = minDefined(cold.earliestOrderBookTs, hot.earliestOrderBookTs);
    const latestOrderBookTs = maxDefined(cold.latestOrderBookTs, hot.latestOrderBookTs);

    const isOkx = instrument.venue === OKX_VENUE;
    const liquidationNote = isOkx
      ? "OKX WS liquidation-orders + recent REST backfill; archived from local collection start."
      : "Binance WS forceOrder (exchange-throttled 1 msg/sec/symbol, no official historical backfill); archived from local collection start.";
    const orderBookNote = isOkx
      ? "OKX L2 books depth summary; 1s live stream, persisted at 1m UTC buckets from local collection start."
      : "Binance L2 depth summary; 1s live stream, persisted at 1m UTC buckets from local collection start.";

    return MicrostructureCoverageNoticeSchema.parse({
      instrumentId: instrument.instrumentId,
      venue: instrument.venue,
      ...(earliestLiquidationTs !== undefined ? { earliestLiquidationTs } : {}),
      ...(latestLiquidationTs !== undefined ? { latestLiquidationTs } : {}),
      ...(earliestOrderBookTs !== undefined ? { earliestOrderBookTs } : {}),
      ...(latestOrderBookTs !== undefined ? { latestOrderBookTs } : {}),
      liquidationNote,
      orderBookNote,
    });
  }

  listVenues(): readonly VenueDescriptor[] {
    return DEFAULT_VENUES;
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
    const defaultFallback = venue === OKX_VENUE ? OKX_EXCHANGE_MARKETS : BINANCE_EXCHANGE_MARKETS;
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
    for (const local of this.instruments.list({ venue })) {
      merged.set(local.instrumentId, local);
    }

    const search = options.search?.trim().toLowerCase();
    let list = Array.from(merged.values());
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
    this.assertOpen();
    return this.instruments.add(instrument);
  }

  private getOrCreateChannel(key: string): ChannelState {
    let channel = this.channels.get(key);
    if (!channel) {
      channel = {
        subscribers: new Set(),
        closeListeners: new Set(),
        abortController: new AbortController(),
        pumpStarted: false,
      };
      this.channels.set(key, channel);
    }
    return channel;
  }

  private broadcastTick(tick: MarketTickEvent): void {
    const key = `${tick.instrumentId}:${tick.timeframe}`;
    const channel = this.channels.get(key);
    if (!channel) {
      return;
    }
    for (const listener of channel.subscribers) {
      listener(tick);
    }
  }

  async ingestTick(tick: MarketTickEvent): Promise<void> {
    this.assertOpen();
    const parsedBar = BarRecordSchema.parse(tick.bar);
    const normalizedTick: MarketTickEvent = {
      instrumentId: tick.instrumentId,
      timeframe: tick.timeframe,
      tsEvent: tick.tsEvent,
      tsAvailable: tick.tsAvailable,
      bar: parsedBar,
      isBarClosed: tick.isBarClosed,
    };

    if (normalizedTick.isBarClosed && parsedBar.isClosed) {
      await this.ingestBar(parsedBar);
    }
    this.broadcastTick(normalizedTick);
  }

  async ingestBar(bar: BarRecord): Promise<void> {
    this.assertOpen();
    const parsed = BarRecordSchema.parse(bar);
    if (!this.instruments.get(parsed.instrumentId)) {
      throw new Error(`Unknown instrumentId: ${parsed.instrumentId}`);
    }
    if (!parsed.isClosed) {
      throw new Error(
        "Unclosed intra-bar updates must remain in memory; only closed bars may be persisted",
      );
    }
    this.hotStore.appendBar(parsed);
    await this.maybeAutoFlush();
  }

  async ingestDerivative(
    record: DerivativeRecord,
    options: { readonly throttleStream?: boolean } = {},
  ): Promise<void> {
    this.assertOpen();
    const parsed = DerivativeRecordSchema.parse(record);
    if (!this.instruments.get(parsed.instrumentId)) {
      throw new Error(`Unknown instrumentId: ${parsed.instrumentId}`);
    }

    this.recordLatestDerivative(parsed);
    for (const listener of this.derivativeListeners) {
      listener(parsed);
    }

    if (options.throttleStream === true) {
      const isHighFreqStreamKind =
        parsed.kind === "mark_price" ||
        parsed.kind === "index_price" ||
        parsed.kind === "premium_index" ||
        parsed.kind === "funding_rate";
      if (isHighFreqStreamKind) {
        const key = `${parsed.instrumentId}|${parsed.kind}`;
        const bucket = Math.floor(parsed.tsEvent / 60_000);
        const prev = this.throttledDerivativeBuckets.get(key);
        if (prev && bucket <= prev.bucket) {
          const isSettlementChange =
            parsed.kind === "funding_rate" &&
            (parsed.value !== prev.value || parsed.nextFundingTs !== prev.nextFundingTs);
          if (!isSettlementChange) {
            return;
          }
        }
        this.throttledDerivativeBuckets.set(key, {
          bucket,
          value: parsed.value,
          ...(parsed.nextFundingTs !== undefined ? { nextFundingTs: parsed.nextFundingTs } : {}),
        });
      }
    }

    this.hotStore.appendDerivative(parsed);
    await this.maybeAutoFlush();
  }

  private recordRecentLiquidation(record: LiquidationRecord): void {
    const keyFor = (r: LiquidationRecord) =>
      r.eventId ?? `${r.instrumentId}|${r.tsEvent}|${r.side}|${r.price}|${r.qty}`;
    const list = this.recentLiquidationsByInstrument.get(record.instrumentId) ?? [];
    const targetKey = keyFor(record);
    const existingIdx = list.findIndex((item) => keyFor(item) === targetKey);
    if (existingIdx >= 0) {
      const prev = list[existingIdx]!;
      if (
        record.tsAvailable > prev.tsAvailable ||
        (record.tsAvailable === prev.tsAvailable &&
          (record.revision ?? 1) >= (prev.revision ?? 1))
      ) {
        list[existingIdx] = record;
      }
    } else {
      list.push(record);
    }
    list.sort((a, b) => a.tsEvent - b.tsEvent || a.tsAvailable - b.tsAvailable);
    if (list.length > 500) {
      list.splice(0, list.length - 500);
    }
    this.recentLiquidationsByInstrument.set(record.instrumentId, list);
  }

  async ingestLiquidation(record: LiquidationRecord): Promise<void> {
    this.assertOpen();
    const parsed = LiquidationRecordSchema.parse(record);
    if (!this.instruments.get(parsed.instrumentId)) {
      throw new Error(`Unknown instrumentId: ${parsed.instrumentId}`);
    }
    this.recordRecentLiquidation(parsed);
    for (const listener of this.liquidationListeners) {
      listener(parsed);
    }
    this.hotStore.appendLiquidation(parsed);
    await this.maybeAutoFlush();
  }

  async ingestOrderBookSummary(
    record: OrderBookSummaryRecord,
    options: { readonly throttleStream?: boolean } = {},
  ): Promise<void> {
    this.assertOpen();
    const parsed = OrderBookSummaryRecordSchema.parse(record);
    if (!this.instruments.get(parsed.instrumentId)) {
      throw new Error(`Unknown instrumentId: ${parsed.instrumentId}`);
    }
    const prevLatest = this.latestOrderBookByInstrument.get(parsed.instrumentId);
    if (
      !prevLatest ||
      parsed.tsEvent > prevLatest.tsEvent ||
      (parsed.tsEvent === prevLatest.tsEvent && parsed.tsAvailable >= prevLatest.tsAvailable)
    ) {
      this.latestOrderBookByInstrument.set(parsed.instrumentId, parsed);
    }
    for (const listener of this.orderBookListeners) {
      listener(parsed);
    }

    if (options.throttleStream === true) {
      const bucket = Math.floor(parsed.tsEvent / 60_000);
      const prevBucket = this.throttledOrderBookBuckets.get(parsed.instrumentId);
      if (prevBucket !== undefined && bucket <= prevBucket) {
        return;
      }
      this.throttledOrderBookBuckets.set(parsed.instrumentId, bucket);
    }

    this.hotStore.appendOrderBookSummary(parsed);
    await this.maybeAutoFlush();
  }

  async backfill(options: BackfillOptions): Promise<BackfillResult> {
    this.assertOpen();
    const instrument = this.instruments.get(options.instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${options.instrumentId}`);
    }
    const bars = await this.feed.fetchHistoricalBars(instrument, options.timeframe, options);
    for (const bar of bars) {
      if (bar.isClosed) {
        this.hotStore.appendBar(bar);
      }
    }

    let derivativesIngested = 0;
    if (options.includeDerivatives && instrument.contractType !== "spot") {
      const kinds = options.derivativeKinds ?? DERIVATIVE_KINDS;
      const derivs = await this.feed.fetchHistoricalDerivatives(instrument, kinds, options);
      for (const deriv of derivs) {
        this.recordLatestDerivative(deriv);
        this.hotStore.appendDerivative(deriv);
      }
      derivativesIngested = derivs.length;
    }

    await this.maybeAutoFlush();
    return {
      barsIngested: bars.length,
      derivativesIngested,
    };
  }

  private getMaxPersistedBarTs(instrumentId: string, timeframe: Timeframe): number | null {
    const hotMax = this.hotStore.getMaxBarTsEvent(instrumentId, timeframe);
    const coldMax = this.manifestStore.getMaxBarTsEvent(instrumentId, timeframe);
    if (hotMax === null) return coldMax;
    if (coldMax === null) return hotMax;
    return Math.max(hotMax, coldMax);
  }

  async ensureRecentHistory(
    instrumentId: string,
    timeframe: Timeframe,
    limitBars = 200,
  ): Promise<void> {
    this.assertOpen();
    const instrument = this.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }
    const nowTs = this.now();
    const tfMs = timeframeToMs(timeframe);
    const maxTs = this.getMaxPersistedBarTs(instrumentId, timeframe);
    const includeDerivatives = instrument.contractType === "perpetual";

    if (maxTs === null) {
      await this.backfill({
        instrumentId,
        timeframe,
        untilTs: nowTs,
        limit: limitBars,
        includeDerivatives,
      });
      return;
    }

    if (nowTs - maxTs >= tfMs * 2) {
      const gapStart = maxTs + tfMs;
      const maxWindowStart = nowTs - this.maxGapBars * tfMs;
      const clampedStart = Math.max(gapStart, maxWindowStart);
      await this.backfill({
        instrumentId,
        timeframe,
        sinceTs: clampedStart,
        untilTs: nowTs,
        limit: this.maxGapBars,
        includeDerivatives,
      });
    }
  }

  async *subscribeDerivatives(
    instrumentId: string,
    kinds: readonly DerivativeKind[] = DERIVATIVE_KINDS,
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord> {
    this.assertOpen();
    const instrument = this.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }
    if (!this.feed.streamDerivatives) {
      return;
    }

    const streamKey = `deriv:${instrumentId}`;
    let reconnectAttempt = 0;

    while (!this.closed && !signal?.aborted) {
      this.updateFeedStatus(streamKey, {
        instrumentId,
        kind: "derivatives",
        mode: this.feedMode,
        reconnectAttempt,
        gapCount: 0,
      });

      try {
        for await (const record of this.feed.streamDerivatives(instrument, kinds, signal)) {
          if (this.closed || signal?.aborted) {
            return;
          }
          reconnectAttempt = 0;
          await this.ingestDerivative(record, { throttleStream: true });
          this.updateFeedStatus(streamKey, {
            instrumentId,
            kind: "derivatives",
            mode: this.feedMode,
            lastEventTs: record.tsEvent,
            lastAvailableTs: record.tsAvailable,
            reconnectAttempt: 0,
            gapCount: 0,
          });
          yield record;
        }
        // Clean completion (e.g., FixtureMarketFeed.complete() or test stream end)
        if (this.feed instanceof FixtureMarketFeed || signal?.aborted || this.closed) {
          return;
        }
        return;
      } catch (error) {
        if (this.closed || signal?.aborted) {
          return;
        }
        reconnectAttempt += 1;
        const message = error instanceof Error ? error.message : String(error);
        this.updateFeedStatus(streamKey, {
          instrumentId,
          kind: "derivatives",
          mode: "RECONNECTING",
          reconnectAttempt,
          gapCount: 0,
          message,
        });
        const backoff = Math.min(
          this.maxBackoffMs,
          this.initialBackoffMs * (1 << Math.min(reconnectAttempt - 1, 6)),
        );
        await sleepWithAbort(backoff, signal);
      }
    }
  }

  private async *runSupervisedStream<T extends { readonly tsEvent: number; readonly tsAvailable: number }>(
    streamKey: string,
    instrument: Instrument,
    kind: FeedStreamStatus["kind"],
    openStream: (sig?: AbortSignal) => AsyncIterable<T>,
    onRecord: (record: T) => Promise<void>,
    signal?: AbortSignal,
  ): AsyncIterable<T> {
    let reconnectAttempt = 0;

    while (!this.closed && !signal?.aborted) {
      this.updateFeedStatus(streamKey, {
        instrumentId: instrument.instrumentId,
        kind,
        mode: this.feedMode,
        reconnectAttempt,
        gapCount: 0,
      });

      try {
        for await (const record of openStream(signal)) {
          if (this.closed || signal?.aborted) {
            return;
          }
          reconnectAttempt = 0;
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
        return;
      } catch (error) {
        if (this.closed || signal?.aborted) {
          return;
        }
        reconnectAttempt += 1;
        const message = error instanceof Error ? error.message : String(error);
        this.updateFeedStatus(streamKey, {
          instrumentId: instrument.instrumentId,
          kind,
          mode: "RECONNECTING",
          reconnectAttempt,
          gapCount: 0,
          message,
        });
        const backoff = Math.min(
          this.maxBackoffMs,
          this.initialBackoffMs * (1 << Math.min(reconnectAttempt - 1, 6)),
        );
        await sleepWithAbort(backoff, signal);
      }
    }
  }

  async *subscribeLiquidations(
    instrumentId: string,
    signal?: AbortSignal,
  ): AsyncIterable<LiquidationRecord> {
    this.assertOpen();
    const instrument = this.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }
    const streamFn = this.feed.streamLiquidations;
    if (!streamFn) {
      return;
    }
    yield* this.runSupervisedStream(
      `liq:${instrumentId}`,
      instrument,
      "liquidations",
      (sig) => streamFn.call(this.feed, instrument, sig),
      (record) => this.ingestLiquidation(record),
      signal,
    );
  }

  async *subscribeOrderBookSummaries(
    instrumentId: string,
    signal?: AbortSignal,
  ): AsyncIterable<OrderBookSummaryRecord> {
    this.assertOpen();
    const instrument = this.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }
    const streamFn = this.feed.streamOrderBookSummaries;
    if (!streamFn) {
      return;
    }
    yield* this.runSupervisedStream(
      `ob:${instrumentId}`,
      instrument,
      "orderbook_summary",
      (sig) => streamFn.call(this.feed, instrument, sig),
      (record) => this.ingestOrderBookSummary(record, { throttleStream: true }),
      signal,
    );
  }

  subscribeRealtime(instrumentId: string, timeframe: Timeframe): AsyncIterable<MarketTickEvent> {
    this.assertOpen();
    const instrument = this.instruments.get(instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${instrumentId}`);
    }

    const key = `${instrumentId}:${timeframe}`;
    const self = this;

    return {
      async *[Symbol.asyncIterator](): AsyncIterator<MarketTickEvent> {
        const channel = self.getOrCreateChannel(key);
        const queue: MarketTickEvent[] = [];
        let notify: (() => void) | null = null;
        let streamDone = false;

        const listener = (tick: MarketTickEvent) => {
          queue.push(tick);
          notify?.();
          notify = null;
        };
        const onClose = () => {
          streamDone = true;
          notify?.();
          notify = null;
        };

        channel.subscribers.add(listener);
        channel.closeListeners.add(onClose);

        if (!channel.pumpStarted) {
          channel.pumpStarted = true;
          void (async () => {
            const tfMs = timeframeToMs(timeframe);
            let lastClosedTsEvent = self.getMaxPersistedBarTs(instrumentId, timeframe) ?? -1;
            let reconnectAttempt = 0;
            let gapCount = 0;
            const pendingGapWindows: Array<{ sinceTs: number; untilTs: number }> = [];

            const flushPendingGaps = async (): Promise<void> => {
              while (pendingGapWindows.length > 0 && !channel.abortController.signal.aborted && !self.closed) {
                const win = pendingGapWindows[0]!;
                self.updateFeedStatus(key, {
                  instrumentId,
                  timeframe,
                  kind: "bars",
                  mode: "BACKFILLING",
                  lastEventTs: lastClosedTsEvent >= 0 ? lastClosedTsEvent : undefined,
                  reconnectAttempt,
                  gapCount,
                  message: `Backfilling gap [${win.sinceTs}..${win.untilTs}]`,
                });
                try {
                  await self.backfill({
                    instrumentId,
                    timeframe,
                    sinceTs: win.sinceTs,
                    untilTs: win.untilTs,
                    limit: self.maxGapBars,
                    includeDerivatives: instrument.contractType === "perpetual",
                  });
                  pendingGapWindows.shift();
                } catch {
                  break; // Keep in pendingGapWindows for retry on next bar/reconnect
                }
              }
            };

            try {
              while (!channel.abortController.signal.aborted && !self.closed) {
                const mode: FeedConnectionMode =
                  reconnectAttempt > 0 ? "RECONNECTING" : self.feedMode;
                self.updateFeedStatus(key, {
                  instrumentId,
                  timeframe,
                  kind: "bars",
                  mode,
                  lastEventTs: lastClosedTsEvent >= 0 ? lastClosedTsEvent : undefined,
                  reconnectAttempt,
                  gapCount,
                });

                try {
                  for await (const tick of self.feed.streamBars(
                    instrument,
                    timeframe,
                    channel.abortController.signal,
                  )) {
                    if (channel.abortController.signal.aborted || self.closed) {
                      break;
                    }
                    reconnectAttempt = 0;

                    if (tick.isBarClosed && tick.bar.isClosed) {
                      if (
                        lastClosedTsEvent >= 0 &&
                        tick.tsEvent > lastClosedTsEvent + tfMs
                      ) {
                        const rawStart = lastClosedTsEvent + tfMs;
                        const maxWindowStart = tick.tsEvent - self.maxGapBars * tfMs;
                        const clampedStart = Math.max(rawStart, maxWindowStart);
                        if (clampedStart > rawStart) {
                          gapCount += 1;
                        }
                        pendingGapWindows.push({
                          sinceTs: clampedStart,
                          untilTs: tick.tsEvent - tfMs,
                        });
                        await flushPendingGaps();
                      } else if (pendingGapWindows.length > 0) {
                        await flushPendingGaps();
                      }

                      await self.ingestBar(tick.bar);
                      if (tick.tsEvent > lastClosedTsEvent) {
                        lastClosedTsEvent = tick.tsEvent;
                      }
                    }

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
                    self.broadcastTick(tick);
                  }

                  // Clean completion
                  break;
                } catch (error) {
                  if (channel.abortController.signal.aborted || self.closed) {
                    break;
                  }
                  reconnectAttempt += 1;
                  const message = error instanceof Error ? error.message : String(error);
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
                  await sleepWithAbort(backoff, channel.abortController.signal);
                }
              }
            } finally {
              streamDone = true;
              for (const wake of channel.closeListeners) {
                wake();
              }
            }
          })();
        }

        try {
          while (!self.closed) {
            while (queue.length > 0) {
              const next = queue.shift();
              if (next) {
                yield next;
              }
            }
            if (streamDone || channel.abortController.signal.aborted) {
              return;
            }
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
          }
        } finally {
          channel.subscribers.delete(listener);
          channel.closeListeners.delete(onClose);
          if (channel.subscribers.size === 0) {
            channel.abortController.abort();
            self.channels.delete(key);
          }
        }
      },
    };
  }

  private async maybeAutoFlush(): Promise<void> {
    if (this.flushThreshold <= 0) {
      return;
    }
    if (this.hotStore.getStats().totalHotCount >= this.flushThreshold) {
      await this.flushColdStore();
    }
  }

  flushColdStore(): Promise<FlushResult> {
    this.assertOpen();
    const run = this.flushQueue.then(() => this.performFlush());
    this.flushQueue = run.catch(() => ({
      flushedBars: 0,
      flushedDerivatives: 0,
      flushedLiquidations: 0,
      flushedOrderBookSummaries: 0,
      partitions: [],
    }));
    return run;
  }

  private async performFlush(): Promise<FlushResult> {
    const hotBars = this.hotStore.readAllBarsForFlush();
    const hotDerivs = this.hotStore.readAllDerivativesForFlush();
    const hotLiqs = this.hotStore.readAllLiquidationsForFlush();
    const hotObs = this.hotStore.readAllOrderBookSummariesForFlush();

    if (
      hotBars.length === 0 &&
      hotDerivs.length === 0 &&
      hotLiqs.length === 0 &&
      hotObs.length === 0
    ) {
      return {
        flushedBars: 0,
        flushedDerivatives: 0,
        flushedLiquidations: 0,
        flushedOrderBookSummaries: 0,
        partitions: [],
      };
    }

    const createdTs = this.now();
    const createdPartitions: ColdPartitionEntry[] = [];
    const flushedBarRowIds: number[] = [];
    const flushedDerivRowIds: number[] = [];
    const flushedLiqRowIds: number[] = [];
    const flushedObRowIds: number[] = [];

    interface FlushBucket<TRow, TSubKey> {
      readonly instrumentId: string;
      readonly subKey: TSubKey;
      readonly monthKey: string;
      readonly rows: TRow[];
    }

    const barBuckets = new Map<string, FlushBucket<HotBarRow, Timeframe>>();
    for (const row of hotBars) {
      const monthKey = utcMonthKey(row.bar.tsEvent);
      const groupKey = `${row.bar.instrumentId}|${row.bar.timeframe}|${monthKey}`;
      let bucket = barBuckets.get(groupKey);
      if (!bucket) {
        bucket = {
          instrumentId: row.bar.instrumentId,
          subKey: row.bar.timeframe,
          monthKey,
          rows: [],
        };
        barBuckets.set(groupKey, bucket);
      }
      bucket.rows.push(row);
    }

    for (const bucket of barBuckets.values()) {
      const instrument = this.instruments.get(bucket.instrumentId);
      if (!instrument) {
        throw new Error(`Missing instrument in catalog during flush: ${bucket.instrumentId}`);
      }
      const partition = await this.coldStore.exportBarsPartition(
        instrument,
        bucket.subKey,
        bucket.monthKey,
        bucket.rows,
        createdTs,
      );
      createdPartitions.push(partition);
      for (const r of bucket.rows) {
        flushedBarRowIds.push(r.rowId);
      }
    }

    const derivBuckets = new Map<string, FlushBucket<HotDerivativeRow, DerivativeKind>>();
    for (const row of hotDerivs) {
      const monthKey = utcMonthKey(row.record.tsEvent);
      const groupKey = `${row.record.instrumentId}|${row.record.kind}|${monthKey}`;
      let bucket = derivBuckets.get(groupKey);
      if (!bucket) {
        bucket = {
          instrumentId: row.record.instrumentId,
          subKey: row.record.kind,
          monthKey,
          rows: [],
        };
        derivBuckets.set(groupKey, bucket);
      }
      bucket.rows.push(row);
    }

    for (const bucket of derivBuckets.values()) {
      const instrument = this.instruments.get(bucket.instrumentId);
      if (!instrument) {
        throw new Error(`Missing instrument in catalog during flush: ${bucket.instrumentId}`);
      }
      const partition = await this.coldStore.exportDerivativesPartition(
        instrument,
        bucket.subKey,
        bucket.monthKey,
        bucket.rows,
        createdTs,
      );
      createdPartitions.push(partition);
      for (const r of bucket.rows) {
        flushedDerivRowIds.push(r.rowId);
      }
    }

    const liqBuckets = new Map<string, FlushBucket<HotLiquidationRow, "raw">>();
    for (const row of hotLiqs) {
      const monthKey = utcMonthKey(row.record.tsEvent);
      const groupKey = `${row.record.instrumentId}|${monthKey}`;
      let bucket = liqBuckets.get(groupKey);
      if (!bucket) {
        bucket = {
          instrumentId: row.record.instrumentId,
          subKey: "raw",
          monthKey,
          rows: [],
        };
        liqBuckets.set(groupKey, bucket);
      }
      bucket.rows.push(row);
    }

    for (const bucket of liqBuckets.values()) {
      const instrument = this.instruments.get(bucket.instrumentId);
      if (!instrument) {
        throw new Error(`Missing instrument in catalog during flush: ${bucket.instrumentId}`);
      }
      const partition = await this.coldStore.exportLiquidationsPartition(
        instrument,
        bucket.monthKey,
        bucket.rows,
        createdTs,
      );
      createdPartitions.push(partition);
      for (const r of bucket.rows) {
        flushedLiqRowIds.push(r.rowId);
      }
    }

    const obBuckets = new Map<string, FlushBucket<HotOrderBookSummaryRow, "1m">>();
    for (const row of hotObs) {
      const monthKey = utcMonthKey(row.record.tsEvent);
      const groupKey = `${row.record.instrumentId}|${monthKey}`;
      let bucket = obBuckets.get(groupKey);
      if (!bucket) {
        bucket = {
          instrumentId: row.record.instrumentId,
          subKey: "1m",
          monthKey,
          rows: [],
        };
        obBuckets.set(groupKey, bucket);
      }
      bucket.rows.push(row);
    }

    for (const bucket of obBuckets.values()) {
      const instrument = this.instruments.get(bucket.instrumentId);
      if (!instrument) {
        throw new Error(`Missing instrument in catalog during flush: ${bucket.instrumentId}`);
      }
      const partition = await this.coldStore.exportOrderBookSummariesPartition(
        instrument,
        bucket.monthKey,
        bucket.rows,
        createdTs,
      );
      createdPartitions.push(partition);
      for (const r of bucket.rows) {
        flushedObRowIds.push(r.rowId);
      }
    }

    this.hotStore.commitFlushWithManifest(
      this.manifestStore.dbPath,
      createdPartitions,
      flushedBarRowIds,
      flushedDerivRowIds,
      flushedLiqRowIds,
      flushedObRowIds,
    );

    return {
      flushedBars: flushedBarRowIds.length,
      flushedDerivatives: flushedDerivRowIds.length,
      flushedLiquidations: flushedLiqRowIds.length,
      flushedOrderBookSummaries: flushedObRowIds.length,
      partitions: createdPartitions,
    };
  }

  private async readPitView(
    parsed: PitQueryOptions,
    instrument: Instrument,
  ): Promise<PointInTimeView> {
    const wantLiq = parsed.includeLiquidations ?? parsed.includeDerivatives;
    const wantOb = parsed.includeOrderBookSummaries ?? parsed.includeDerivatives;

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
    const liqPartitions = wantLiq
      ? this.manifestStore.listActivePartitions({
          dataKind: "liquidations",
          instrumentId: parsed.instrumentId,
          maxMinTsAvailable: parsed.cutoffTs,
        })
      : [];
    const obPartitions = wantOb
      ? this.manifestStore.listActivePartitions({
          dataKind: "orderbook_summary",
          instrumentId: parsed.instrumentId,
          maxMinTsAvailable: parsed.cutoffTs,
        })
      : [];

    const hotBars = this.hotStore.readBarsForQuery(
      parsed.instrumentId,
      parsed.timeframe,
      parsed.cutoffTs,
    );
    const hotDerivs = parsed.includeDerivatives
      ? this.hotStore.readDerivativesForQuery(parsed.instrumentId, parsed.cutoffTs)
      : [];
    const hotLiqs = wantLiq
      ? this.hotStore.readLiquidationsForQuery(parsed.instrumentId, parsed.cutoffTs)
      : [];
    const hotObs = wantOb
      ? this.hotStore.readOrderBookSummariesForQuery(parsed.instrumentId, parsed.cutoffTs)
      : [];

    return this.coldStore.queryPit(
      parsed,
      instrument,
      barPartitions,
      derivPartitions,
      hotBars,
      hotDerivs,
      liqPartitions,
      obPartitions,
      hotLiqs,
      hotObs,
    );
  }

  async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
    this.assertOpen();
    const parsed = PitQueryOptionsSchema.parse(options);
    const instrument = this.instruments.get(parsed.instrumentId);
    if (!instrument) {
      throw new Error(`Unknown instrumentId: ${parsed.instrumentId}`);
    }

    const view = await this.readPitView(parsed, instrument);
    if (this.autoBackfillOnEmpty) {
      const tfMs = timeframeToMs(parsed.timeframe);
      const maxPersisted = this.getMaxPersistedBarTs(parsed.instrumentId, parsed.timeframe);
      const isLiveQuery = Math.abs(this.now() - parsed.cutoffTs) <= tfMs * 4;
      const needsEmptyFill = view.bars.length === 0;
      const needsForwardCatchup =
        isLiveQuery && maxPersisted !== null && parsed.cutoffTs - maxPersisted >= tfMs * 2;

      if (needsEmptyFill || needsForwardCatchup) {
        const key = `${parsed.instrumentId}|${parsed.timeframe}|${needsForwardCatchup ? maxPersisted : "empty"}`;
        if (!this.autoBackfilledKeys.has(key)) {
          let inflight = this.autoBackfillInFlight.get(key);
          if (!inflight) {
            inflight = (async () => {
              this.autoBackfilledKeys.add(key);
              try {
                await this.backfill({
                  instrumentId: parsed.instrumentId,
                  timeframe: parsed.timeframe,
                  ...(needsForwardCatchup && maxPersisted !== null
                    ? { sinceTs: maxPersisted + tfMs }
                    : {}),
                  untilTs: parsed.cutoffTs,
                  limit: parsed.limitBars ?? 200,
                  includeDerivatives:
                    parsed.includeDerivatives && instrument.contractType === "perpetual",
                });
              } catch {
                // Keep graceful PIT view if offline/unreachable
              } finally {
                this.autoBackfillInFlight.delete(key);
              }
            })();
            this.autoBackfillInFlight.set(key, inflight);
          }
          await inflight;
          return this.readPitView(parsed, instrument);
        }
      }
    }

    return view;
  }

  async freezeEvidenceSnapshot(
    options: PitQueryOptions,
    reason: SnapshotReason,
  ): Promise<EvidenceSnapshot> {
    this.assertOpen();
    const parsedReason = SnapshotReasonSchema.parse(reason);
    const view = await this.queryPit(options);
    return this.snapshotStore.freeze(view, parsedReason, this.now());
  }

  async getEvidenceSnapshot(snapshotId: string): Promise<EvidenceSnapshot | null> {
    this.assertOpen();
    return this.snapshotStore.getVerified(snapshotId);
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
    for (const channel of this.channels.values()) {
      channel.abortController.abort();
      for (const wake of channel.closeListeners) {
        wake();
      }
    }
    this.channels.clear();
    await this.downloadManager.close();
    await this.flushQueue.catch(() => {});
    await this.feed.close?.();
    this.snapshotStore.close();
    this.manifestStore.close();
    this.hotStore.close();
    this.coldStore.close();
  }
}

export function createDataFoundation(options: TalariaDataFoundationOptions): TalariaDataFoundation {
  return new TalariaDataFoundation(options);
}
