import { barToTick } from "./forming-bar.js";
import {
  ExchangeAccessBlockedError,
  RateLimitCooldownError,
  UnsupportedDerivativeChannelError,
  extractVenueFromInstrumentId,
  parseRetryAfterUntilTs,
  type HeadersLike,
} from "./health-probes.js";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  InstrumentSchema,
  MarketTickerSnapshotSchema,
  NOOP_HEALTH_REPORTER,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type HealthReporter,
  type Instrument,
  type MarketTickEvent,
  type MarketTickerSnapshot,
  type Timeframe,
} from "@talaria/types";
import {
  HUB_API_PATHS,
  HUB_PING_INTERVAL_MS,
  HUB_WS_PATH,
  HubServerFrameSchema,
  HubVenueHealthSchema,
  formatBarChannel,
  formatDerivativeChannel,
  formatTickersChannel,
  parseHubChannel,
  type HubBarsResponse,
  type HubClientFrame,
  type HubDerivativesResponse,
  type HubHealthResponse,
  type HubInstrumentsResponse,
  type HubReplayPayload,
  type HubResumeResetReason,
  type ParsedHubChannel,
  type HubServerFrame,
  type HubTickersResponse,
  type HubVenueHealth,
} from "./hub-protocol.js";
import type {
  BarStreamCallbacks,
  HistoricalBarsFetchResult,
  HistoricalQueryOptions,
  MarketFeed,
  WebSocketLike,
} from "./market-feed.js";
import {
  DEFAULT_WS_PONG_TIMEOUT_MS,
  attachWebSocketKeepalive,
  createProxiedWebSocket,
  runWithRequestTimeout,
} from "./proxy-support.js";

const HUB_HTTP_STREAM_KEY = "feed:hub:http";
const HUB_LINK_STREAM_KEY = "feed:hub:connection" as const;
const HUB_VENUE_STREAM_PREFIX = "feed:hub:venue:" as const;
const DEFAULT_HUB_REST_TIMEOUT_MS = 10_000;
const DEFAULT_HUB_RECONNECT_BASE_MS = 1_000;
const DEFAULT_HUB_RECONNECT_MAX_MS = 15_000;
const LOCAL_TUNNEL_RETRY_WINDOW_MS = 30_000;
const LOCAL_TUNNEL_RETRY_CAP_MS = 2_000;
const DEFAULT_RESET_BACKFILL_LOOKBACK_MS = 60 * 60 * 1_000;

export type HubFetchLike = (
  input: string,
  init?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: HeadersLike;
  json(): Promise<unknown>;
  text?(): Promise<string>;
}>;

export type HubWebSocketFactory = (
  url: string,
  headers: Readonly<Record<string, string>>,
) => WebSocketLike;

export interface RemoteHubEndpoints {
  readonly httpBaseUrl: string;
  readonly wsUrl: string;
}

export interface RemoteHubResumeResetEvent {
  readonly reason: HubResumeResetReason;
  readonly hubBootId: string;
  readonly headSeq: number;
  readonly channels: readonly string[];
}

export interface RemoteHubMarketFeedOptions {
  readonly hubUrl: string;
  readonly authToken: string;
  readonly health?: HealthReporter;
  readonly now?: () => number;
  readonly fetch?: HubFetchLike;
  readonly wsFactory?: HubWebSocketFactory;
  readonly pingIntervalMs?: number;
  /** Wait duration after sending a Ping frame before terminating the socket (default 5000ms). */
  readonly pongTimeoutMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly restTimeoutMs?: number;
  readonly onResumeReset?: (event: RemoteHubResumeResetEvent) => void;
}

function defaultWsFactory(url: string, headers: Readonly<Record<string, string>>): WebSocketLike {
  return createProxiedWebSocket(url, { explicitProxy: null, headers }) as unknown as WebSocketLike;
}

/**
 * Normalizes a configured Hub URL (`http://`, `https://`, `ws://`, or `wss://`)
 * into canonical HTTP base URL and WSS `/ws/stream` endpoint.
 */
export function normalizeHubEndpoints(rawUrl: string): RemoteHubEndpoints {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new Error("Hub URL must be a non-empty string");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Hub URL: ${rawUrl}`);
  }
  if (
    parsed.protocol !== "http:" &&
    parsed.protocol !== "https:" &&
    parsed.protocol !== "ws:" &&
    parsed.protocol !== "wss:"
  ) {
    throw new Error(
      `Unsupported Hub URL protocol '${parsed.protocol}'; expected http:, https:, ws:, or wss:`,
    );
  }
  if (!parsed.hostname) {
    throw new Error(`Hub URL is missing hostname: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Hub URL must not embed credentials; pass authToken separately");
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname.endsWith(HUB_WS_PATH)) {
    pathname = pathname.slice(0, pathname.length - HUB_WS_PATH.length);
  }

  const httpProtocol =
    parsed.protocol === "wss:" || parsed.protocol === "https:" ? "https:" : "http:";
  const wsProtocol =
    parsed.protocol === "wss:" || parsed.protocol === "https:" ? "wss:" : "ws:";
  const originAndPath = `${parsed.host}${pathname}`;
  return {
    httpBaseUrl: `${httpProtocol}//${originAndPath}`,
    wsUrl: `${wsProtocol}//${originAndPath}${HUB_WS_PATH}`,
  };
}

function parseRawMessageText(event: unknown): string | null {
  const data = (event as { readonly data?: unknown } | null)?.data;
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return null;
}

class AsyncPushQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;
  private failure?: Error;

  push(item: T): void {
    if (this.closed) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    this.items.push(item);
  }

  close(error?: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.failure = error;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as unknown as T, done: true });
    }
  }

  async *iterate(signal?: AbortSignal): AsyncGenerator<T> {
    const onAbort = (): void => {
      this.close();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (!signal?.aborted && !this.closed) {
        if (this.items.length > 0) {
          yield this.items.shift()!;
          continue;
        }
        const next = await new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
        if (next.done || signal?.aborted) {
          break;
        }
        yield next.value;
      }
      if (this.failure) throw this.failure;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.close();
    }
  }
}

interface EventWatermark {
  readonly tsEvent: number;
  readonly tsAvailable: number;
  readonly sourceTsAvailable?: number;
  readonly revision?: number;
}

const MAX_SEEN_EVENT_WATERMARKS = 1_024;

function stampLocalBarReceipt(bar: BarRecord, localReceiptTs: number): BarRecord {
  const sourceTsAvailable = bar.sourceTsAvailable ?? bar.tsAvailable;
  return {
    ...bar,
    tsAvailable: localReceiptTs,
    sourceTsAvailable,
  };
}

function stampLocalDerivativeReceipt(
  record: DerivativeRecord,
  localReceiptTs: number,
): DerivativeRecord {
  const sourceTsAvailable = record.sourceTsAvailable ?? record.tsAvailable;
  return {
    ...record,
    tsAvailable: localReceiptTs,
    sourceTsAvailable,
  };
}

function toBarEventWatermark(bar: Pick<BarRecord, "tsEvent" | "tsAvailable" | "sourceTsAvailable" | "revision">): EventWatermark {
  return {
    tsEvent: bar.tsEvent,
    tsAvailable: bar.tsAvailable,
    ...(bar.sourceTsAvailable !== undefined ? { sourceTsAvailable: bar.sourceTsAvailable } : {}),
    ...(bar.revision !== undefined ? { revision: bar.revision } : {}),
  };
}

function toEventWatermark(
  payload: MarketTickEvent | DerivativeRecord,
): EventWatermark {
  if ("bar" in payload) {
    return toBarEventWatermark({
      tsEvent: payload.tsEvent,
      tsAvailable: payload.tsAvailable,
      sourceTsAvailable: payload.bar.sourceTsAvailable,
      revision: payload.bar.revision,
    });
  }
  return {
    tsEvent: payload.tsEvent,
    tsAvailable: payload.tsAvailable,
    ...(payload.sourceTsAvailable !== undefined
      ? { sourceTsAvailable: payload.sourceTsAvailable }
      : {}),
    ...(payload.revision !== undefined ? { revision: payload.revision } : {}),
  };
}

/**
 * Compares two versions of the same `tsEvent`.
 * When both carry `sourceTsAvailable` (Hub receipt time), `(sourceTsAvailable, revision)`
 * uniquely identifies the Hub version so local HTTP/WS re-delivery at a later wall clock
 * deduplicates cleanly while any Hub revision still passes.
 */
function compareSameEventVersion(a: EventWatermark, b: EventWatermark): number {
  if (a.sourceTsAvailable !== undefined && b.sourceTsAvailable !== undefined) {
    if (a.sourceTsAvailable !== b.sourceTsAvailable) {
      return a.sourceTsAvailable - b.sourceTsAvailable;
    }
    return (a.revision ?? 1) - (b.revision ?? 1);
  }
  if (a.tsAvailable !== b.tsAvailable) {
    return a.tsAvailable - b.tsAvailable;
  }
  return (a.revision ?? 1) - (b.revision ?? 1);
}

function compareTime(a: EventWatermark, b: EventWatermark): number {
  return a.tsEvent - b.tsEvent || compareSameEventVersion(a, b);
}

function recordEventWatermark(map: Map<number, EventWatermark>, wm: EventWatermark): void {
  map.set(wm.tsEvent, wm);
  if (map.size > MAX_SEEN_EVENT_WATERMARKS) {
    let oldestKey: number | undefined;
    for (const key of map.keys()) {
      if (oldestKey === undefined || key < oldestKey) {
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
}

interface ChannelDispatchEntry {
  readonly instrument?: Instrument;
  readonly onReplayGap?: BarStreamCallbacks["onReplayGap"];
  readonly dispatch: (payload: HubReplayPayload) => void;
  readonly unsupported?: (channels: readonly string[]) => void;
  readonly close: () => void;
}

interface PendingBackfill {
  readonly controller: AbortController;
  readonly buffered: HubReplayPayload[];
}

interface ChannelSubscription {
  readonly parsed: ParsedHubChannel;
  readonly entries: Set<ChannelDispatchEntry>;
  seen?: EventWatermark;
  readonly seenByEvent: Map<number, EventWatermark>;
  pending?: PendingBackfill;
  // A failed standalone repair must survive later live ticks and a new resume.
  gap?: { sinceTs: number; after?: EventWatermark; before?: EventWatermark };
}

function historicalQuery(instrument: Instrument, options?: HistoricalQueryOptions): URLSearchParams {
  const qs = new URLSearchParams({ instrumentId: instrument.instrumentId });
  for (const key of ["sinceTs", "untilTs", "limit"] as const) {
    if (options?.[key] !== undefined) qs.set(key, String(options[key]));
  }
  return qs;
}

function parseTickPayload(
  raw: unknown,
  expectedInstrumentId: string,
  expectedTimeframe: Timeframe,
  localReceiptTs: number,
): MarketTickEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const barParsed = BarRecordSchema.safeParse(obj.bar);
  if (!barParsed.success) {
    return null;
  }
  const rawBar = barParsed.data;
  if (rawBar.instrumentId !== expectedInstrumentId || rawBar.timeframe !== expectedTimeframe) {
    return null;
  }
  const tsEvent =
    typeof obj.tsEvent === "number" && Number.isSafeInteger(obj.tsEvent) && obj.tsEvent >= 0
      ? obj.tsEvent
      : rawBar.tsEvent;
  const bar = stampLocalBarReceipt(rawBar, localReceiptTs);
  const isBarClosed = typeof obj.isBarClosed === "boolean" ? obj.isBarClosed : bar.isClosed;
  return {
    instrumentId: expectedInstrumentId,
    timeframe: expectedTimeframe,
    tsEvent,
    tsAvailable: localReceiptTs,
    bar,
    isBarClosed,
  };
}

function parseTickersPayload(raw: unknown, expectedVenue: string): MarketTickerSnapshot[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const venueLower = expectedVenue.trim().toLowerCase();
  const out: MarketTickerSnapshot[] = [];
  for (const item of raw) {
    const parsed = MarketTickerSnapshotSchema.safeParse(item);
    if (parsed.success && parsed.data.venue.toLowerCase() === venueLower) {
      out.push(parsed.data);
    }
  }
  return out;
}

function parseErrorBody(text: string): { readonly code?: string; readonly message: string } {
  try {
    const parsed = JSON.parse(text) as {
      readonly error?: { readonly code?: unknown; readonly message?: unknown };
    };
    const code =
      typeof parsed?.error?.code === "string" && parsed.error.code.length > 0
        ? parsed.error.code
        : undefined;
    if (typeof parsed?.error?.message === "string" && parsed.error.message.length > 0) {
      return { ...(code ? { code } : {}), message: parsed.error.message };
    }
    if (code) {
      return { code, message: text.trim().slice(0, 240) || "Hub request failed" };
    }
  } catch {
    // Plain-text error body.
  }
  return { message: text.trim().slice(0, 240) || "Hub request failed" };
}

function isUpstreamVenueErrorStatus(status: number, code?: string): boolean {
  return (
    status === 451 ||
    status === 403 ||
    status === 429 ||
    (status === 502 && code === "UPSTREAM_ERROR")
  );
}

/**
 * MarketFeed implementation backed by a remote Cloud Market Data Hub (`apps/market-hub`).
 *
 * Maintains a single Bearer-authenticated multiplexed WSS connection with active
 * Ping/Pong keepalive, monotonic `(hubBootId, lastSeq)` replay via `resume`,
 * targeted HTTP backfill on `resume_reset`, and decoupled health reporting that
 * distinguishes local-to-Hub link outages from upstream exchange venue anomalies.
 */
export class RemoteHubMarketFeed implements MarketFeed {
  readonly httpBaseUrl: string;
  readonly wsUrl: string;

  private readonly authHeader: string;
  private readonly health: HealthReporter;
  private readonly now: () => number;
  private readonly fetchImpl: HubFetchLike;
  private readonly wsFactory: HubWebSocketFactory;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly isLocalHub: boolean;
  private readonly restTimeoutMs: number;
  private readonly onResumeReset?: (event: RemoteHubResumeResetEvent) => void;

  private readonly subscribers = new Map<string, ChannelSubscription>();
  private readonly venueHealthCache = new Map<string, HubVenueHealth>();

  private activeSocket: WebSocketLike | null = null;
  private disposeSocketTimers: (() => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly lifetime = new AbortController();
  private httpCooldown?: RateLimitCooldownError;
  private healthProbe?: Promise<HubHealthResponse>;
  private probingAuth = false;
  private connectAttempt = 0;
  private reconnectStartedTs?: number;
  private connecting = false;
  private connected = false;
  private welcomed = false;
  private authFailed = false;
  private closed = false;

  private hubBootIdValue: string | null = null;
  private lastSeqValue = 0;
  private replayingValue = false;
  private linkFailure: "http" | "websocket" | null = null;

  constructor(options: RemoteHubMarketFeedOptions) {
    if (!options.authToken || options.authToken.trim().length === 0) {
      throw new Error("RemoteHubMarketFeed requires a non-empty authToken");
    }
    const endpoints = normalizeHubEndpoints(options.hubUrl);
    this.httpBaseUrl = endpoints.httpBaseUrl;
    this.wsUrl = endpoints.wsUrl;
    this.isLocalHub = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(this.wsUrl).hostname);
    this.authHeader = `Bearer ${options.authToken.trim()}`;
    this.health = options.health ?? NOOP_HEALTH_REPORTER;
    this.now = options.now ?? (() => Date.now());
    this.fetchImpl = options.fetch ?? (globalThis.fetch as unknown as HubFetchLike);
    this.wsFactory = options.wsFactory ?? defaultWsFactory;
    this.pingIntervalMs = Math.max(25, options.pingIntervalMs ?? HUB_PING_INTERVAL_MS);
    this.pongTimeoutMs = Math.max(25, options.pongTimeoutMs ?? DEFAULT_WS_PONG_TIMEOUT_MS);
    this.reconnectBaseMs = Math.max(25, options.reconnectBaseMs ?? DEFAULT_HUB_RECONNECT_BASE_MS);
    this.reconnectMaxMs = Math.max(
      this.reconnectBaseMs,
      options.reconnectMaxMs ?? DEFAULT_HUB_RECONNECT_MAX_MS,
    );
    this.restTimeoutMs = Math.max(100, options.restTimeoutMs ?? DEFAULT_HUB_REST_TIMEOUT_MS);
    this.onResumeReset = options.onResumeReset;
  }

  get hubBootId(): string | null {
    return this.hubBootIdValue;
  }

  get lastSeq(): number {
    return this.lastSeqValue;
  }

  get isConnected(): boolean {
    return this.connected && this.welcomed && !this.closed;
  }

  get isReplaying(): boolean {
    return this.replayingValue;
  }

  getVenueHealthSnapshot(): Record<string, HubVenueHealth> {
    const out: Record<string, HubVenueHealth> = {};
    for (const [venue, state] of this.venueHealthCache.entries()) {
      out[venue] = state;
    }
    return out;
  }

  private authHeaders(): Readonly<Record<string, string>> {
    return { Authorization: this.authHeader };
  }

  private async fetchHubJson<T>(pathAndQuery: string, signal?: AbortSignal): Promise<T> {
    if (this.closed) {
      throw new Error("RemoteHubMarketFeed is closed");
    }
    const caller = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    caller.throwIfAborted();
    const cooldown = this.httpCooldown;
    if (cooldown && this.now() < cooldown.retryUntilTs) throw cooldown;

    const response = await runWithRequestTimeout(this.restTimeoutMs, caller, async (requestSignal) => {
      const res = await this.fetchImpl(`${this.httpBaseUrl}${pathAndQuery}`, {
        method: "GET", headers: this.authHeaders(), signal: requestSignal,
      });
      if (res.ok) return { ok: true as const, data: (await res.json()) as T };
      const error = parseErrorBody(await res.text?.() ?? "");
      return { ok: false as const, status: res.status, headers: res.headers, ...error };
    }).catch((error: unknown) => {
      if (!caller.aborted && !this.probingAuth) {
        this.reportHubLinkDown(`Hub HTTP unreachable: ${String(error)}`, "http");
      }
      throw error;
    });
    caller.throwIfAborted();

    if (!response.ok) {
      const { status, code, message } = response;
      const detail = `Hub HTTP ${status} on ${pathAndQuery}: ${message}`;
      if (status === 401) {
        this.reportHubAuthFailure(detail);
      } else if (status === 429 && code === "HUB_RATE_LIMITED") {
        // The Hub uses one request budget for all HTTP endpoints, including /health.
        const now = this.now();
        const retryUntilTs = parseRetryAfterUntilTs(response.headers, now);
        if (!this.httpCooldown || retryUntilTs > this.httpCooldown.retryUntilTs) {
          this.httpCooldown = new RateLimitCooldownError({
            venue: "hub", scope: HUB_HTTP_STREAM_KEY, status, retryUntilTs,
            code: "RATE_LIMIT_EXCEEDED", message: detail,
          });
          this.health.reportAnomaly({
            code, category: "rate_limit", severity: "warn", sourceLayer: "data-foundation",
            streamKey: HUB_HTTP_STREAM_KEY, message: detail, ts: now,
          });
        }
        throw this.httpCooldown;
      } else if (isUpstreamVenueErrorStatus(status, code)) {
        if (pathAndQuery !== HUB_API_PATHS.health) void this.fetchHubHealth().catch(() => {});
        // Preserve the typed venue failure so the existing gap queue can
        // distinguish access blocks from a retryable exchange cooldown.
        const { pathname: scope, searchParams } = new URL(pathAndQuery, this.httpBaseUrl);
        const venue = searchParams.get("venue") ?? extractVenueFromInstrumentId(searchParams.get("instrumentId") ?? "");
        if (venue && (status === 403 || status === 451)) {
          throw new ExchangeAccessBlockedError({
            venue, scope, status, message: detail,
            code: status === 451 ? "EXCHANGE_GEO_BLOCKED" : "EXCHANGE_ACCESS_FORBIDDEN",
          });
        }
        if (venue && status === 429) {
          throw new RateLimitCooldownError({
            venue, scope, status, message: detail,
            code: code === "RATE_LIMIT_IP_BANNED" ? code : "RATE_LIMIT_EXCEEDED",
            retryUntilTs: parseRetryAfterUntilTs(response.headers, this.now()),
          });
        }
      } else if (status >= 500 && !this.probingAuth) {
        this.reportHubLinkDown(detail, "http");
      }
      throw new Error(detail);
    }
    // A response already in flight before a 429 cannot clear the new cooldown.
    if (cooldown && this.httpCooldown === cooldown) {
      this.httpCooldown = undefined;
      this.health.resolveAnomaly({
        code: "HUB_RATE_LIMITED", streamKey: HUB_HTTP_STREAM_KEY, immediate: true,
        reason: "hub_http_recovered", ts: this.now(),
      });
    }
    if (this.linkFailure === "http" && (this.subscribers.size === 0 || this.isConnected)) {
      this.resolveHubLinkRecovered();
    }
    return response.data;
  }

  fetchHubHealth(signal?: AbortSignal): Promise<HubHealthResponse> {
    // An externally cancellable request must never abort another caller's probe.
    if (signal) return this.loadHubHealth(signal);
    return this.healthProbe ??= this.loadHubHealth().finally(() => { this.healthProbe = undefined; });
  }

  private async loadHubHealth(signal?: AbortSignal): Promise<HubHealthResponse> {
    const res = await this.fetchHubJson<HubHealthResponse>(HUB_API_PATHS.health, signal);
    if (res && typeof res === "object" && res.venues && typeof res.venues === "object") {
      this.applyVenueHealthMap(res.venues);
    }
    return res;
  }

  async discoverInstruments(venue: string): Promise<readonly Instrument[]> {
    const venueLower = venue.trim().toLowerCase();
    const qs = new URLSearchParams({ venue: venueLower });
    const res = await this.fetchHubJson<HubInstrumentsResponse>(
      `${HUB_API_PATHS.instruments}?${qs.toString()}`,
    );
    const valid: Instrument[] = [];
    for (const item of res.instruments ?? []) {
      const parsed = InstrumentSchema.safeParse(item);
      if (parsed.success && parsed.data.venue.toLowerCase() === venueLower) {
        valid.push(parsed.data);
      }
    }
    return valid;
  }

  async fetchHistoricalBars(
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ): Promise<readonly BarRecord[]> {
    const res = await this.fetchHistoricalBarsWithMeta(instrument, timeframe, options);
    return res.bars;
  }

  async fetchHistoricalBarsWithMeta(
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ): Promise<HistoricalBarsFetchResult> {
    const qs = historicalQuery(instrument, options);
    qs.set("timeframe", timeframe);
    if (options?.strictSince) qs.set("strictSince", "true");
    const res = await this.fetchHubJson<HubBarsResponse>(
      `${HUB_API_PATHS.bars}?${qs.toString()}`,
      options?.signal,
    );
    const localReceiptTs = this.now();
    const bars: BarRecord[] = [];
    for (const item of res.bars ?? []) {
      const parsed = BarRecordSchema.safeParse(item);
      if (parsed.success && parsed.data.instrumentId === instrument.instrumentId &&
          parsed.data.timeframe === timeframe &&
          (!options?.strictSince || options.sinceTs === undefined || parsed.data.tsEvent >= options.sinceTs)) {
        bars.push(stampLocalBarReceipt(parsed.data, localReceiptTs));
      }
    }
    return {
      bars,
      ...(res.coveredRanges ? { coveredRanges: res.coveredRanges } : {}),
      ...(res.degraded !== undefined ? { degraded: res.degraded } : {}),
    };
  }

  async fetchHistoricalDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    options?: HistoricalQueryOptions,
  ): Promise<readonly DerivativeRecord[]> {
    return (await this.loadDerivatives(instrument, kinds, options)).derivatives;
  }

  private async loadDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    options?: HistoricalQueryOptions,
  ): Promise<Pick<HubDerivativesResponse, "derivatives" | "degraded">> {
    const qs = historicalQuery(instrument, options);
    if (kinds.length > 0) qs.set("kinds", kinds.join(","));
    if (options?.granularity !== undefined) {
      qs.set("granularity", options.granularity);
    }
    const res = await this.fetchHubJson<HubDerivativesResponse>(
      `${HUB_API_PATHS.derivatives}?${qs.toString()}`,
      options?.signal,
    );
    const localReceiptTs = this.now();
    const out: DerivativeRecord[] = [];
    for (const item of res.derivatives ?? []) {
      const parsed = DerivativeRecordSchema.safeParse(item);
      if (parsed.success && parsed.data.instrumentId === instrument.instrumentId &&
          (!kinds.length || kinds.includes(parsed.data.kind))) {
        out.push(stampLocalDerivativeReceipt(parsed.data, localReceiptTs));
      }
    }
    return { derivatives: out, degraded: res.degraded };
  }

  async fetchMarketTickerSnapshots(
    venue: string,
    signal?: AbortSignal,
  ): Promise<readonly MarketTickerSnapshot[]> {
    const venueLower = venue.trim().toLowerCase();
    const qs = new URLSearchParams({ venue: venueLower });
    const res = await this.fetchHubJson<HubTickersResponse>(
      `${HUB_API_PATHS.tickers}?${qs.toString()}`,
      signal,
    );
    return parseTickersPayload(res.tickers, venueLower);
  }

  isSharedLinkUnavailable(): boolean {
    return !this.closed && (this.authFailed || this.linkFailure === "websocket");
  }

  probeBarConnection(instrument: Instrument, timeframe: Timeframe): boolean {
    return this.isSharedLinkUnavailable() ||
      !!this.subscribers.get(formatBarChannel(instrument.instrumentId, timeframe))?.pending;
  }

  isBarTransportAlive(instrument: Instrument, timeframe: Timeframe): boolean {
    if (this.closed || !this.isConnected || this.isSharedLinkUnavailable() || this.pingIntervalMs <= 0) {
      return false;
    }
    const sub = this.subscribers.get(formatBarChannel(instrument.instrumentId, timeframe));
    if (!sub || sub.pending) return false;
    const vh = this.venueHealthCache.get(instrument.venue.trim().toLowerCase());
    if (vh !== undefined && (!vh.connected || vh.status !== "healthy")) {
      return false;
    }
    return true;
  }

  streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
    callbacks?: BarStreamCallbacks,
  ): AsyncIterable<MarketTickEvent> {
    const channel = formatBarChannel(instrument.instrumentId, timeframe);
    const queue = new AsyncPushQueue<MarketTickEvent>();
    const entry: ChannelDispatchEntry = {
      instrument,
      onReplayGap: callbacks?.onReplayGap,
      dispatch: (payload) => { if ("bar" in payload) queue.push(payload); },
      close: () => queue.close(),
    };
    return this.subscribeMultipleIterable([{ channel, entry }], queue, signal);
  }

  streamDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord> {
    const queue = new AsyncPushQueue<DerivativeRecord>();
    const channels = [...new Set(kinds)].map((kind) => formatDerivativeChannel(instrument.instrumentId, kind));
    const entry: ChannelDispatchEntry = {
      instrument,
      unsupported: (unsupported) => {
        if (channels.every((channel) => unsupported.includes(channel))) {
          queue.close(new UnsupportedDerivativeChannelError(`Hub does not support ${channels.join(", ")}`));
        }
      },
      dispatch: (payload) => { if ("kind" in payload) queue.push(payload); },
      close: () => queue.close(),
    };
    return this.subscribeMultipleIterable(channels.map((channel) => ({ channel, entry })), queue, signal);
  }

  streamMarketTickers(
    venue: string,
    signal?: AbortSignal,
  ): AsyncIterable<readonly MarketTickerSnapshot[]> {
    const channel = formatTickersChannel(venue);
    const queue = new AsyncPushQueue<readonly MarketTickerSnapshot[]>();
    const entry: ChannelDispatchEntry = {
      dispatch: (payload) => { if (Array.isArray(payload)) queue.push(payload); },
      close: () => queue.close(),
    };
    return this.subscribeMultipleIterable([{ channel, entry }], queue, signal);
  }

  private async *subscribeMultipleIterable<T>(
    entries: readonly { readonly channel: string; readonly entry: ChannelDispatchEntry }[],
    queue: AsyncPushQueue<T>,
    signal?: AbortSignal,
  ): AsyncGenerator<T> {
    if (this.closed || signal?.aborted || entries.length === 0) {
      return;
    }
    const added: string[] = [];
    try {
      for (const { channel, entry } of entries) {
        let sub = this.subscribers.get(channel);
        if (!sub) {
          const parsed = parseHubChannel(channel);
          if (!parsed) throw new Error(`Invalid Hub channel: ${channel}`);
          sub = { parsed, entries: new Set(), seenByEvent: new Map() };
          this.subscribers.set(channel, sub);
          added.push(channel);
        } else {
          const unsupported = this.venueHealthCache.get(sub.parsed.venue)?.unsupportedChannels;
          if (unsupported?.includes(channel)) entry.unsupported?.(unsupported);
        }
        sub.entries.add(entry);
      }
      if (added.length && this.isConnected) this.sendFrame({ type: "subscribe", channels: added });
      this.ensureConnected();
      yield* queue.iterate(signal);
    } finally {
      const removed: string[] = [];
      for (const { channel, entry } of entries) {
        const sub = this.subscribers.get(channel);
        if (!sub || !sub.entries.delete(entry) || sub.entries.size) continue;
        this.retireSubscription(sub);
        this.subscribers.delete(channel);
        removed.push(channel);
      }
      if (removed.length && this.isConnected) this.sendFrame({ type: "unsubscribe", channels: removed });
      if (this.subscribers.size === 0 && this.linkFailure === "websocket") {
        this.endLinkFailure("no_active_subscriptions");
      }
    }
  }

  private retireSubscription(sub: ChannelSubscription): void {
    sub.pending?.controller.abort();
    this.resolveGap(sub, "channel_released");
    for (const entry of sub.entries) entry.close();
  }

  private receive(sub: ChannelSubscription, raw: unknown): void {
    const { parsed } = sub;
    let payload: HubReplayPayload;
    if (parsed.kind === "bars") {
      const tick = parseTickPayload(raw, parsed.instrumentId, parsed.timeframe, this.now());
      if (!tick) return;
      payload = tick;
    } else if (parsed.kind === "derivatives") {
      const row = DerivativeRecordSchema.safeParse(raw);
      if (!row.success || row.data.instrumentId !== parsed.instrumentId ||
          row.data.kind !== parsed.derivativeKind) return;
      payload = stampLocalDerivativeReceipt(row.data, this.now());
    } else {
      payload = parseTickersPayload(raw, parsed.venue);
      if (!payload.length) return;
    }
    if (sub.pending) sub.pending.buffered.push(payload);
    else this.dispatch(sub, payload);
  }

  private dispatch(sub: ChannelSubscription, payload: HubReplayPayload, recovering = false): void {
    if ("tsEvent" in payload) {
      const { tsEvent } = payload;
      const forming = "bar" in payload && (!payload.isBarClosed || !payload.bar.isClosed);
      const latest = sub.seen;
      if (forming) {
        if (recovering && latest && tsEvent <= latest.tsEvent) {
          return;
        }
      } else {
        const wm = toEventWatermark(payload);
        const prevForEvent = sub.seenByEvent.get(tsEvent);
        if (recovering && prevForEvent && compareSameEventVersion(wm, prevForEvent) <= 0) {
          return;
        }
        if (!prevForEvent || compareSameEventVersion(wm, prevForEvent) > 0) {
          recordEventWatermark(sub.seenByEvent, wm);
        }
        if (!latest || compareTime(wm, latest) > 0) {
          sub.seen = wm;
          if (sub.gap) sub.gap.before ??= sub.seen;
        }
      }
    }
    for (const entry of sub.entries) entry.dispatch(payload);
  }

  private ensureConnected(): void {
    if (
      this.closed ||
      this.authFailed ||
      this.connected ||
      this.connecting ||
      this.probingAuth ||
      this.reconnectTimer !== null
    ) {
      return;
    }
    this.openSocket();
  }

  private openSocket(): void {
    if (this.closed || this.authFailed || this.connecting || this.connected) {
      return;
    }
    this.connecting = true;
    this.welcomed = false;
    this.replayingValue = false;

    let socket: WebSocketLike;
    try {
      socket = this.wsFactory(this.wsUrl, this.authHeaders());
    } catch (err) {
      this.connecting = false;
      const msg = err instanceof Error ? err.message : String(err);
      this.reportHubLinkDown(`Hub WebSocket connect failed: ${msg}`, "websocket");
      this.scheduleReconnect();
      return;
    }

    this.activeSocket = socket;
    let socketEnded = false;

    const dropSocket = (reason: string): void => {
      if (socketEnded || this.activeSocket !== socket) return;
      handleDisconnect(reason, false);
      try {
        if (socket.terminate) socket.terminate();
        else socket.close();
      } catch {
        // Already detached. A late error/close must not affect the next socket.
      }
    };

    // Ping/Pong cannot detect a stalled upgrade, missing welcome, or a Hub
    // that pongs but never finishes replay. Bound inactivity, not replay size.
    const progressTimer = setTimeout(() => {
      dropSocket(this.welcomed ? "Hub replay stalled" : "Hub WebSocket handshake timed out");
    }, HUB_PING_INTERVAL_MS);
    progressTimer.unref?.();
    const keepalive = attachWebSocketKeepalive(socket, {
      pingIntervalMs: this.pingIntervalMs,
      pongTimeoutMs: this.pongTimeoutMs,
      onTimeout: (err) => dropSocket(err.message),
    });
    this.disposeSocketTimers = () => {
      clearTimeout(progressTimer);
      keepalive.dispose();
    };

    const handleDisconnect = (reason: string, probeAuth = true): void => {
      if (socketEnded || this.activeSocket !== socket) {
        return;
      }
      socketEnded = true;
      const welcomedOnThisSocket = this.welcomed;
      this.disposeSocketTimers?.();
      this.disposeSocketTimers = null;
      this.activeSocket = null;
      this.connecting = false;
      this.connected = false;
      this.welcomed = false;
      this.replayingValue = false;

      if (this.closed || this.authFailed || this.subscribers.size === 0) {
        return;
      }
      if (!welcomedOnThisSocket && probeAuth) {
        void this.probeAuthAfterPreWelcomeDisconnect(reason);
        return;
      }
      this.reportHubLinkDown(reason, "websocket");
      this.scheduleReconnect();
    };

    const onOpen = (): void => {
      if (socketEnded || this.activeSocket !== socket) {
        return;
      }
      this.connecting = false;
      this.connected = true;
      keepalive.start();
    };

    const onMessage = (event: unknown): void => {
      if (socketEnded || this.activeSocket !== socket) {
        return;
      }
      const rawText = parseRawMessageText(event);
      if (rawText === null) {
        return;
      }
      let json: unknown;
      try {
        json = JSON.parse(rawText);
      } catch {
        return;
      }
      const parsed = HubServerFrameSchema.safeParse(json);
      if (!parsed.success) {
        return;
      }
      const frame = parsed.data;
      if (frame.type === "welcome" ? this.welcomed : !this.welcomed) return;
      const waitingForProgress = !this.welcomed || this.replayingValue;
      this.handleServerFrame(frame);
      if (!waitingForProgress) return;
      if (!this.replayingValue) {
        clearTimeout(progressTimer);
      } else if (frame.type === "welcome" || frame.type === "replay_start" || frame.type === "event") {
        progressTimer.refresh();
      }
    };

    const onError = (event: unknown): void => {
      if (socketEnded || this.closed || this.activeSocket !== socket) {
        return;
      }
      const errObj = (event as { readonly error?: unknown; readonly message?: unknown } | null);
      const rawMsg =
        errObj?.error instanceof Error
          ? errObj.error.message
          : typeof errObj?.message === "string"
            ? errObj.message
            : "Hub WebSocket error";
      if (/\b401\b/.test(rawMsg)) {
        this.reportHubAuthFailure(`Hub WSS rejected (401): ${rawMsg}`);
      } else if (!this.welcomed && !this.authFailed) {
        // undici.WebSocket omits HTTP 401 status on upgrade errors; defer to the close-path health probe.
        return;
      } else if (!this.authFailed) {
        dropSocket(rawMsg);
      }
    };

    const onClose = (event: unknown): void => {
      const code = (event as { readonly code?: unknown } | null)?.code;
      const reason = (event as { readonly reason?: unknown } | null)?.reason;
      const detail =
        typeof code === "number"
          ? `Hub WebSocket closed (${code}${typeof reason === "string" && reason ? `: ${reason}` : ""})`
          : "Hub WebSocket closed";
      handleDisconnect(detail);
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("message", onMessage);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
  }

  private async probeAuthAfterPreWelcomeDisconnect(reason: string): Promise<void> {
    if (this.closed || this.authFailed) {
      return;
    }
    this.probingAuth = true;
    try {
      await this.fetchHubHealth();
    } catch {
      // A 401 was handled by fetchHubJson. Other failures use the normal WSS backoff.
    } finally {
      this.probingAuth = false;
    }
    if (this.closed || this.authFailed || this.subscribers.size === 0) return;
    this.reportHubLinkDown(reason, "websocket");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.authFailed || this.reconnectTimer !== null || this.subscribers.size === 0) {
      return;
    }
    this.connectAttempt += 1;
    // A local SSH forward can be listening again well before the next 15s
    // backoff. Probe it promptly for one watchdog window, then back off fully.
    const now = this.now();
    this.reconnectStartedTs ??= now;
    const fastRetry = this.isLocalHub && now - this.reconnectStartedTs < LOCAL_TUNNEL_RETRY_WINDOW_MS;
    const delayMs = Math.min(
      this.reconnectMaxMs,
      fastRetry ? Math.max(this.reconnectBaseMs, LOCAL_TUNNEL_RETRY_CAP_MS) : Infinity,
      this.reconnectBaseMs * 2 ** Math.min(this.connectAttempt - 1, 8),
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private sendFrame(frame: HubClientFrame): void {
    if (!this.activeSocket || typeof this.activeSocket.send !== "function") {
      return;
    }
    if (this.activeSocket.readyState !== undefined && this.activeSocket.readyState !== 1) {
      return;
    }
    try {
      this.activeSocket.send(JSON.stringify(frame));
    } catch {
      // Close handler manages reconnect cleanly.
    }
  }

  private handleServerFrame(frame: HubServerFrame): void {
    switch (frame.type) {
      case "welcome": {
        this.welcomed = true;
        const channels = [...this.subscribers.keys()];

        if (this.hubBootIdValue === null || channels.length === 0) {
          this.hubBootIdValue = frame.hubBootId;
          this.lastSeqValue = frame.headSeq;
          if (channels.length > 0) {
            this.sendFrame({ type: "subscribe", channels });
          }
          this.resolveHubLinkRecovered();
          return;
        }

        this.replayingValue = true;
        this.sendFrame({
          type: "resume",
          hubBootId: this.hubBootIdValue,
          lastSeq: this.lastSeqValue,
          channels,
        });
        return;
      }

      case "replay_start": {
        this.replayingValue = true;
        this.hubBootIdValue = frame.hubBootId;
        this.prepareBackfills(frame.backfillChannels ?? []);
        return;
      }

      case "event": {
        if (frame.replayable !== false) {
          if (frame.seq <= this.lastSeqValue) {
            return;
          }
          this.lastSeqValue = frame.seq;
        }
        const sub = this.subscribers.get(frame.channel);
        if (sub) this.receive(sub, frame.payload);
        return;
      }

      case "replay_complete": {
        if (!this.replayingValue || this.hubBootIdValue !== frame.hubBootId) return;
        this.replayingValue = false;
        this.lastSeqValue = Math.max(this.lastSeqValue, frame.headSeq);
        this.finishReplay();
        return;
      }

      case "resume_reset": {
        const channels = [...this.subscribers.keys()];
        this.replayingValue = false;
        this.hubBootIdValue = frame.hubBootId;
        this.lastSeqValue = frame.headSeq;
        this.prepareBackfills(channels);
        if (channels.length > 0) {
          this.sendFrame({ type: "subscribe", channels });
        }
        this.onResumeReset?.({
          reason: frame.reason,
          hubBootId: frame.hubBootId,
          headSeq: frame.headSeq,
          channels,
        });
        this.finishReplay();
        return;
      }

      case "health": {
        this.applyVenueHealthMap(frame.venues);
        return;
      }

      case "error": {
        this.health.reportAnomaly({
          code: `HUB_PROTOCOL_${frame.code}`,
          category: "network",
          severity: "warn",
          sourceLayer: "data-foundation",
          streamKey: HUB_LINK_STREAM_KEY,
          message: frame.message,
          ts: this.now(),
        });
        return;
      }
    }
  }

  private prepareBackfills(channels: readonly string[]): void {
    const requested = new Set(channels);
    for (const [channel, sub] of this.subscribers) {
      if (!requested.has(channel) && !sub.pending && !sub.gap) continue;
      sub.pending?.controller.abort();
      sub.pending = { controller: new AbortController(), buffered: sub.pending?.buffered ?? [] };
    }
  }

  private finishReplay(): void {
    // Link availability and per-channel data integrity have different lifetimes.
    this.resolveHubLinkRecovered();
    for (const sub of this.subscribers.values()) {
      if (sub.pending) void this.backfill(sub, sub.pending);
    }
  }

  private async backfill(sub: ChannelSubscription, pending: PendingBackfill): Promise<void> {
    const { parsed, entries } = sub;
    const { signal } = pending.controller;
    const entry = entries.values().next().value!;
    const sinceTs = sub.gap?.sinceTs ?? sub.seen?.tsEvent ?? Math.max(0, this.now() - DEFAULT_RESET_BACKFILL_LOOKBACK_MS);
    const history: HubReplayPayload[] = [];
    try {
      if (parsed.kind === "tickers") {
        const snapshots = await this.fetchMarketTickerSnapshots(parsed.venue, signal);
        if (snapshots.length) history.push(snapshots);
      } else if (parsed.kind === "bars" && entries.size === 1 && entry.onReplayGap) {
        // The Data Foundation channel already merges, persists and retries gaps.
        const last = await entry.onReplayGap(sinceTs);
        if (signal.aborted) return;
        if (last) {
          const lastWm = toBarEventWatermark(last);
          const prevForEvent = sub.seenByEvent.get(lastWm.tsEvent);
          if (!prevForEvent || compareSameEventVersion(lastWm, prevForEvent) > 0) {
            recordEventWatermark(sub.seenByEvent, lastWm);
          }
          if (!sub.seen || compareTime(lastWm, sub.seen) > 0) {
            sub.seen = lastWm;
          }
        }
      } else if (parsed.kind === "bars") {
        const result = await this.fetchHistoricalBarsWithMeta(entry.instrument!, parsed.timeframe, {
          sinceTs, strictSince: true, signal,
        });
        if (result.degraded) throw new Error("Hub returned partial bar history");
        for (const bar of result.bars) history.push(barToTick(bar));
      } else {
        const result = await this.loadDerivatives(entry.instrument!, [parsed.derivativeKind], { sinceTs, signal });
        if (result.degraded) throw new Error("Hub returned partial derivative history");
        for (const row of result.derivatives) {
          if (row.tsEvent >= sinceTs) history.push(row);
        }
      }
      if (signal.aborted) return;
      // Replay and HTTP can overlap. Keep earlier recovered rows ahead of live
      // data, retaining same-event corrections with a later availability time.
      if (parsed.kind !== "tickers") {
        for (const payload of pending.buffered) history.push(payload);
        pending.buffered.length = 0;
        history.sort((a, b) =>
          "tsEvent" in a && "tsEvent" in b
            ? compareTime(toEventWatermark(a), toEventWatermark(b))
            : 0,
        );
      }
      this.resolveGap(sub, "history_recovered");
      for (const payload of history) {
        this.dispatch(sub, payload, true);
      }
    } catch (error) {
      if (signal.aborted) return;
      // Tickers are ephemeral snapshots. The next live batch replaces them.
      if (parsed.kind === "tickers") return;
      sub.gap ??= { sinceTs, after: sub.seen };
      this.health.reportAnomaly({
        code: "HUB_BACKFILL_FAILED", category: "data_integrity", severity: "error",
        sourceLayer: "data-foundation", streamKey: parsed.channel, venue: parsed.venue,
        instrumentId: parsed.instrumentId,
        message: error instanceof Error ? error.message : String(error), ts: this.now(),
      });
    } finally {
      if (sub.pending === pending && !signal.aborted) {
        sub.pending = undefined;
        for (const live of pending.buffered) this.dispatch(sub, live, true);
      }
    }
  }

  private resolveGap(sub: ChannelSubscription, reason: string): void {
    const { parsed } = sub;
    if (!sub.gap || parsed.kind === "tickers") return;
    sub.gap = undefined;
    this.health.resolveAnomaly({
      code: "HUB_BACKFILL_FAILED", streamKey: parsed.channel, venue: parsed.venue,
      instrumentId: parsed.instrumentId,
      immediate: true, reason, ts: this.now(),
    });
  }

  private reportHubLinkDown(message: string, source: "http" | "websocket"): void {
    // Retries belong to the same outage. An HTTP probe cannot supersede a
    // WebSocket failure, and a second attempt must not bypass jitter suppression.
    if (this.closed || this.authFailed || this.linkFailure === "websocket") return;
    this.linkFailure = source;
    this.health.reportAnomaly({
      code: "HUB_CONNECTION_LOST",
      category: "network",
      severity: source === "websocket" ? "error" : "warn",
      sourceLayer: "data-foundation",
      streamKey: HUB_LINK_STREAM_KEY,
      message,
      ts: this.now(),
      transient: true,
    });
  }

  private reportHubAuthFailure(message: string): void {
    if (this.closed || this.authFailed) return;
    this.authFailed = true;
    this.endLinkFailure("hub_auth_failed");
    this.health.reportAnomaly({
      code: "HUB_AUTH_FAILED",
      category: "network",
      severity: "critical",
      sourceLayer: "data-foundation",
      streamKey: HUB_LINK_STREAM_KEY,
      message,
      ts: this.now(),
      transient: false,
    });
  }

  private endLinkFailure(reason: string): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connectAttempt = 0;
    this.reconnectStartedTs = undefined;
    if (this.linkFailure) {
      this.linkFailure = null;
      this.health.resolveAnomaly({
        code: "HUB_CONNECTION_LOST",
        streamKey: HUB_LINK_STREAM_KEY,
        immediate: true,
        reason,
        ts: this.now(),
      });
    }
  }

  private resolveHubLinkRecovered(): void {
    if (this.closed || this.authFailed) return;
    this.endLinkFailure("hub_reconnected");
    this.health.recordComponentCheck({
      componentId: HUB_LINK_STREAM_KEY,
      sourceLayer: "data-foundation",
      status: "pass",
      streamKey: HUB_LINK_STREAM_KEY,
      checkedTs: this.now(),
    });
  }

  private applyVenueHealthMap(rawVenues: Record<string, unknown>): void {
    const nowTs = this.now();
    for (const [key, rawValue] of Object.entries(rawVenues)) {
      const parsed = HubVenueHealthSchema.safeParse(rawValue);
      if (!parsed.success) {
        continue;
      }
      const venueState = parsed.data;
      const venue = (venueState.venue || key).trim().toLowerCase();
      const streamKey = `${HUB_VENUE_STREAM_PREFIX}${venue}`;
      this.venueHealthCache.set(venue, venueState);
      for (const channel of venueState.unsupportedChannels ?? []) {
        if (parseHubChannel(channel)?.venue !== venue) continue;
        for (const entry of this.subscribers.get(channel)?.entries ?? []) {
          entry.unsupported?.(venueState.unsupportedChannels!);
        }
      }

      if (venueState.status === "healthy") {
        this.health.resolveAnomaly({
          code: "HUB_VENUE_DEGRADED",
          venue,
          streamKey,
          immediate: true,
          reason: "hub_venue_healthy",
          ts: nowTs,
        });
        this.health.recordComponentCheck({
          componentId: streamKey,
          sourceLayer: "data-foundation",
          status: "pass",
          venue,
          streamKey,
          checkedTs: nowTs,
        });
      } else {
        this.health.reportAnomaly({
          code: "HUB_VENUE_DEGRADED",
          category: "network",
          severity: venueState.status === "unhealthy" ? "error" : "warn",
          sourceLayer: "data-foundation",
          venue,
          streamKey,
          message:
            venueState.degradedNotice ?? `Hub upstream venue '${venue}' is ${venueState.status}`,
          ts: nowTs,
          transient: false,
        });
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    this.endLinkFailure("feed_closed");
    if (this.httpCooldown) {
      this.health.resolveAnomaly({
        code: "HUB_RATE_LIMITED", streamKey: HUB_HTTP_STREAM_KEY, immediate: true,
        reason: "feed_closed", ts: this.now(),
      });
    }
    this.lifetime.abort();
    this.disposeSocketTimers?.();
    this.disposeSocketTimers = null;
    const socket = this.activeSocket;
    this.activeSocket = null;
    this.connected = false;
    this.connecting = false;
    this.welcomed = false;
    this.replayingValue = false;

    if (socket) {
      try {
        // A normal shutdown should immediately retire dynamic Hub subscriptions.
        socket.close(1000);
      } catch {
        // Ignore close errors.
      }
    }

    for (const sub of this.subscribers.values()) this.retireSubscription(sub);
    this.subscribers.clear();
  }
}
