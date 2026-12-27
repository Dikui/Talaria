import {
  BINANCE_VENUE,
  DEFAULT_INSTRUMENTS,
  ExchangeAccessBlockedError,
  MultiVenueMarketFeed,
  OKX_VENUE,
  RateLimitCooldownError,
  UnsupportedDerivativeChannelError,
  extractRetryUntilTsFromError,
  extractVenueFromInstrumentId,
  formatBarChannel,
  formatDerivativeChannel,
  formatTickersChannel,
  parseExchangeAccessBlockedStatus,
  parseHubChannel,
  parseRateLimitErrorInfo,
  type HubVenueHealth,
  type MarketFeed,
  type ParsedHubChannel,
} from "@talaria/data-foundation/feeds";
import { SystemHealthMonitor } from "@talaria/health";
import {
  type HealthState,
  type Instrument,
  type MarketTickEvent,
  type MarketTickerSnapshot,
} from "@talaria/types";
import type { HubCollectorConfig } from "./config.js";

export interface HubCollectorCallbacks {
  readonly onPersistableEvent: (event: {
    readonly channel: string;
    readonly venue: string;
    readonly kind: "bar" | "derivative" | "ticker";
    readonly tsEvent: number;
    readonly tsAvailable: number;
    readonly payload: unknown;
    readonly tickerSnapshots?: readonly MarketTickerSnapshot[];
  }) => void;
  readonly onEphemeralEvent: (event: {
    readonly channel: string;
    readonly tsAvailable: number;
    readonly payload: MarketTickEvent | readonly MarketTickerSnapshot[];
  }) => void;
  readonly onTickerSnapshots?: (event: {
    readonly channel: string;
    readonly venue: string;
    readonly tsEvent: number;
    readonly tsAvailable: number;
    readonly snapshots: readonly MarketTickerSnapshot[];
  }) => void;
  readonly onHealthChange?: (venues: Record<string, HubVenueHealth>) => void;
}

export interface HubCollectorOptions {
  readonly feed?: MarketFeed;
  /** Optional venue-strict overrides/extensions (e.g. reserved `bybit` slot). */
  readonly venueFeeds?: Readonly<Record<string, MarketFeed>>;
  readonly venues?: readonly string[];
  readonly instruments?: readonly Instrument[];
  readonly collectorConfig?: HubCollectorConfig;
  readonly healthMonitor?: SystemHealthMonitor;
  readonly instrumentsCacheTtlMs?: number;
  readonly now?: () => number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly callbacks: HubCollectorCallbacks;
}

interface ActiveStreamEntry {
  readonly parsed: ParsedHubChannel;
  readonly abort: AbortController;
  readonly task: Promise<void>;
  pinCount: number;
  subscriberCount: number;
  connected: boolean;
  unsupported?: boolean;
}

interface VenueRuntimeState {
  lastEventTs?: number;
  lastError?: string;
  lastErrorTs?: number;
  rateLimitRetryUntilTs?: number;
  accessBlocked: boolean;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeVenue(venue: string): string {
  return venue.trim().toLowerCase();
}

function instrumentMatchesVenue(instrument: Instrument, venue: string): boolean {
  const expected = normalizeVenue(venue);
  const instVenue = normalizeVenue(instrument.venue);
  const prefix = extractVenueFromInstrumentId(instrument.instrumentId)?.toLowerCase();
  return instVenue === expected && prefix === expected;
}

/**
 * 7x24 multi-venue exchange ingestion coordinator.
 * Routes strictly by venue (Binance + OKX via `MultiVenueMarketFeed`, plus optional
 * extension slots such as Bybit) with reference-counted channel streams and health tracking.
 */
export class MarketHubCollector {
  readonly healthMonitor: SystemHealthMonitor;
  readonly venues: readonly string[];

  private readonly defaultFeed: MarketFeed | null;
  private readonly venueFeeds = new Map<string, MarketFeed>();
  private readonly ownsDefaultFeed: boolean;
  private readonly ownsHealthMonitor: boolean;
  private readonly instrumentsCacheTtlMs: number;
  private readonly now: () => number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly callbacks: HubCollectorCallbacks;
  private readonly unsubscribeHealth: () => void;

  private readonly instruments = new Map<string, Instrument>();
  private readonly venueDiscoveryInFlight = new Map<string, Promise<void>>();
  private readonly venueDiscoveryExpiresAt = new Map<string, number>();
  private readonly streams = new Map<string, ActiveStreamEntry>();
  private readonly venueStates = new Map<string, VenueRuntimeState>();
  private readonly collectorConfig: HubCollectorConfig;
  private stopped = false;
  private healthSnapshotQueued = false;

  constructor(options: HubCollectorOptions) {
    this.now = options.now ?? (() => Date.now());
    this.reconnectBaseMs = Math.max(25, options.reconnectBaseMs ?? 1_000);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? 30_000);
    this.callbacks = options.callbacks;
    this.collectorConfig = options.collectorConfig ?? {
      bars: [],
      derivatives: [],
      tickerVenues: [],
    };
    this.instrumentsCacheTtlMs = Math.max(0, options.instrumentsCacheTtlMs ?? 60_000);
    this.ownsHealthMonitor = !options.healthMonitor;
    this.healthMonitor = options.healthMonitor ?? new SystemHealthMonitor({ dbPath: ":memory:", now: this.now });

    const venueSet = new Set<string>(
      (options.venues ?? [BINANCE_VENUE, OKX_VENUE]).map(normalizeVenue),
    );
    if (options.venueFeeds) {
      for (const [venue, feed] of Object.entries(options.venueFeeds)) {
        const key = normalizeVenue(venue);
        this.venueFeeds.set(key, feed);
        venueSet.add(key);
      }
    }
    this.venues = [...venueSet];
    for (const venue of this.venues) {
      this.venueStates.set(venue, { accessBlocked: false });
    }

    if (options.feed) {
      this.defaultFeed = options.feed;
      this.ownsDefaultFeed = false;
    } else if (this.venueFeeds.has(BINANCE_VENUE) && this.venueFeeds.has(OKX_VENUE)) {
      this.defaultFeed = null;
      this.ownsDefaultFeed = false;
    } else {
      this.defaultFeed = new MultiVenueMarketFeed({
        now: this.now,
        health: this.healthMonitor,
      });
      this.ownsDefaultFeed = true;
    }

    for (const inst of DEFAULT_INSTRUMENTS) {
      this.registerInstrument(inst);
    }
    for (const inst of options.instruments ?? []) {
      this.registerInstrument(inst);
    }
    // Suppression and recovery timers can change venue health between ticks.
    this.unsubscribeHealth = this.healthMonitor.subscribe((event) => {
      if (event.type === "system.anomaly" && event.anomaly.venue && this.hasVenue(event.anomaly.venue)) {
        this.emitHealthSnapshot();
      }
    });
  }

  private getVenueState(venue: string): VenueRuntimeState {
    const key = normalizeVenue(venue);
    let state = this.venueStates.get(key);
    if (!state) {
      state = { accessBlocked: false };
      this.venueStates.set(key, state);
    }
    return state;
  }

  getFeedForVenue(venue: string): MarketFeed {
    const key = normalizeVenue(venue);
    const override = this.venueFeeds.get(key);
    if (override) {
      return override;
    }
    if (this.defaultFeed && (key === BINANCE_VENUE || key === OKX_VENUE)) {
      return this.defaultFeed;
    }
    throw new Error(`Unsupported or unconfigured venue: ${key}`);
  }

  hasVenue(venue: string): boolean {
    return this.venues.includes(normalizeVenue(venue));
  }

  registerInstrument(instrument: Instrument): void {
    const venue = normalizeVenue(instrument.venue);
    if (!instrumentMatchesVenue(instrument, venue)) {
      return;
    }
    this.instruments.set(instrument.instrumentId, instrument);
  }

  getInstrument(instrumentId: string): Instrument | null {
    return this.instruments.get(instrumentId) ?? null;
  }

  listInstruments(venue?: string): Instrument[] {
    const filterVenue = venue !== undefined ? normalizeVenue(venue) : undefined;
    const out: Instrument[] = [];
    for (const inst of this.instruments.values()) {
      if (filterVenue && normalizeVenue(inst.venue) !== filterVenue) {
        continue;
      }
      out.push(inst);
    }
    return out.sort((a, b) => a.instrumentId.localeCompare(b.instrumentId));
  }

  async resolveInstrument(instrumentId: string): Promise<Instrument | null> {
    const cached = this.instruments.get(instrumentId);
    if (cached) {
      return cached;
    }
    const venue = extractVenueFromInstrumentId(instrumentId);
    if (!venue || !this.hasVenue(venue)) {
      return null;
    }
    const key = normalizeVenue(venue);
    const cachedUntil = this.venueDiscoveryExpiresAt.get(key) ?? 0;
    if (cachedUntil > this.now()) {
      return this.instruments.get(instrumentId) ?? null;
    }
    const feed = this.getFeedForVenue(key);
    if (!feed.discoverInstruments) {
      return null;
    }
    let pending = this.venueDiscoveryInFlight.get(key);
    if (!pending) {
      pending = (async () => {
        const discovered = await feed.discoverInstruments!(key);
        for (const inst of discovered) {
          this.registerInstrument(inst);
        }
        if (this.instrumentsCacheTtlMs > 0) {
          this.venueDiscoveryExpiresAt.set(key, this.now() + this.instrumentsCacheTtlMs);
        }
      })().finally(() => {
        this.venueDiscoveryInFlight.delete(key);
      });
      this.venueDiscoveryInFlight.set(key, pending);
    }
    await pending;
    return this.instruments.get(instrumentId) ?? null;
  }

  startPinnedStreams(): void {
    for (const barPin of this.collectorConfig.bars) {
      for (const tf of barPin.timeframes) {
        const channel = formatBarChannel(barPin.instrumentId, tf);
        const parsed = parseHubChannel(channel);
        if (parsed && this.hasVenue(parsed.venue)) {
          this.ensureStream(parsed, "pin");
        }
      }
    }
    for (const derivPin of this.collectorConfig.derivatives) {
      for (const kind of derivPin.kinds) {
        const channel = formatDerivativeChannel(derivPin.instrumentId, kind);
        const parsed = parseHubChannel(channel);
        if (parsed && this.hasVenue(parsed.venue)) {
          this.ensureStream(parsed, "pin");
        }
      }
    }
    for (const venue of this.collectorConfig.tickerVenues) {
      const channel = formatTickersChannel(venue);
      const parsed = parseHubChannel(channel);
      if (parsed && this.hasVenue(parsed.venue)) {
        this.ensureStream(parsed, "pin");
      }
    }
  }

  retainChannel(parsed: ParsedHubChannel): void {
    if (this.stopped || !this.hasVenue(parsed.venue)) {
      return;
    }
    this.ensureStream(parsed, "subscriber");
  }

  releaseChannel(channel: string): void {
    const entry = this.streams.get(channel);
    if (!entry) {
      return;
    }
    if (entry.subscriberCount > 0) {
      entry.subscriberCount -= 1;
    }
    if (entry.pinCount === 0 && entry.subscriberCount === 0) {
      entry.abort.abort();
      this.streams.delete(channel);
      // A retired stream will never produce a tick to clear its reconnect fault.
      this.healthMonitor.resolveAnomaly({
        code: "NET_WS_RECONNECT",
        venue: entry.parsed.venue,
        streamKey: channel,
        immediate: true,
        reason: "channel_released",
      });
      this.emitHealthSnapshot();
    }
  }

  private ensureStream(parsed: ParsedHubChannel, mode: "pin" | "subscriber"): void {
    const existing = this.streams.get(parsed.channel);
    if (existing) {
      if (mode === "pin") {
        existing.pinCount += 1;
      } else {
        existing.subscriberCount += 1;
        if (existing.unsupported) this.emitHealthSnapshot();
      }
      return;
    }

    const abort = new AbortController();
    const entry: ActiveStreamEntry = {
      parsed,
      abort,
      task: Promise.resolve(),
      pinCount: mode === "pin" ? 1 : 0,
      subscriberCount: mode === "subscriber" ? 1 : 0,
      connected: false,
    };
    this.streams.set(parsed.channel, entry);
    (entry as { task: Promise<void> }).task = this.runStreamLoop(entry);
  }

  private async runStreamLoop(entry: ActiveStreamEntry): Promise<void> {
    const { parsed, abort } = entry;
    const venue = parsed.venue;
    let attempt = 0;

    while (!this.stopped && !abort.signal.aborted) {
      let receivedFirstEvent = false;
      try {
        const feed = this.getFeedForVenue(venue);
        if (parsed.kind === "bars") {
          const inst = await this.resolveInstrument(parsed.instrumentId);
          if (!inst) {
            throw new Error(`Instrument not found for stream: ${parsed.instrumentId}`);
          }
          if (abort.signal.aborted || this.stopped) return;
          for await (const tick of feed.streamBars(inst, parsed.timeframe, abort.signal)) {
            if (abort.signal.aborted || this.stopped) break;
            if (tick.instrumentId !== inst.instrumentId || tick.bar.instrumentId !== inst.instrumentId) {
              continue;
            }
            if (!receivedFirstEvent) {
              receivedFirstEvent = true;
              entry.connected = true;
              attempt = 0;
              this.markVenueRecovered(venue, parsed.channel);
            }
            const state = this.getVenueState(venue);
            state.lastEventTs = tick.tsAvailable;
            if (tick.isBarClosed && tick.bar.isClosed) {
              this.callbacks.onPersistableEvent({
                channel: parsed.channel,
                venue,
                kind: "bar",
                tsEvent: tick.tsEvent,
                tsAvailable: tick.tsAvailable,
                payload: tick,
              });
            } else {
              this.callbacks.onEphemeralEvent({
                channel: parsed.channel,
                tsAvailable: tick.tsAvailable,
                payload: tick,
              });
            }
          }
        } else if (parsed.kind === "derivatives") {
          const inst = await this.resolveInstrument(parsed.instrumentId);
          if (!inst) {
            throw new Error(`Instrument not found for stream: ${parsed.instrumentId}`);
          }
          if (!feed.streamDerivatives) {
            return;
          }
          if (abort.signal.aborted || this.stopped) return;
          for await (const record of feed.streamDerivatives(
            inst,
            [parsed.derivativeKind],
            abort.signal,
          )) {
            if (abort.signal.aborted || this.stopped) break;
            if (record.instrumentId !== inst.instrumentId || record.kind !== parsed.derivativeKind) {
              continue;
            }
            if (!receivedFirstEvent) {
              receivedFirstEvent = true;
              entry.connected = true;
              attempt = 0;
              this.markVenueRecovered(venue, parsed.channel);
            }
            const state = this.getVenueState(venue);
            state.lastEventTs = record.tsAvailable;
            this.callbacks.onPersistableEvent({
              channel: formatDerivativeChannel(record.instrumentId, record.kind),
              venue,
              kind: "derivative",
              tsEvent: record.tsEvent,
              tsAvailable: record.tsAvailable,
              payload: record,
            });
          }
        } else {
          if (!feed.streamMarketTickers) {
            return;
          }
          for await (const snapshots of feed.streamMarketTickers(venue, abort.signal)) {
            if (abort.signal.aborted || this.stopped) break;
            const filtered = snapshots.filter((snap) => normalizeVenue(snap.venue) === venue);
            if (filtered.length === 0) {
              continue;
            }
            if (!receivedFirstEvent) {
              receivedFirstEvent = true;
              entry.connected = true;
              attempt = 0;
              this.markVenueRecovered(venue, parsed.channel);
            }
            let maxEventTs = 0;
            let maxAvailTs = 0;
            for (const snap of filtered) {
              if (snap.tsEvent > maxEventTs) maxEventTs = snap.tsEvent;
              if (snap.tsAvailable > maxAvailTs) maxAvailTs = snap.tsAvailable;
            }
            const state = this.getVenueState(venue);
            state.lastEventTs = maxAvailTs;
            if (this.callbacks.onTickerSnapshots) {
              this.callbacks.onTickerSnapshots({
                channel: parsed.channel,
                venue,
                tsEvent: maxEventTs,
                tsAvailable: maxAvailTs,
                snapshots: filtered,
              });
            } else {
              this.callbacks.onEphemeralEvent({
                channel: parsed.channel,
                tsAvailable: maxAvailTs,
                payload: filtered,
              });
            }
          }
        }

        entry.connected = false;
        if (abort.signal.aborted || this.stopped) {
          return;
        }
        attempt += 1;
        const delayMs = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** (attempt - 1));
        await sleepWithAbort(delayMs, abort.signal);
      } catch (err) {
        entry.connected = false;
        if (abort.signal.aborted || this.stopped) {
          return;
        }
        if (err instanceof UnsupportedDerivativeChannelError) {
          entry.unsupported = true;
          this.healthMonitor.resolveAnomaly({
            code: "NET_WS_RECONNECT",
            venue,
            streamKey: parsed.channel,
            immediate: true,
            reason: "unsupported_derivative_channel",
          });
          this.emitHealthSnapshot();
          return;
        }
        const nowTs = this.now();
        const message = err instanceof Error ? err.message : String(err);
        const state = this.getVenueState(venue);
        state.lastError = message;
        state.lastErrorTs = nowTs;

        const accessStatus = parseExchangeAccessBlockedStatus(err);
        if (accessStatus !== null || err instanceof ExchangeAccessBlockedError) {
          state.accessBlocked = true;
          this.healthMonitor.reportAnomaly({
            code: accessStatus === 451 ? "EXCHANGE_GEO_BLOCKED" : "EXCHANGE_ACCESS_FORBIDDEN",
            category: "network",
            severity: "critical",
            sourceLayer: "data-foundation",
            venue,
            streamKey: parsed.channel,
            message,
            ts: nowTs,
          });
          this.emitHealthSnapshot();
          return;
        }

        const rateInfo = parseRateLimitErrorInfo(err, nowTs);
        if (rateInfo || err instanceof RateLimitCooldownError) {
          const retryUntilTs =
            extractRetryUntilTsFromError(err, nowTs) ??
            rateInfo?.retryUntilTs ??
            nowTs + this.reconnectMaxMs;
          state.rateLimitRetryUntilTs = retryUntilTs;
          this.healthMonitor.reportAnomaly({
            code: rateInfo?.code ?? "RATE_LIMIT_EXCEEDED",
            category: "rate_limit",
            severity: rateInfo?.isBan ? "critical" : "error",
            sourceLayer: "data-foundation",
            venue,
            streamKey: parsed.channel,
            message,
            ts: nowTs,
          });
          this.emitHealthSnapshot();
          await sleepWithAbort(Math.max(this.reconnectBaseMs, retryUntilTs - nowTs), abort.signal);
          continue;
        }

        attempt += 1;
        this.healthMonitor.reportAnomaly({
          code: "NET_WS_RECONNECT",
          category: "network",
          severity: attempt >= 3 ? "error" : "warn",
          sourceLayer: "data-foundation",
          venue,
          streamKey: parsed.channel,
          message,
          ts: nowTs,
          transient: attempt < 3,
        });
        this.emitHealthSnapshot();
        const delayMs = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** (attempt - 1));
        await sleepWithAbort(delayMs, abort.signal);
      }
    }
  }

  private markVenueRecovered(venue: string, streamKey: string): void {
    const state = this.getVenueState(venue);
    state.accessBlocked = false;
    state.rateLimitRetryUntilTs = undefined;
    this.healthMonitor.recordComponentCheck({
      componentId: `hub-collector:${venue}:${streamKey}`,
      sourceLayer: "data-foundation",
      status: "pass",
      venue,
      streamKey,
      checkedTs: this.now(),
    });
    this.emitHealthSnapshot();
  }

  private emitHealthSnapshot(): void {
    if (this.stopped || this.healthSnapshotQueued || !this.callbacks.onHealthChange) return;
    this.healthSnapshotQueued = true;
    // Coalesce synchronous stream, anomaly and venue rollup changes.
    queueMicrotask(() => {
      this.healthSnapshotQueued = false;
      if (!this.stopped) this.callbacks.onHealthChange?.(this.getVenueHealthMap());
    });
  }

  recordUpstreamHttpFailure(venue: string, scope: string, err: unknown): void {
    const nowTs = this.now();
    const key = normalizeVenue(venue);
    const state = this.getVenueState(key);
    const message = err instanceof Error ? err.message : String(err);
    state.lastError = message;
    state.lastErrorTs = nowTs;

    const accessStatus = parseExchangeAccessBlockedStatus(err);
    if (accessStatus !== null || err instanceof ExchangeAccessBlockedError) {
      state.accessBlocked = true;
      this.healthMonitor.reportAnomaly({
        code: accessStatus === 451 ? "EXCHANGE_GEO_BLOCKED" : "EXCHANGE_ACCESS_FORBIDDEN",
        category: "network",
        severity: "critical",
        sourceLayer: "data-foundation",
        venue: key,
        streamKey: scope,
        message,
        ts: nowTs,
      });
      this.emitHealthSnapshot();
      return;
    }

    const rateInfo = parseRateLimitErrorInfo(err, nowTs);
    if (rateInfo || err instanceof RateLimitCooldownError) {
      const retryUntilTs =
        extractRetryUntilTsFromError(err, nowTs) ??
        rateInfo?.retryUntilTs ??
        nowTs + this.reconnectMaxMs;
      state.rateLimitRetryUntilTs = retryUntilTs;
      this.healthMonitor.reportAnomaly({
        code: rateInfo?.code ?? "RATE_LIMIT_EXCEEDED",
        category: "rate_limit",
        severity: rateInfo?.isBan ? "critical" : "error",
        sourceLayer: "data-foundation",
        venue: key,
        streamKey: scope,
        message,
        ts: nowTs,
      });
      this.emitHealthSnapshot();
      return;
    }

    this.healthMonitor.reportAnomaly({
      code: "NET_REST_ERROR",
      category: "network",
      severity: "warn",
      sourceLayer: "data-foundation",
      venue: key,
      streamKey: scope,
      message,
      ts: nowTs,
    });
    this.emitHealthSnapshot();
  }

  recordUpstreamHttpSuccess(venue: string, scope: string): void {
    const key = normalizeVenue(venue);
    const state = this.getVenueState(key);
    if (state.rateLimitRetryUntilTs !== undefined && this.now() >= state.rateLimitRetryUntilTs) {
      state.rateLimitRetryUntilTs = undefined;
    }
    this.healthMonitor.recordComponentCheck({
      componentId: `hub-http:${key}:${scope}`,
      sourceLayer: "data-foundation",
      status: "pass",
      venue: key,
      streamKey: scope,
      checkedTs: this.now(),
    });
  }

  getVenueHealthMap(): Record<string, HubVenueHealth> {
    const activeAnomalies = this.healthMonitor.listAnomalies({ status: "active" });
    const out: Record<string, HubVenueHealth> = {};

    for (const venue of this.venues) {
      const state = this.getVenueState(venue);
      let activeStreams = 0;
      let connectedStreams = 0;
      const unsupportedChannels: string[] = [];
      for (const entry of this.streams.values()) {
        if (entry.parsed.venue === venue) {
          if (entry.unsupported) {
            unsupportedChannels.push(entry.parsed.channel);
            continue;
          }
          activeStreams += 1;
          if (entry.connected) {
            connectedStreams += 1;
          }
        }
      }

      const venueAnomalies = activeAnomalies.filter(
        (item) => item.venue?.toLowerCase() === venue,
      );
      let status: HealthState = "healthy";
      let degradedNotice: string | null = null;

      if (state.accessBlocked) {
        status = "unhealthy";
      } else if (
        venueAnomalies.some((a) => a.severity === "critical" || a.severity === "error")
      ) {
        status = "unhealthy";
      } else if (venueAnomalies.some((a) => a.severity === "warn")) {
        status = "degraded";
      } else if (activeStreams > 0 && connectedStreams === 0) {
        status = "degraded";
      }

      if (venueAnomalies.length > 0) {
        const top = venueAnomalies[0]!;
        degradedNotice = `[${top.severity.toUpperCase()}] ${top.code}: ${top.message}`;
      } else if (state.accessBlocked && state.lastError) {
        degradedNotice = state.lastError;
      }

      out[venue] = {
        venue,
        status,
        connected: activeStreams > 0 ? connectedStreams > 0 : !state.accessBlocked,
        activeStreams,
        ...(unsupportedChannels.length ? { unsupportedChannels } : {}),
        activeAnomalyCount: venueAnomalies.length,
        degradedNotice,
        ...(state.lastEventTs !== undefined ? { lastEventTs: state.lastEventTs } : {}),
        ...(state.lastError !== undefined ? { lastError: state.lastError } : {}),
        ...(state.lastErrorTs !== undefined ? { lastErrorTs: state.lastErrorTs } : {}),
        ...(state.rateLimitRetryUntilTs !== undefined
          ? { rateLimitRetryUntilTs: state.rateLimitRetryUntilTs }
          : {}),
      };
    }

    return out;
  }

  getOverallHealthStatus(venues: Record<string, HubVenueHealth>): HealthState {
    const entries = Object.values(venues);
    if (entries.length === 0) {
      return "healthy";
    }
    const unhealthyCount = entries.filter((v) => v.status === "unhealthy").length;
    const degradedCount = entries.filter((v) => v.status === "degraded").length;
    if (unhealthyCount === entries.length) {
      return "unhealthy";
    }
    if (unhealthyCount > 0 || degradedCount > 0) {
      return "degraded";
    }
    return "healthy";
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.unsubscribeHealth();
    const tasks: Promise<void>[] = [];
    for (const entry of this.streams.values()) {
      entry.abort.abort();
      tasks.push(entry.task);
    }
    this.streams.clear();
    await Promise.allSettled(tasks);

    const closes: Promise<void>[] = [];
    if (this.ownsDefaultFeed && this.defaultFeed?.close) {
      closes.push(this.defaultFeed.close());
    }
    if (this.ownsHealthMonitor) {
      closes.push(this.healthMonitor.close());
    }
    await Promise.allSettled(closes);
  }
}
