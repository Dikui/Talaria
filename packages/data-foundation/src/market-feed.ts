import { readFileSync } from "node:fs";
import ccxt from "ccxt";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type Instrument,
  type MarketTickEvent,
  type Timeframe,
} from "@talaria/types";
import {
  alignPriceToTick,
  alignQtyToStep,
  normalizeExchangeDecimal,
  timeframeToMs,
} from "./decimal-normalize.js";

export interface HistoricalQueryOptions {
  readonly sinceTs?: number;
  readonly untilTs?: number;
  readonly limit?: number;
}

export interface MarketFeed {
  fetchHistoricalBars(
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ): Promise<readonly BarRecord[]>;
  fetchHistoricalDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    options?: HistoricalQueryOptions,
  ): Promise<readonly DerivativeRecord[]>;
  streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
  ): AsyncIterable<MarketTickEvent>;
  streamDerivatives?(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord>;
  close?(): Promise<void>;
}

export type RawOhlcvTuple = readonly [
  number | undefined,
  number | string | undefined,
  number | string | undefined,
  number | string | undefined,
  number | string | undefined,
  number | string | undefined,
];

export interface RawFundingRateEntry {
  readonly symbol?: string;
  readonly fundingRate?: number | string;
  readonly markPrice?: number | string;
  readonly indexPrice?: number | string;
  readonly timestamp?: number;
  readonly nextFundingTimestamp?: number;
}

export interface RawOpenInterestEntry {
  readonly symbol?: string;
  readonly openInterestAmount?: number | string;
  readonly openInterestValue?: number | string;
  readonly timestamp?: number;
}

export interface CcxtRestLike {
  fetchOHLCV(
    symbol: string,
    timeframe: string,
    since?: number,
    limit?: number,
  ): Promise<readonly RawOhlcvTuple[]>;
  fetchFundingRateHistory?(
    symbol: string,
    since?: number,
    limit?: number,
  ): Promise<readonly RawFundingRateEntry[]>;
  fetchFundingRate?(symbol: string): Promise<RawFundingRateEntry>;
  fetchOpenInterest?(symbol: string): Promise<RawOpenInterestEntry>;
  fetchOpenInterestHistory?(
    symbol: string,
    timeframe?: string,
    since?: number,
    limit?: number,
  ): Promise<readonly RawOpenInterestEntry[]>;
  close?(): Promise<void>;
}

export interface CcxtWsLike {
  watchOHLCV(symbol: string, timeframe: string): Promise<readonly RawOhlcvTuple[]>;
  watchMarkPrice?(symbol: string): Promise<RawFundingRateEntry>;
  close?(): Promise<void>;
}

export interface CcxtBinanceUsdmFeedOptions {
  readonly restClient?: CcxtRestLike;
  readonly wsClient?: CcxtWsLike;
  readonly now?: () => number;
}

function normalizeOhlcvTuple(
  instrument: Instrument,
  timeframe: Timeframe,
  tuple: RawOhlcvTuple,
  tsAvailable: number,
  isClosed: boolean,
): BarRecord {
  const [tsOpen, o, h, l, c, v] = tuple;
  if (typeof tsOpen !== "number" || !Number.isSafeInteger(tsOpen) || tsOpen < 0) {
    throw new TypeError(`Invalid OHLCV timestamp from exchange: ${String(tsOpen)}`);
  }
  return BarRecordSchema.parse({
    instrumentId: instrument.instrumentId,
    timeframe,
    tsEvent: tsOpen,
    tsAvailable,
    open: alignPriceToTick(o, instrument.priceTick),
    high: alignPriceToTick(h, instrument.priceTick),
    low: alignPriceToTick(l, instrument.priceTick),
    close: alignPriceToTick(c, instrument.priceTick),
    volume: alignQtyToStep(v, instrument.qtyStep),
    isClosed,
  });
}

function sameOhlcvBar(a: BarRecord, b: BarRecord): boolean {
  return (
    a.tsEvent === b.tsEvent &&
    a.open === b.open &&
    a.high === b.high &&
    a.low === b.low &&
    a.close === b.close &&
    a.volume === b.volume
  );
}

/**
 * Binance USDT-M Perpetual feed adapter backed by native TypeScript ccxt / ccxt.pro.
 * Immediately normalizes all exchange numbers into DecimalStr at the boundary.
 */
export class CcxtBinanceUsdmFeed implements MarketFeed {
  private restClient: CcxtRestLike | null;
  private wsClient: CcxtWsLike | null;
  private readonly now: () => number;

  constructor(options: CcxtBinanceUsdmFeedOptions = {}) {
    this.restClient = options.restClient ?? null;
    this.wsClient = options.wsClient ?? null;
    this.now = options.now ?? (() => Date.now());
  }

  private getRest(): CcxtRestLike {
    if (!this.restClient) {
      this.restClient = new ccxt.binanceusdm({ enableRateLimit: true }) as unknown as CcxtRestLike;
    }
    return this.restClient;
  }

  private getWs(): CcxtWsLike {
    if (!this.wsClient) {
      this.wsClient = new ccxt.pro.binanceusdm({ enableRateLimit: true }) as unknown as CcxtWsLike;
    }
    return this.wsClient;
  }

  async fetchHistoricalBars(
    instrument: Instrument,
    timeframe: Timeframe,
    options: HistoricalQueryOptions = {},
  ): Promise<readonly BarRecord[]> {
    const rest = this.getRest();
    const rawBars = await rest.fetchOHLCV(
      instrument.symbol,
      timeframe,
      options.sinceTs,
      options.limit,
    );
    const barDurationMs = timeframeToMs(timeframe);
    const fetchTs = this.now();
    const closedBars: BarRecord[] = [];

    for (const tuple of rawBars) {
      const tsOpen = tuple[0];
      if (typeof tsOpen !== "number" || !Number.isSafeInteger(tsOpen) || tsOpen < 0) {
        continue;
      }
      if (options.untilTs !== undefined && tsOpen > options.untilTs) {
        continue;
      }
      if (tsOpen + barDurationMs > fetchTs) {
        continue;
      }
      closedBars.push(normalizeOhlcvTuple(instrument, timeframe, tuple, fetchTs, true));
    }

    closedBars.sort((a, b) => a.tsEvent - b.tsEvent);
    return closedBars;
  }

  async fetchHistoricalDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    options: HistoricalQueryOptions = {},
  ): Promise<readonly DerivativeRecord[]> {
    const rest = this.getRest();
    const want = new Set(kinds);
    const fetchTs = this.now();
    const records: DerivativeRecord[] = [];

    if (want.has("funding_rate") && rest.fetchFundingRateHistory) {
      const history = await rest.fetchFundingRateHistory(
        instrument.symbol,
        options.sinceTs,
        options.limit,
      );
      for (const entry of history) {
        if (entry.fundingRate === undefined || typeof entry.timestamp !== "number") {
          continue;
        }
        if (options.untilTs !== undefined && entry.timestamp > options.untilTs) {
          continue;
        }
        records.push(
          DerivativeRecordSchema.parse({
            instrumentId: instrument.instrumentId,
            kind: "funding_rate",
            tsEvent: entry.timestamp,
            tsAvailable: fetchTs,
            value: normalizeExchangeDecimal(entry.fundingRate),
            nextFundingTs: entry.nextFundingTimestamp,
          }),
        );
      }
    }

    if ((want.has("mark_price") || want.has("index_price")) && rest.fetchFundingRate) {
      const latest = await rest.fetchFundingRate(instrument.symbol);
      const tsEvent = typeof latest.timestamp === "number" ? latest.timestamp : fetchTs;
      if (want.has("mark_price") && latest.markPrice !== undefined) {
        records.push(
          DerivativeRecordSchema.parse({
            instrumentId: instrument.instrumentId,
            kind: "mark_price",
            tsEvent,
            tsAvailable: fetchTs,
            value: normalizeExchangeDecimal(latest.markPrice),
          }),
        );
      }
      if (want.has("index_price") && latest.indexPrice !== undefined) {
        records.push(
          DerivativeRecordSchema.parse({
            instrumentId: instrument.instrumentId,
            kind: "index_price",
            tsEvent,
            tsAvailable: fetchTs,
            value: normalizeExchangeDecimal(latest.indexPrice),
          }),
        );
      }
    }

    if (want.has("open_interest")) {
      if (rest.fetchOpenInterestHistory && options.sinceTs !== undefined) {
        const oiList = await rest.fetchOpenInterestHistory(
          instrument.symbol,
          "5m",
          options.sinceTs,
          options.limit,
        );
        for (const item of oiList) {
          const rawVal = item.openInterestAmount ?? item.openInterestValue;
          if (rawVal === undefined || typeof item.timestamp !== "number") {
            continue;
          }
          if (options.untilTs !== undefined && item.timestamp > options.untilTs) {
            continue;
          }
          records.push(
            DerivativeRecordSchema.parse({
              instrumentId: instrument.instrumentId,
              kind: "open_interest",
              tsEvent: item.timestamp,
              tsAvailable: fetchTs,
              value: normalizeExchangeDecimal(rawVal),
            }),
          );
        }
      } else if (rest.fetchOpenInterest) {
        const oi = await rest.fetchOpenInterest(instrument.symbol);
        const rawVal = oi.openInterestAmount ?? oi.openInterestValue;
        if (rawVal !== undefined) {
          const tsEvent = typeof oi.timestamp === "number" ? oi.timestamp : fetchTs;
          records.push(
            DerivativeRecordSchema.parse({
              instrumentId: instrument.instrumentId,
              kind: "open_interest",
              tsEvent,
              tsAvailable: fetchTs,
              value: normalizeExchangeDecimal(rawVal),
            }),
          );
        }
      }
    }

    records.sort((a, b) => a.tsEvent - b.tsEvent || a.kind.localeCompare(b.kind));
    return records;
  }

  async *streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
  ): AsyncIterable<MarketTickEvent> {
    const ws = this.getWs();
    let currentOpenBar: BarRecord | null = null;

    while (!signal?.aborted) {
      const batch = await ws.watchOHLCV(instrument.symbol, timeframe);
      if (signal?.aborted) {
        break;
      }
      if (batch.length === 0) {
        break;
      }
      const tsAvailable = this.now();
      const sorted = [...batch].sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));

      for (let i = 0; i < sorted.length; i += 1) {
        const tuple = sorted[i];
        if (!tuple) continue;
        const isLastInBatch = i === sorted.length - 1;
        const tsOpen = tuple[0];
        if (typeof tsOpen !== "number") continue;

        if (currentOpenBar && tsOpen > currentOpenBar.tsEvent) {
          // Emit the closed state of the previous bar if we did not already finalize it
          const finalizedPrev = sorted.find((row) => row[0] === currentOpenBar?.tsEvent);
          if (finalizedPrev) {
            const closedBar = normalizeOhlcvTuple(
              instrument,
              timeframe,
              finalizedPrev,
              tsAvailable,
              true,
            );
            yield {
              instrumentId: instrument.instrumentId,
              timeframe,
              tsEvent: closedBar.tsEvent,
              tsAvailable,
              bar: closedBar,
              isBarClosed: true,
            };
          } else {
            const closedPrev: BarRecord = { ...currentOpenBar, isClosed: true, tsAvailable };
            yield {
              instrumentId: instrument.instrumentId,
              timeframe,
              tsEvent: closedPrev.tsEvent,
              tsAvailable,
              bar: closedPrev,
              isBarClosed: true,
            };
          }
          currentOpenBar = null;
        }

        if (!isLastInBatch) {
          continue;
        }

        const candidate = normalizeOhlcvTuple(instrument, timeframe, tuple, tsAvailable, false);
        if (!currentOpenBar || !sameOhlcvBar(currentOpenBar, candidate)) {
          currentOpenBar = candidate;
          yield {
            instrumentId: instrument.instrumentId,
            timeframe,
            tsEvent: candidate.tsEvent,
            tsAvailable,
            bar: candidate,
            isBarClosed: false,
          };
        }
      }
    }
  }

  async *streamDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord> {
    const ws = this.getWs();
    if (!ws.watchMarkPrice) {
      return;
    }
    const want = new Set(kinds);
    while (!signal?.aborted) {
      const update = await ws.watchMarkPrice(instrument.symbol);
      if (signal?.aborted) {
        break;
      }
      const tsAvailable = this.now();
      const tsEvent = typeof update.timestamp === "number" ? update.timestamp : tsAvailable;

      if (want.has("mark_price") && update.markPrice !== undefined) {
        yield DerivativeRecordSchema.parse({
          instrumentId: instrument.instrumentId,
          kind: "mark_price",
          tsEvent,
          tsAvailable,
          value: normalizeExchangeDecimal(update.markPrice),
        });
      }
      if (want.has("index_price") && update.indexPrice !== undefined) {
        yield DerivativeRecordSchema.parse({
          instrumentId: instrument.instrumentId,
          kind: "index_price",
          tsEvent,
          tsAvailable,
          value: normalizeExchangeDecimal(update.indexPrice),
        });
      }
      if (want.has("funding_rate") && update.fundingRate !== undefined) {
        yield DerivativeRecordSchema.parse({
          instrumentId: instrument.instrumentId,
          kind: "funding_rate",
          tsEvent,
          tsAvailable,
          value: normalizeExchangeDecimal(update.fundingRate),
          nextFundingTs: update.nextFundingTimestamp,
        });
      }
    }
  }

  async close(): Promise<void> {
    await this.wsClient?.close?.();
    await this.restClient?.close?.();
  }
}

export interface FixtureFeedPayload {
  readonly bars?: readonly BarRecord[];
  readonly derivatives?: readonly DerivativeRecord[];
  readonly ticks?: readonly MarketTickEvent[];
}

/**
 * Deterministic in-memory / JSON-file MarketFeed for offline tests and `--demo-fixtures` mode.
 */
export class FixtureMarketFeed implements MarketFeed {
  private readonly historicalBars: BarRecord[] = [];
  private readonly historicalDerivatives: DerivativeRecord[] = [];
  private readonly scriptedTicks: MarketTickEvent[] = [];
  private readonly liveListeners = new Set<(tick: MarketTickEvent) => void>();
  private readonly liveDerivListeners = new Set<(record: DerivativeRecord) => void>();
  private readonly completeListeners = new Set<() => void>();
  private completed = false;

  constructor(payload: FixtureFeedPayload = {}) {
    for (const bar of payload.bars ?? []) {
      this.historicalBars.push(BarRecordSchema.parse(bar));
    }
    for (const deriv of payload.derivatives ?? []) {
      this.historicalDerivatives.push(DerivativeRecordSchema.parse(deriv));
    }
    for (const tick of payload.ticks ?? []) {
      this.scriptedTicks.push({
        ...tick,
        bar: BarRecordSchema.parse(tick.bar),
      });
    }
  }

  static fromFile(filePath: string): FixtureMarketFeed {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as FixtureFeedPayload;
    return new FixtureMarketFeed(parsed);
  }

  async fetchHistoricalBars(
    instrument: Instrument,
    timeframe: Timeframe,
    options: HistoricalQueryOptions = {},
  ): Promise<readonly BarRecord[]> {
    const matching = this.historicalBars.filter((bar) => {
      if (bar.instrumentId !== instrument.instrumentId || bar.timeframe !== timeframe) {
        return false;
      }
      if (!bar.isClosed) {
        return false;
      }
      if (options.sinceTs !== undefined && bar.tsEvent < options.sinceTs) {
        return false;
      }
      if (options.untilTs !== undefined && bar.tsEvent > options.untilTs) {
        return false;
      }
      return true;
    });
    matching.sort((a, b) => a.tsEvent - b.tsEvent || a.tsAvailable - b.tsAvailable);
    if (options.limit !== undefined && matching.length > options.limit) {
      return matching.slice(matching.length - options.limit);
    }
    return matching;
  }

  async fetchHistoricalDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    options: HistoricalQueryOptions = {},
  ): Promise<readonly DerivativeRecord[]> {
    const want = new Set(kinds);
    const matching = this.historicalDerivatives.filter((record) => {
      if (record.instrumentId !== instrument.instrumentId || !want.has(record.kind)) {
        return false;
      }
      if (options.sinceTs !== undefined && record.tsEvent < options.sinceTs) {
        return false;
      }
      if (options.untilTs !== undefined && record.tsEvent > options.untilTs) {
        return false;
      }
      return true;
    });
    matching.sort(
      (a, b) => a.tsEvent - b.tsEvent || a.tsAvailable - b.tsAvailable || a.kind.localeCompare(b.kind),
    );
    if (options.limit !== undefined && matching.length > options.limit) {
      return matching.slice(matching.length - options.limit);
    }
    return matching;
  }

  pushTick(tick: MarketTickEvent): void {
    const parsedTick: MarketTickEvent = {
      ...tick,
      bar: BarRecordSchema.parse(tick.bar),
    };
    for (const listener of this.liveListeners) {
      listener(parsedTick);
    }
  }

  pushDerivative(record: DerivativeRecord): void {
    const parsed = DerivativeRecordSchema.parse(record);
    for (const listener of this.liveDerivListeners) {
      listener(parsed);
    }
  }

  complete(): void {
    this.completed = true;
    for (const wake of this.completeListeners) {
      wake();
    }
  }

  async *streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
  ): AsyncIterable<MarketTickEvent> {
    for (const tick of this.scriptedTicks) {
      if (signal?.aborted) return;
      if (tick.instrumentId === instrument.instrumentId && tick.timeframe === timeframe) {
        yield tick;
      }
    }

    if (this.completed || signal?.aborted) {
      return;
    }

    const queue: MarketTickEvent[] = [];
    let notify: (() => void) | null = null;

    const listener = (tick: MarketTickEvent) => {
      if (tick.instrumentId === instrument.instrumentId && tick.timeframe === timeframe) {
        queue.push(tick);
        notify?.();
        notify = null;
      }
    };
    const wake = () => {
      notify?.();
      notify = null;
    };
    this.liveListeners.add(listener);
    this.completeListeners.add(wake);

    signal?.addEventListener("abort", wake, { once: true });

    try {
      while (!signal?.aborted) {
        while (queue.length > 0) {
          const next = queue.shift();
          if (next) {
            yield next;
          }
          if (signal?.aborted) return;
        }
        if (this.completed) {
          return;
        }
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      this.liveListeners.delete(listener);
      this.completeListeners.delete(wake);
      signal?.removeEventListener("abort", wake);
    }
  }

  async *streamDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord> {
    const want = new Set(kinds);
    if (this.completed || signal?.aborted) {
      return;
    }

    const queue: DerivativeRecord[] = [];
    let notify: (() => void) | null = null;

    const listener = (record: DerivativeRecord) => {
      if (record.instrumentId === instrument.instrumentId && want.has(record.kind)) {
        queue.push(record);
        notify?.();
        notify = null;
      }
    };
    const wake = () => {
      notify?.();
      notify = null;
    };
    this.liveDerivListeners.add(listener);
    this.completeListeners.add(wake);
    signal?.addEventListener("abort", wake, { once: true });

    try {
      while (!signal?.aborted) {
        while (queue.length > 0) {
          const next = queue.shift();
          if (next) {
            yield next;
          }
          if (signal?.aborted) return;
        }
        if (this.completed) {
          return;
        }
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      this.liveDerivListeners.delete(listener);
      this.completeListeners.delete(wake);
      signal?.removeEventListener("abort", wake);
    }
  }
}
