import type {
  BarRecord,
  DerivativeKind,
  DerivativeRecord,
  HealthReporter,
  Instrument,
  MarketTickEvent,
  MarketTickerSnapshot,
  Timeframe,
} from "@talaria/types";
import { BINANCE_VENUE, OKX_VENUE } from "./catalog.js";
import { CcxtBinanceUsdmFeed, type CcxtBinanceUsdmFeedOptions } from "./market-feed.js";
import { CcxtOkxFeed, type CcxtOkxFeedOptions } from "./okx-feed.js";
import type {
  HistoricalBarsFetchResult,
  HistoricalQueryOptions,
  MarketFeed,
} from "./market-feed.js";

export interface MultiVenueMarketFeedOptions {
  readonly okx?: MarketFeed;
  readonly binance?: MarketFeed;
  readonly okxOptions?: CcxtOkxFeedOptions;
  readonly binanceOptions?: CcxtBinanceUsdmFeedOptions;
  readonly now?: () => number;
  readonly health?: HealthReporter;
}

/**
 * Venue-strict router dispatching MarketFeed operations strictly by `instrument.venue`.
 * Guarantees zero cross-venue data mixing between OKX and Binance.
 */
export class MultiVenueMarketFeed implements MarketFeed {
  private readonly okxFeed: MarketFeed;
  private readonly binanceFeed: MarketFeed;

  constructor(options: MultiVenueMarketFeedOptions = {}) {
    this.okxFeed =
      options.okx ??
      new CcxtOkxFeed({
        ...(options.now ? { now: options.now } : {}),
        ...(options.health ? { health: options.health } : {}),
        ...(options.okxOptions ?? {}),
      });
    this.binanceFeed =
      options.binance ??
      new CcxtBinanceUsdmFeed({
        ...(options.now ? { now: options.now } : {}),
        ...(options.health ? { health: options.health } : {}),
        ...(options.binanceOptions ?? {}),
      });
  }

  private feedForVenue(venue: string): MarketFeed {
    if (venue === OKX_VENUE) {
      return this.okxFeed;
    }
    if (venue === BINANCE_VENUE) {
      return this.binanceFeed;
    }
    throw new Error(`Unsupported active venue for MarketFeed: ${venue}`);
  }

  fetchHistoricalBars(
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ): Promise<readonly BarRecord[]> {
    return this.feedForVenue(instrument.venue).fetchHistoricalBars(instrument, timeframe, options);
  }

  async fetchHistoricalBarsWithMeta(
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ): Promise<HistoricalBarsFetchResult> {
    const target = this.feedForVenue(instrument.venue);
    if (target.fetchHistoricalBarsWithMeta) {
      return target.fetchHistoricalBarsWithMeta(instrument, timeframe, options);
    }
    const bars = await target.fetchHistoricalBars(instrument, timeframe, options);
    return { bars };
  }

  fetchHistoricalDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    options?: HistoricalQueryOptions,
  ): Promise<readonly DerivativeRecord[]> {
    return this.feedForVenue(instrument.venue).fetchHistoricalDerivatives(
      instrument,
      kinds,
      options,
    );
  }

  streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
    callbacks?: import("./market-feed.js").BarStreamCallbacks,
  ): AsyncIterable<MarketTickEvent> {
    return this.feedForVenue(instrument.venue).streamBars(instrument, timeframe, signal, callbacks);
  }

  probeBarConnection(instrument: Instrument, timeframe: Timeframe): boolean {
    return this.feedForVenue(instrument.venue).probeBarConnection?.(instrument, timeframe) ?? false;
  }

  isBarTransportAlive(instrument: Instrument, timeframe: Timeframe): boolean {
    return this.feedForVenue(instrument.venue).isBarTransportAlive?.(instrument, timeframe) ?? false;
  }

  streamDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord> {
    const target = this.feedForVenue(instrument.venue);
    if (!target.streamDerivatives) {
      return (async function* () {})();
    }
    return target.streamDerivatives(instrument, kinds, signal);
  }

  discoverInstruments(venue: string): Promise<readonly Instrument[]> {
    return this.feedForVenue(venue).discoverInstruments?.(venue) ?? Promise.resolve([]);
  }

  fetchMarketTickerSnapshots(
    venue: string,
    signal?: AbortSignal,
  ): Promise<readonly MarketTickerSnapshot[]> {
    return (
      this.feedForVenue(venue).fetchMarketTickerSnapshots?.(venue, signal) ??
      Promise.resolve([])
    );
  }

  streamMarketTickers(
    venue: string,
    signal?: AbortSignal,
  ): AsyncIterable<readonly MarketTickerSnapshot[]> {
    const target = this.feedForVenue(venue);
    if (!target.streamMarketTickers) {
      return (async function* () {})();
    }
    return target.streamMarketTickers(venue, signal);
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.okxFeed.close?.(), this.binanceFeed.close?.()]);
  }
}
