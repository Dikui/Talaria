import {
  addDec,
  assertDecimalStr,
  maxDec,
  minDec,
  type BarRecord,
  type DecimalStr,
  type MarketTickEvent,
  type Timeframe,
} from "@talaria/types";

export const CONSOLIDATABLE_TIMEFRAMES = [
  "3m",
  "5m",
  "15m",
  "30m",
  "1h",
  "2h",
  "4h",
] as const;

export type ConsolidatableTimeframe = (typeof CONSOLIDATABLE_TIMEFRAMES)[number];

const MINUTES_BY_TF: Readonly<Record<ConsolidatableTimeframe, number>> = {
  "3m": 3,
  "5m": 5,
  "15m": 15,
  "30m": 30,
  "1h": 60,
  "2h": 120,
  "4h": 240,
};

const ONE_MINUTE_MS = 60_000;
const MAX_PENDING_BUCKETS_PER_STREAM = 8;
const MAX_FINALIZED_BUCKETS_PER_STREAM = 32;
const ZERO_DEC = assertDecimalStr("0");

export function isConsolidatableTimeframe(tf: Timeframe): tf is ConsolidatableTimeframe {
  return tf in MINUTES_BY_TF;
}

interface PendingBucket {
  readonly bucketStart: number;
  readonly closedBarsByTs: Map<number, BarRecord>;
  openBar: BarRecord | null;
}

/**
 * Deterministic in-memory `1m -> 3m/5m/15m/30m/1h/2h/4h` bar consolidator (strict DecimalStr math).
 * Blocks higher-timeframe finalization whenever any constituent `1m` bar is missing;
 * finalizes immediately once backfilled `1m` bars fill the gap.
 */
export class BarConsolidator {
  private readonly targetsByInstrument = new Map<string, Set<ConsolidatableTimeframe>>();
  private readonly bucketsByStream = new Map<string, Map<number, PendingBucket>>();
  private readonly finalizedBucketsByStream = new Map<string, Set<number>>();
  private readonly finalizedWatermarkByStream = new Map<string, number>();
  private readonly minLiveBucketByStream = new Map<string, number>();

  setTargetTimeframes(instrumentId: string, timeframes: readonly Timeframe[]): void {
    const next = new Set<ConsolidatableTimeframe>();
    for (const tf of timeframes) {
      if (isConsolidatableTimeframe(tf)) {
        next.add(tf);
      }
    }
    if (next.size === 0) {
      this.clearInstrument(instrumentId);
      return;
    }
    const prev = this.targetsByInstrument.get(instrumentId);
    this.targetsByInstrument.set(instrumentId, next);
    if (prev) {
      for (const oldTf of prev) {
        if (!next.has(oldTf)) {
          const streamKey = `${instrumentId}:${oldTf}`;
          this.bucketsByStream.delete(streamKey);
          this.finalizedBucketsByStream.delete(streamKey);
          this.finalizedWatermarkByStream.delete(streamKey);
          this.minLiveBucketByStream.delete(streamKey);
        }
      }
    }
  }

  getTargetTimeframes(instrumentId: string): readonly ConsolidatableTimeframe[] {
    const set = this.targetsByInstrument.get(instrumentId);
    return set ? Array.from(set) : [];
  }

  getRegisteredInstruments(): readonly string[] {
    return Array.from(this.targetsByInstrument.keys()).sort();
  }

  clearInstrument(instrumentId: string): void {
    const prev = this.targetsByInstrument.get(instrumentId);
    if (prev) {
      for (const tf of prev) {
        const streamKey = `${instrumentId}:${tf}`;
        this.bucketsByStream.delete(streamKey);
        this.finalizedBucketsByStream.delete(streamKey);
        this.finalizedWatermarkByStream.delete(streamKey);
        this.minLiveBucketByStream.delete(streamKey);
      }
    }
    this.targetsByInstrument.delete(instrumentId);
  }

  clear(): void {
    this.targetsByInstrument.clear();
    this.bucketsByStream.clear();
    this.finalizedBucketsByStream.clear();
    this.finalizedWatermarkByStream.clear();
    this.minLiveBucketByStream.clear();
  }

  ingest1mTick(tick: MarketTickEvent): readonly MarketTickEvent[] {
    if (tick.timeframe !== "1m") {
      return [];
    }
    const targets = this.targetsByInstrument.get(tick.instrumentId);
    if (!targets || targets.size === 0) {
      return [];
    }
    const out: MarketTickEvent[] = [];
    for (const targetTf of targets) {
      const produced = this.applyBarToTarget(
        tick.instrumentId,
        targetTf,
        tick.bar,
        tick.isBarClosed,
        false,
      );
      if (produced) {
        out.push(produced);
      }
    }
    return out;
  }

  ingestBackfilled1mBars(bars: readonly BarRecord[]): readonly MarketTickEvent[] {
    const closed1m = bars
      .filter((bar) => bar.timeframe === "1m" && bar.isClosed)
      .sort((a, b) => a.instrumentId.localeCompare(b.instrumentId) || a.tsEvent - b.tsEvent);
    const out: MarketTickEvent[] = [];
    for (const bar of closed1m) {
      const targets = this.targetsByInstrument.get(bar.instrumentId);
      if (!targets || targets.size === 0) continue;
      for (const targetTf of targets) {
        const produced = this.applyBarToTarget(
          bar.instrumentId,
          targetTf,
          bar,
          true,
          true,
        );
        if (produced) {
          out.push(produced);
        }
      }
    }
    return out;
  }

  private applyBarToTarget(
    instrumentId: string,
    targetTf: ConsolidatableTimeframe,
    bar: BarRecord,
    isClosed: boolean,
    backfillOnly: boolean,
  ): MarketTickEvent | null {
    const expectedCount = MINUTES_BY_TF[targetTf];
    const tfMs = expectedCount * ONE_MINUTE_MS;
    const bucketStart = Math.floor(bar.tsEvent / tfMs) * tfMs;
    const streamKey = `${instrumentId}:${targetTf}`;

    const watermark = this.finalizedWatermarkByStream.get(streamKey);
    if (watermark !== undefined && bucketStart <= watermark) {
      return null;
    }
    const finalizedSet = this.finalizedBucketsByStream.get(streamKey);
    if (finalizedSet?.has(bucketStart)) {
      return null;
    }

    const minLiveBucket = this.minLiveBucketByStream.get(streamKey);
    if (backfillOnly) {
      if (minLiveBucket === undefined) {
        // Stage at most one incomplete pre-live bucket so first-bucket gap_heal (e.g. min 0
        // arriving before live min 1) works, while never finalizing pre-live historical bars.
        let buckets = this.bucketsByStream.get(streamKey);
        if (!buckets) {
          buckets = new Map<number, PendingBucket>();
          this.bucketsByStream.set(streamKey, buckets);
        }
        let bucket = buckets.get(bucketStart);
        if (!bucket) {
          bucket = {
            bucketStart,
            closedBarsByTs: new Map(),
            openBar: null,
          };
          buckets.set(bucketStart, bucket);
          while (buckets.size > 1) {
            const oldestKey = Array.from(buckets.keys()).sort((a, b) => a - b)[0];
            if (oldestKey === undefined) break;
            buckets.delete(oldestKey);
          }
        }
        if (isClosed) {
          bucket.closedBarsByTs.set(bar.tsEvent, bar);
          if (bucket.openBar && bucket.openBar.tsEvent === bar.tsEvent) {
            bucket.openBar = null;
          }
        }
        if (this.isBucketComplete(bucket, bucketStart, expectedCount)) {
          buckets.delete(bucketStart);
          if (buckets.size === 0) {
            this.bucketsByStream.delete(streamKey);
          }
          this.recordFinalizedBucket(streamKey, bucketStart);
        }
        return null;
      }
      if (bucketStart < minLiveBucket) {
        return null;
      }
    } else if (minLiveBucket === undefined || bucketStart < minLiveBucket) {
      this.minLiveBucketByStream.set(streamKey, bucketStart);
    }

    let buckets = this.bucketsByStream.get(streamKey);
    if (!buckets) {
      buckets = new Map<number, PendingBucket>();
      this.bucketsByStream.set(streamKey, buckets);
    }

    let bucket = buckets.get(bucketStart);
    if (!bucket) {
      bucket = {
        bucketStart,
        closedBarsByTs: new Map(),
        openBar: null,
      };
      buckets.set(bucketStart, bucket);
      this.prunePendingBuckets(buckets);
    }

    if (isClosed) {
      bucket.closedBarsByTs.set(bar.tsEvent, bar);
      if (bucket.openBar && bucket.openBar.tsEvent === bar.tsEvent) {
        bucket.openBar = null;
      }
    } else if (!bucket.closedBarsByTs.has(bar.tsEvent)) {
      bucket.openBar = bar;
    }

    if (this.isBucketComplete(bucket, bucketStart, expectedCount)) {
      const finalized = this.buildConsolidatedEvent(
        instrumentId,
        targetTf,
        bucketStart,
        bucket,
        true,
      );
      buckets.delete(bucketStart);
      if (buckets.size === 0) {
        this.bucketsByStream.delete(streamKey);
      }
      this.recordFinalizedBucket(streamKey, bucketStart);
      return finalized;
    }

    if (backfillOnly) {
      return null;
    }
    return this.buildConsolidatedEvent(instrumentId, targetTf, bucketStart, bucket, false);
  }

  private recordFinalizedBucket(streamKey: string, bucketStart: number): void {
    let set = this.finalizedBucketsByStream.get(streamKey);
    if (!set) {
      set = new Set<number>();
      this.finalizedBucketsByStream.set(streamKey, set);
    }
    set.add(bucketStart);
    while (set.size > MAX_FINALIZED_BUCKETS_PER_STREAM) {
      const oldest = Array.from(set).sort((a, b) => a - b)[0];
      if (oldest === undefined) break;
      set.delete(oldest);
      const prevWatermark = this.finalizedWatermarkByStream.get(streamKey);
      if (prevWatermark === undefined || oldest > prevWatermark) {
        this.finalizedWatermarkByStream.set(streamKey, oldest);
      }
    }
  }

  private prunePendingBuckets(buckets: Map<number, PendingBucket>): void {
    while (buckets.size > MAX_PENDING_BUCKETS_PER_STREAM) {
      const oldestKey = Array.from(buckets.keys()).sort((a, b) => a - b)[0];
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  private isBucketComplete(
    bucket: PendingBucket,
    bucketStart: number,
    expectedCount: number,
  ): boolean {
    if (bucket.closedBarsByTs.size !== expectedCount) {
      return false;
    }
    for (let i = 0; i < expectedCount; i += 1) {
      if (!bucket.closedBarsByTs.has(bucketStart + i * ONE_MINUTE_MS)) {
        return false;
      }
    }
    return true;
  }

  private buildConsolidatedEvent(
    instrumentId: string,
    targetTf: ConsolidatableTimeframe,
    bucketStart: number,
    bucket: PendingBucket,
    isBarClosed: boolean,
  ): MarketTickEvent {
    const bars: BarRecord[] = Array.from(bucket.closedBarsByTs.values());
    if (!isBarClosed && bucket.openBar && !bucket.closedBarsByTs.has(bucket.openBar.tsEvent)) {
      bars.push(bucket.openBar);
    }
    bars.sort((a, b) => a.tsEvent - b.tsEvent);

    const first = bars[0]!;
    const last = bars[bars.length - 1]!;
    let high: DecimalStr = first.high;
    let low: DecimalStr = first.low;
    let volume: DecimalStr = ZERO_DEC;
    let quoteVolume: DecimalStr = ZERO_DEC;
    let hasQuoteVolume = false;
    let takerBuyVolume: DecimalStr = ZERO_DEC;
    let hasTakerBuyVolume = false;
    let takerBuyQuoteVolume: DecimalStr = ZERO_DEC;
    let hasTakerBuyQuoteVolume = false;
    let tsAvailable = first.tsAvailable;

    for (const b of bars) {
      high = maxDec(high, b.high);
      low = minDec(low, b.low);
      volume = addDec(volume, b.volume);
      if (b.quoteVolume !== undefined) {
        hasQuoteVolume = true;
        quoteVolume = addDec(quoteVolume, b.quoteVolume);
      }
      if (b.takerBuyVolume !== undefined) {
        hasTakerBuyVolume = true;
        takerBuyVolume = addDec(takerBuyVolume, b.takerBuyVolume);
      }
      if (b.takerBuyQuoteVolume !== undefined) {
        hasTakerBuyQuoteVolume = true;
        takerBuyQuoteVolume = addDec(takerBuyQuoteVolume, b.takerBuyQuoteVolume);
      }
      if (b.tsAvailable > tsAvailable) {
        tsAvailable = b.tsAvailable;
      }
    }

    const bar: BarRecord = {
      instrumentId,
      timeframe: targetTf,
      tsEvent: bucketStart,
      tsAvailable,
      open: first.open,
      high,
      low,
      close: last.close,
      volume,
      ...(hasQuoteVolume ? { quoteVolume } : {}),
      ...(hasTakerBuyVolume ? { takerBuyVolume } : {}),
      ...(hasTakerBuyQuoteVolume ? { takerBuyQuoteVolume } : {}),
      isClosed: isBarClosed,
    };

    return {
      instrumentId,
      timeframe: targetTf,
      tsEvent: bucketStart,
      tsAvailable,
      bar,
      isBarClosed,
    };
  }
}
