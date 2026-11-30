import { readFileSync } from "node:fs";
import ccxt from "ccxt";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  assertDecimalStr,
  cmpDec,
  type BarRecord,
  type DecimalStr,
  type DerivativeKind,
  type DerivativeRecord,
  type Instrument,
  type MarketTickEvent,
  type Timeframe,
} from "@talaria/types";
import { BINANCE_EXCHANGE_MARKETS, BINANCE_VENUE } from "./catalog.js";
import {
  alignPriceToTick,
  alignQtyToStep,
  barCloseTs,
  normalizeExchangeDecimal,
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
  discoverInstruments?(venue: string): Promise<readonly Instrument[]>;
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
  loadMarkets?(reload?: boolean): Promise<Readonly<Record<string, unknown>>>;
  precisionMode?: number;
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
  readonly spotRestClient?: CcxtRestLike;
  readonly spotWsClient?: CcxtWsLike;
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

function decimalStepFromPrecision(
  rawPrecision: unknown,
  fallback: DecimalStr,
  precisionMode?: number,
): DecimalStr {
  if (rawPrecision === undefined || rawPrecision === null) {
    return fallback;
  }
  try {
    const normalized = normalizeExchangeDecimal(rawPrecision);
    if (cmpDec(normalized, assertDecimalStr("0")) <= 0) {
      return fallback;
    }
    if (precisionMode === 2 && /^\d+$/.test(normalized)) {
      const places = Number.parseInt(normalized, 10);
      if (places >= 0 && places <= 12) {
        return assertDecimalStr(places === 0 ? "1" : `0.${"0".repeat(places - 1)}1`);
      }
    }
    return normalized;
  } catch {
    return fallback;
  }
}

function scaleFromDecimalStr(step: DecimalStr): number {
  const dotIdx = step.indexOf(".");
  return dotIdx === -1 ? 0 : step.length - dotIdx - 1;
}

/**
 * Binance USDT-M Perpetual feed adapter backed by native TypeScript ccxt / ccxt.pro.
 * Immediately normalizes all exchange numbers into DecimalStr at the boundary.
 */
export class CcxtBinanceUsdmFeed implements MarketFeed {
  private restClient: CcxtRestLike | null;
  private wsClient: CcxtWsLike | null;
  private spotRestClient: CcxtRestLike | null;
  private spotWsClient: CcxtWsLike | null;
  private readonly injectedRestOnly: boolean;
  private readonly injectedWsOnly: boolean;
  private readonly now: () => number;

  constructor(options: CcxtBinanceUsdmFeedOptions = {}) {
    this.restClient = options.restClient ?? null;
    this.wsClient = options.wsClient ?? null;
    this.spotRestClient = options.spotRestClient ?? null;
    this.spotWsClient = options.spotWsClient ?? null;
    this.injectedRestOnly = Boolean(options.restClient && !options.spotRestClient);
    this.injectedWsOnly = Boolean(options.wsClient && !options.spotWsClient);
    this.now = options.now ?? (() => Date.now());
  }

  private getRest(): CcxtRestLike {
    if (!this.restClient) {
      this.restClient = new ccxt.binanceusdm({ enableRateLimit: true }) as unknown as CcxtRestLike;
    }
    return this.restClient;
  }

  private getSpotRest(): CcxtRestLike {
    if (!this.spotRestClient) {
      if (this.injectedRestOnly && this.restClient) {
        return this.restClient;
      }
      this.spotRestClient = new ccxt.binance({ enableRateLimit: true }) as unknown as CcxtRestLike;
    }
    return this.spotRestClient;
  }

  private getRestFor(instrument: Instrument): CcxtRestLike {
    return instrument.contractType === "spot" ? this.getSpotRest() : this.getRest();
  }

  private getWs(): CcxtWsLike {
    if (!this.wsClient) {
      this.wsClient = new ccxt.pro.binanceusdm({ enableRateLimit: true }) as unknown as CcxtWsLike;
    }
    return this.wsClient;
  }

  private getWsFor(instrument: Instrument): CcxtWsLike {
    if (instrument.contractType === "spot") {
      if (!this.spotWsClient) {
        if (this.injectedWsOnly && this.wsClient) {
          return this.wsClient;
        }
        this.spotWsClient = new ccxt.pro.binance({ enableRateLimit: true }) as unknown as CcxtWsLike;
      }
      return this.spotWsClient;
    }
    return this.getWs();
  }

  async fetchHistoricalBars(
    instrument: Instrument,
    timeframe: Timeframe,
    options: HistoricalQueryOptions = {},
  ): Promise<readonly BarRecord[]> {
    const rest = this.getRestFor(instrument);
    const rawBars = await rest.fetchOHLCV(
      instrument.symbol,
      timeframe,
      options.sinceTs,
      options.limit,
    );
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
      if (barCloseTs(tsOpen, timeframe) > fetchTs) {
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
    if (instrument.contractType === "spot") {
      return [];
    }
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
    const ws = this.getWsFor(instrument);
    let currentOpenBar: BarRecord | null = null;
    let lastClosedTsEvent = -1;

    while (!signal?.aborted) {
      const batch = await ws.watchOHLCV(instrument.symbol, timeframe);
      if (signal?.aborted || batch.length === 0) {
        break;
      }
      const tsAvailable = this.now();
      const sorted = [...batch]
        .filter((row) => typeof row[0] === "number" && Number.isSafeInteger(row[0]))
        .sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));

      for (let i = 0; i < sorted.length; i += 1) {
        const tuple = sorted[i];
        if (!tuple) continue;
        const tsOpen = tuple[0]!;
        const isLastInBatch = i === sorted.length - 1;

        if (
          currentOpenBar &&
          tsOpen > currentOpenBar.tsEvent &&
          currentOpenBar.tsEvent > lastClosedTsEvent
        ) {
          const finalizedPrev = sorted.find((row) => row[0] === currentOpenBar?.tsEvent);
          const closedPrev = finalizedPrev
            ? normalizeOhlcvTuple(instrument, timeframe, finalizedPrev, tsAvailable, true)
            : { ...currentOpenBar, isClosed: true, tsAvailable };
          lastClosedTsEvent = closedPrev.tsEvent;
          currentOpenBar = null;
          yield {
            instrumentId: instrument.instrumentId,
            timeframe,
            tsEvent: closedPrev.tsEvent,
            tsAvailable,
            bar: closedPrev,
            isBarClosed: true,
          };
        }

        if (!isLastInBatch) {
          if (tsOpen > lastClosedTsEvent) {
            const closedBar = normalizeOhlcvTuple(instrument, timeframe, tuple, tsAvailable, true);
            lastClosedTsEvent = closedBar.tsEvent;
            currentOpenBar = null;
            yield {
              instrumentId: instrument.instrumentId,
              timeframe,
              tsEvent: closedBar.tsEvent,
              tsAvailable,
              bar: closedBar,
              isBarClosed: true,
            };
          }
          continue;
        }

        if (tsOpen <= lastClosedTsEvent) {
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

  async discoverInstruments(venue: string): Promise<readonly Instrument[]> {
    if (venue !== BINANCE_VENUE) {
      return [];
    }
    const byId = new Map<string, Instrument>();

    const loadContractKind = async (
      rest: CcxtRestLike,
      kind: "perpetual" | "spot",
    ): Promise<number> => {
      if (typeof rest.loadMarkets !== "function") {
        return 0;
      }
      const rawMarkets = await rest.loadMarkets(true);
      const precisionMode = typeof rest.precisionMode === "number" ? rest.precisionMode : undefined;
      let added = 0;

      for (const entry of Object.values(rawMarkets)) {
        if (!entry || typeof entry !== "object") continue;
        const m = entry as {
          swap?: unknown;
          spot?: unknown;
          linear?: unknown;
          quote?: unknown;
          base?: unknown;
          symbol?: unknown;
          active?: unknown;
          precision?: { price?: unknown; amount?: unknown };
        };
        const matchesKind =
          kind === "perpetual"
            ? m.swap === true && m.linear === true
            : m.spot === true && m.swap !== true;
        if (!matchesKind || m.quote !== "USDT" || m.active === false) {
          continue;
        }
        if (typeof m.base !== "string" || m.base.length === 0 || typeof m.symbol !== "string") {
          continue;
        }
        const suffix = kind === "perpetual" ? "PERP" : "SPOT";
        const instrumentId = `${m.base.toUpperCase()}-USDT-${suffix}`;
        const priceTick = decimalStepFromPrecision(
          m.precision?.price,
          assertDecimalStr("0.01"),
          precisionMode,
        );
        const qtyStep = decimalStepFromPrecision(
          m.precision?.amount,
          assertDecimalStr("0.001"),
          precisionMode,
        );
        byId.set(instrumentId, {
          instrumentId,
          venue: BINANCE_VENUE,
          symbol: m.symbol,
          baseAsset: m.base.toUpperCase(),
          quoteAsset: "USDT",
          contractType: kind,
          priceTick,
          qtyStep,
          priceScale: scaleFromDecimalStr(priceTick),
          qtyScale: scaleFromDecimalStr(qtyStep),
          active: true,
        });
        added += 1;
      }
      return added;
    };

    const perpCount = await loadContractKind(this.getRest(), "perpetual").catch(() => 0);
    const spotCount = await loadContractKind(this.getSpotRest(), "spot").catch(() => 0);

    if (perpCount === 0) {
      for (const inst of BINANCE_EXCHANGE_MARKETS) {
        if (inst.contractType === "perpetual") byId.set(inst.instrumentId, inst);
      }
    }
    if (spotCount === 0) {
      for (const inst of BINANCE_EXCHANGE_MARKETS) {
        if (inst.contractType === "spot") byId.set(inst.instrumentId, inst);
      }
    }

    return Array.from(byId.values()).sort((a, b) => a.instrumentId.localeCompare(b.instrumentId));
  }

  async close(): Promise<void> {
    await this.wsClient?.close?.();
    await this.restClient?.close?.();
    await this.spotWsClient?.close?.();
    await this.spotRestClient?.close?.();
  }
}

export interface FixtureFeedPayload {
  readonly bars?: readonly BarRecord[];
  readonly derivatives?: readonly DerivativeRecord[];
  readonly ticks?: readonly MarketTickEvent[];
  readonly discoverableInstruments?: readonly Instrument[];
  readonly fallbackBarGenerator?: (
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ) => readonly BarRecord[];
}

/**
 * Deterministic in-memory / JSON-file MarketFeed for offline tests and `--demo-fixtures` mode.
 */
export class FixtureMarketFeed implements MarketFeed {
  private readonly historicalBars: BarRecord[] = [];
  private readonly historicalDerivatives: DerivativeRecord[] = [];
  private readonly scriptedTicks: MarketTickEvent[] = [];
  private readonly discoverableInstruments: readonly Instrument[] | undefined;
  private readonly fallbackBarGenerator:
    | ((
        instrument: Instrument,
        timeframe: Timeframe,
        options?: HistoricalQueryOptions,
      ) => readonly BarRecord[])
    | undefined;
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
    this.discoverableInstruments = payload.discoverableInstruments;
    this.fallbackBarGenerator = payload.fallbackBarGenerator;
  }

  static fromFile(filePath: string): FixtureMarketFeed {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as FixtureFeedPayload;
    return new FixtureMarketFeed(parsed);
  }

  async discoverInstruments(venue: string): Promise<readonly Instrument[]> {
    const source = this.discoverableInstruments ?? BINANCE_EXCHANGE_MARKETS;
    return source.filter((inst) => inst.venue === venue);
  }

  async fetchHistoricalBars(
    instrument: Instrument,
    timeframe: Timeframe,
    options: HistoricalQueryOptions = {},
  ): Promise<readonly BarRecord[]> {
    const sourceBars = this.historicalBars.filter(
      (bar) => bar.instrumentId === instrument.instrumentId && bar.timeframe === timeframe && bar.isClosed,
    );
    const effectiveBars =
      sourceBars.length > 0
        ? sourceBars
        : this.fallbackBarGenerator
          ? this.fallbackBarGenerator(instrument, timeframe, options)
          : [];

    const matching = effectiveBars.filter((bar) => {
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

    yield* this.createAsyncPushStream(
      this.liveListeners,
      (tick) => tick.instrumentId === instrument.instrumentId && tick.timeframe === timeframe,
      signal,
    );
  }

  async *streamDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord> {
    const want = new Set(kinds);
    yield* this.createAsyncPushStream(
      this.liveDerivListeners,
      (record) => record.instrumentId === instrument.instrumentId && want.has(record.kind),
      signal,
    );
  }

  private async *createAsyncPushStream<T>(
    listeners: Set<(item: T) => void>,
    matches: (item: T) => boolean,
    signal?: AbortSignal,
  ): AsyncIterable<T> {
    if (this.completed || signal?.aborted) {
      return;
    }

    const queue: T[] = [];
    let notify: (() => void) | null = null;

    const listener = (item: T) => {
      if (matches(item)) {
        queue.push(item);
        notify?.();
        notify = null;
      }
    };
    const wake = () => {
      notify?.();
      notify = null;
    };
    listeners.add(listener);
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
      listeners.delete(listener);
      this.completeListeners.delete(wake);
      signal?.removeEventListener("abort", wake);
    }
  }
}
