import {
  BINANCE_VENUE,
  DEFAULT_INSTRUMENTS,
  MultiVenueMarketFeed,
  OKX_VENUE,
  UnsupportedDerivativeChannelError,
  extractVenueFromInstrumentId,
  formatBarChannel,
  formatDerivativeChannel,
  formatTickersChannel,
  parseExchangeAccessBlockedStatus,
  parseHubChannel,
  parseRateLimitErrorInfo,
  sleepWithAbort,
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
  readonly getHeadSeq?: () => number;
  readonly disconnectGraceMs?: number;
  readonly callbacks: HubCollectorCallbacks;
}

interface ChannelRef {
  readonly parsed: ParsedHubChannel;
  /** A resume cursor predating collection cannot prove full coverage. */
  readonly startedAtSeq: number;
  pinned: boolean;
  subscribers: number;
  expiry?: ReturnType<typeof setTimeout>;
}

interface ActiveStreamEntry {
  readonly key: string;
  readonly venue: string;
  readonly channels: Map<string, ChannelRef>;
  abort?: AbortController;
  task: Promise<void>;
  connected: boolean;
  unsupported?: boolean;
}

interface VenueRuntimeState {
  lastEventTs?: number;
  lastError?: string;
  lastErrorTs?: number;
}

export interface UpstreamFailure {
  readonly status: 403 | 451 | 429 | 502;
  readonly code: string;
  readonly message: string;
  readonly retryUntilTs?: number;
}

// Only group kinds produced by the same upstream source. OKX index-tickers
// must keep its own lifecycle, including unsupported-symbol handling.
function sourceKey(parsed: ParsedHubChannel): string {
  if (parsed.kind !== "derivatives") return parsed.channel;
  const { venue, instrumentId, derivativeKind: kind } = parsed;
  if (venue !== BINANCE_VENUE && venue !== OKX_VENUE) return parsed.channel;
  if (kind === "premium_index" || kind === "funding_rate" ||
      (kind === "index_price" && venue === BINANCE_VENUE)) {
    return formatDerivativeChannel(instrumentId, "mark_price");
  }
  if (kind === "open_interest_value" && venue === OKX_VENUE) {
    return formatDerivativeChannel(instrumentId, "open_interest");
  }
  if (kind === "taker_sell_volume") return formatDerivativeChannel(instrumentId, "taker_buy_volume");
  return parsed.channel;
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
  private readonly disconnectGraceMs: number;
  private readonly getHeadSeq: () => number;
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
    this.disconnectGraceMs = Math.max(0, options.disconnectGraceMs ?? 15 * 60_000);
    this.getHeadSeq = options.getHeadSeq ?? (() => 0);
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
      state = {};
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
    const pin = (channel: string): void => {
      const parsed = parseHubChannel(channel);
      if (parsed && this.hasVenue(parsed.venue)) this.ensureStream(parsed).pinned = true;
    };
    for (const { instrumentId, timeframes } of this.collectorConfig.bars) {
      for (const tf of timeframes) pin(formatBarChannel(instrumentId, tf));
    }
    for (const { instrumentId, kinds } of this.collectorConfig.derivatives) {
      for (const kind of kinds) pin(formatDerivativeChannel(instrumentId, kind));
    }
    for (const venue of this.collectorConfig.tickerVenues) pin(formatTickersChannel(venue));
  }

  /** Returns whether collection covered the requested replay cursor. */
  retainChannel(parsed: ParsedHubChannel, lastSeq?: number): boolean {
    if (this.stopped || !this.hasVenue(parsed.venue)) return false;
    const ref = this.ensureStream(parsed);
    const retained = ref.expiry !== undefined;
    clearTimeout(ref.expiry);
    ref.expiry = undefined;
    ref.subscribers++;
    return lastSeq === undefined || parsed.kind === "tickers" ||
      lastSeq > ref.startedAtSeq || (retained && lastSeq === ref.startedAtSeq);
  }

  releaseChannel(channel: string, disconnected = false): void {
    const parsed = parseHubChannel(channel);
    const entry = parsed && this.streams.get(sourceKey(parsed));
    const ref = entry?.channels.get(channel);
    if (!entry || !ref || !ref.subscribers) return;
    ref.subscribers--;
    if (ref.pinned || ref.subscribers) return;

    const retire = (): void => {
      entry.channels.delete(channel);
      if (entry.channels.size > 0) {
        this.restartStream(entry);
      } else {
        entry.abort?.abort();
        this.streams.delete(entry.key);
        this.resolveReconnect(entry, "channel_released");
      }
      this.emitHealthSnapshot();
    };
    // Only replayable channels need to keep collecting across a lost socket.
    if (disconnected && ref.parsed.kind !== "tickers" && !entry.unsupported && this.disconnectGraceMs) {
      ref.expiry = setTimeout(retire, this.disconnectGraceMs);
      ref.expiry.unref?.();
    } else {
      retire();
    }
  }

  private ensureStream(parsed: ParsedHubChannel): ChannelRef {
    const key = sourceKey(parsed);
    let entry = this.streams.get(key);
    if (!entry) {
      entry = { key, venue: parsed.venue, channels: new Map(), task: Promise.resolve(), connected: false };
      this.streams.set(key, entry);
    }
    const existing = entry.channels.get(parsed.channel);
    if (existing) {
      if (entry.unsupported) this.emitHealthSnapshot();
      return existing;
    }
    const ref: ChannelRef = { parsed, startedAtSeq: this.getHeadSeq(), pinned: false, subscribers: 0 };
    entry.channels.set(parsed.channel, ref);
    this.restartStream(entry);
    return ref;
  }

  private restartStream(entry: ActiveStreamEntry): void {
    // The feed snapshots its requested kinds. Coalesce changes from one frame
    // and finish the previous iterator before opening the updated source.
    entry.abort?.abort();
    const abort = new AbortController();
    entry.abort = abort;
    entry.connected = false;
    entry.task = entry.task.then(() => this.runStreamLoop(entry, abort.signal));
  }

  private async runStreamLoop(entry: ActiveStreamEntry, signal: AbortSignal): Promise<void> {
    const { venue, key, channels } = entry;
    let attempt = 0;
    const markReceived = (tsAvailable: number): void => {
      this.getVenueState(venue).lastEventTs = tsAvailable;
      if (entry.connected) return;
      entry.connected = true;
      attempt = 0;
      this.recordSuccess(venue, key);
      this.emitHealthSnapshot();
    };
    while (!this.stopped && !signal.aborted) {
      const { parsed } = channels.values().next().value!;
      try {
        const feed = this.getFeedForVenue(venue);
        const inst = parsed.kind === "tickers" ? null : await this.resolveInstrument(parsed.instrumentId);
        if (signal.aborted) return;
        if (parsed.kind !== "tickers" && !inst) {
          throw new Error(`Instrument not found for stream: ${parsed.instrumentId}`);
        }
        if (parsed.kind === "bars" && inst) {
          for await (const tick of feed.streamBars(inst, parsed.timeframe, signal)) {
            if (signal.aborted) return;
            if (tick.instrumentId !== inst.instrumentId || tick.bar.instrumentId !== inst.instrumentId ||
                tick.timeframe !== parsed.timeframe || tick.bar.timeframe !== parsed.timeframe) {
              continue;
            }
            markReceived(tick.tsAvailable);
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
        } else if (parsed.kind === "derivatives" && inst) {
          if (!feed.streamDerivatives) return;
          const kinds = [...channels.values()].flatMap(({ parsed: ch }) =>
            ch.kind === "derivatives" ? [ch.derivativeKind] : [],
          );
          for await (const record of feed.streamDerivatives(inst, kinds, signal)) {
            if (signal.aborted) return;
            const channel = formatDerivativeChannel(record.instrumentId, record.kind);
            if (!channels.has(channel)) continue;
            markReceived(record.tsAvailable);
            this.callbacks.onPersistableEvent({
              channel,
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
          for await (const snapshots of feed.streamMarketTickers(venue, signal)) {
            if (signal.aborted) return;
            const filtered = snapshots.filter((snap) => normalizeVenue(snap.venue) === venue);
            if (filtered.length === 0) {
              continue;
            }
            let maxEventTs = 0;
            let maxAvailTs = 0;
            for (const snap of filtered) {
              if (snap.tsEvent > maxEventTs) maxEventTs = snap.tsEvent;
              if (snap.tsAvailable > maxAvailTs) maxAvailTs = snap.tsAvailable;
            }
            markReceived(maxAvailTs);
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
      } catch (error) {
        if (signal.aborted) return;
        entry.connected = false;
        if (error instanceof UnsupportedDerivativeChannelError) {
          entry.unsupported = true;
          this.resolveReconnect(entry, "unsupported_derivative_channel");
          this.emitHealthSnapshot();
          return;
        }
        const failure = this.recordFailure(venue, key, error, attempt + 1);
        if (failure.status === 403 || failure.status === 451) return;
        if (failure.retryUntilTs !== undefined) {
          await sleepWithAbort(Math.max(this.reconnectBaseMs, failure.retryUntilTs - this.now()), signal);
          continue;
        }
      }
      if (signal.aborted) return;
      entry.connected = false;
      const delayMs = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** attempt++);
      await sleepWithAbort(delayMs, signal);
    }
  }

  private resolveReconnect(entry: ActiveStreamEntry, reason: string): void {
    this.healthMonitor.resolveAnomaly({
      code: "NET_WS_RECONNECT", venue: entry.venue, streamKey: entry.key, immediate: true, reason,
    });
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

  recordUpstreamHttpFailure(venue: string, scope: string, err: unknown): UpstreamFailure {
    return this.recordFailure(normalizeVenue(venue), scope, err);
  }

  private recordFailure(venue: string, streamKey: string, err: unknown, attempt?: number): UpstreamFailure {
    const ts = this.now();
    const state = this.getVenueState(venue);
    const message = err instanceof Error ? err.message : String(err);
    state.lastError = message;
    state.lastErrorTs = ts;
    const common = { venue, streamKey, message, ts, sourceLayer: "data-foundation" as const };
    const status = parseExchangeAccessBlockedStatus(err);
    this.emitHealthSnapshot();
    if (status !== null) {
      const code = status === 451 ? "EXCHANGE_GEO_BLOCKED" : "EXCHANGE_ACCESS_FORBIDDEN";
      this.healthMonitor.reportAnomaly({ ...common, code, category: "network", severity: "critical" });
      return { status, code, message };
    }
    const rate = parseRateLimitErrorInfo(err, ts);
    if (rate) {
      const { code, retryUntilTs } = rate;
      this.healthMonitor.reportAnomaly({
        ...common, code, category: "rate_limit", severity: rate.isBan ? "critical" : "error",
        metadata: { retryUntilTs },
      });
      return { status: 429, code, message, retryUntilTs };
    }
    this.healthMonitor.reportAnomaly({
      ...common,
      code: attempt ? "NET_WS_RECONNECT" : "NET_REST_ERROR",
      category: "network",
      severity: attempt && attempt >= 3 ? "error" : "warn",
      transient: attempt !== undefined && attempt < 3,
    });
    return { status: 502, code: "UPSTREAM_ERROR", message };
  }

  recordUpstreamHttpSuccess(venue: string, scope: string): void {
    this.recordSuccess(normalizeVenue(venue), scope);
  }

  private recordSuccess(venue: string, streamKey: string): void {
    this.healthMonitor.recordComponentCheck({
      componentId: `hub:${venue}:${streamKey}`,
      sourceLayer: "data-foundation",
      status: "pass",
      venue,
      streamKey,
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
        if (entry.venue === venue) {
          if (entry.unsupported) {
            unsupportedChannels.push(...entry.channels.keys());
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

      const accessBlocked = venueAnomalies.some((a) =>
        a.code === "EXCHANGE_GEO_BLOCKED" || a.code === "EXCHANGE_ACCESS_FORBIDDEN",
      );
      const now = this.now();
      let retryUntilTs = now;
      for (const anomaly of venueAnomalies) {
        const until = anomaly.metadata?.retryUntilTs;
        if (typeof until === "number") retryUntilTs = Math.max(retryUntilTs, until);
      }
      if (venueAnomalies.some((a) => a.severity === "critical" || a.severity === "error")) {
        status = "unhealthy";
      } else if (venueAnomalies.some((a) => a.severity === "warn")) {
        status = "degraded";
      } else if (activeStreams > 0 && connectedStreams === 0) {
        status = "degraded";
      }

      if (venueAnomalies.length > 0) {
        const top = venueAnomalies[0]!;
        degradedNotice = `[${top.severity.toUpperCase()}] ${top.code}: ${top.message}`;
      }

      out[venue] = {
        venue,
        status,
        connected: activeStreams > 0 ? connectedStreams > 0 : !accessBlocked,
        activeStreams,
        ...(unsupportedChannels.length ? { unsupportedChannels } : {}),
        activeAnomalyCount: venueAnomalies.length,
        degradedNotice,
        ...(state.lastEventTs !== undefined ? { lastEventTs: state.lastEventTs } : {}),
        ...(state.lastError !== undefined ? { lastError: state.lastError } : {}),
        ...(state.lastErrorTs !== undefined ? { lastErrorTs: state.lastErrorTs } : {}),
        ...(retryUntilTs > now ? { rateLimitRetryUntilTs: retryUntilTs } : {}),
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
      for (const ref of entry.channels.values()) clearTimeout(ref.expiry);
      entry.abort?.abort();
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
