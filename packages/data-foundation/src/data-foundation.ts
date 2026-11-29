import { mkdirSync } from "node:fs";
import {
  BarRecordSchema,
  DERIVATIVE_KINDS,
  DerivativeRecordSchema,
  PitQueryOptionsSchema,
  SnapshotReasonSchema,
  type BarRecord,
  type ContractType,
  type DataFoundation,
  type DerivativeKind,
  type DerivativeRecord,
  type EvidenceSnapshot,
  type Instrument,
  type MarketTickEvent,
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
  type InstrumentInput,
} from "./catalog.js";
import { ColdStore } from "./cold-store.js";
import { utcMonthKey } from "./decimal-normalize.js";
import { DuckDbSession } from "./duckdb-session.js";
import { HotStore, type HotBarRow, type HotDerivativeRow, type HotStoreStats } from "./hot-store.js";
import { ManifestStore, type ColdPartitionEntry } from "./manifest-store.js";
import { CcxtBinanceUsdmFeed, type HistoricalQueryOptions, type MarketFeed } from "./market-feed.js";
import { SnapshotStore } from "./snapshot-store.js";

export interface TalariaDataFoundationOptions {
  readonly dataDir: string;
  readonly feed?: MarketFeed;
  readonly flushThreshold?: number;
  readonly autoBackfillOnEmpty?: boolean;
  readonly now?: () => number;
  readonly initialInstruments?: readonly InstrumentInput[];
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

interface ChannelState {
  readonly subscribers: Set<(tick: MarketTickEvent) => void>;
  readonly closeListeners: Set<() => void>;
  readonly abortController: AbortController;
  pumpStarted: boolean;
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
  private readonly now: () => number;
  private readonly hotStore: HotStore;
  private readonly manifestStore: ManifestStore;
  private readonly duckSession: DuckDbSession;
  private readonly coldStore: ColdStore;
  private readonly snapshotStore: SnapshotStore;
  private readonly channels = new Map<string, ChannelState>();
  private readonly autoBackfilledKeys = new Set<string>();
  private readonly autoBackfillInFlight = new Map<string, Promise<void>>();
  private readonly discoveredByVenue = new Map<string, readonly Instrument[]>();
  private flushQueue: Promise<FlushResult> = Promise.resolve({
    flushedBars: 0,
    flushedDerivatives: 0,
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
    this.feed = options.feed ?? new CcxtBinanceUsdmFeed();
    this.flushThreshold = options.flushThreshold ?? DEFAULT_FLUSH_THRESHOLD;
    this.autoBackfillOnEmpty = options.autoBackfillOnEmpty ?? false;
    this.now = options.now ?? (() => Date.now());
    this.hotStore = new HotStore(this.dataDir);
    this.manifestStore = new ManifestStore(this.dataDir);
    this.duckSession = new DuckDbSession();
    this.coldStore = new ColdStore(this.dataDir, this.duckSession);
    this.snapshotStore = new SnapshotStore(this.dataDir, this.duckSession);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("TalariaDataFoundation is closed");
    }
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
    if (!discovered || options.refreshFromExchange) {
      if ((this.autoBackfillOnEmpty || options.refreshFromExchange) && this.feed.discoverInstruments) {
        try {
          const live = await this.feed.discoverInstruments(venue);
          discovered = live.length > 0 ? live : BINANCE_EXCHANGE_MARKETS;
        } catch {
          discovered = BINANCE_EXCHANGE_MARKETS;
        }
      } else {
        discovered = BINANCE_EXCHANGE_MARKETS;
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

  async ingestDerivative(record: DerivativeRecord): Promise<void> {
    this.assertOpen();
    const parsed = DerivativeRecordSchema.parse(record);
    if (!this.instruments.get(parsed.instrumentId)) {
      throw new Error(`Unknown instrumentId: ${parsed.instrumentId}`);
    }
    this.hotStore.appendDerivative(parsed);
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
    if (options.includeDerivatives) {
      const kinds = options.derivativeKinds ?? DERIVATIVE_KINDS;
      const derivs = await this.feed.fetchHistoricalDerivatives(instrument, kinds, options);
      for (const deriv of derivs) {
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
    for await (const record of this.feed.streamDerivatives(instrument, kinds, signal)) {
      if (this.closed || signal?.aborted) {
        break;
      }
      await this.ingestDerivative(record);
      yield record;
    }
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
            try {
              for await (const tick of self.feed.streamBars(
                instrument,
                timeframe,
                channel.abortController.signal,
              )) {
                if (channel.abortController.signal.aborted || self.closed) {
                  break;
                }
                if (tick.isBarClosed && tick.bar.isClosed) {
                  await self.ingestBar(tick.bar);
                }
                self.broadcastTick(tick);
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
      partitions: [],
    }));
    return run;
  }

  private async performFlush(): Promise<FlushResult> {
    const hotBars = this.hotStore.readAllBarsForFlush();
    const hotDerivs = this.hotStore.readAllDerivativesForFlush();

    if (hotBars.length === 0 && hotDerivs.length === 0) {
      return { flushedBars: 0, flushedDerivatives: 0, partitions: [] };
    }

    const createdTs = this.now();
    const createdPartitions: ColdPartitionEntry[] = [];
    const flushedBarRowIds: number[] = [];
    const flushedDerivRowIds: number[] = [];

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

    this.hotStore.commitFlushWithManifest(
      this.manifestStore.dbPath,
      createdPartitions,
      flushedBarRowIds,
      flushedDerivRowIds,
    );

    return {
      flushedBars: flushedBarRowIds.length,
      flushedDerivatives: flushedDerivRowIds.length,
      partitions: createdPartitions,
    };
  }

  private async readPitView(
    parsed: PitQueryOptions,
    instrument: Instrument,
  ): Promise<PointInTimeView> {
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

    const hotBars = this.hotStore.readBarsForQuery(
      parsed.instrumentId,
      parsed.timeframe,
      parsed.cutoffTs,
    );
    const hotDerivs = parsed.includeDerivatives
      ? this.hotStore.readDerivativesForQuery(parsed.instrumentId, parsed.cutoffTs)
      : [];

    return this.coldStore.queryPit(
      parsed,
      instrument,
      barPartitions,
      derivPartitions,
      hotBars,
      hotDerivs,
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
    if (this.autoBackfillOnEmpty && view.bars.length === 0) {
      const key = `${parsed.instrumentId}|${parsed.timeframe}`;
      if (!this.autoBackfilledKeys.has(key)) {
        let inflight = this.autoBackfillInFlight.get(key);
        if (!inflight) {
          inflight = (async () => {
            this.autoBackfilledKeys.add(key);
            try {
              await this.backfill({
                instrumentId: parsed.instrumentId,
                timeframe: parsed.timeframe,
                untilTs: parsed.cutoffTs,
                limit: parsed.limitBars ?? 200,
              });
            } catch {
              // Keep graceful empty PIT view if offline/unreachable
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
