import diagnosticsChannel from "node:diagnostics_channel";
import { createRequire } from "node:module";
import { UnsupportedDerivativeChannelError } from "./health-probes.js";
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
  type HubResumeResetReason,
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
  runWithRequestTimeout,
} from "./proxy-support.js";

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

interface UndiciModuleLike {
  readonly WebSocket?: new (
    url: string,
    opts?: { readonly headers?: Readonly<Record<string, string>> },
  ) => WebSocketLike;
  readonly ping?: (ws: object, payload?: Buffer) => void;
}

let cachedUndiciMod: UndiciModuleLike | null | undefined;

function loadCcxtUndici(): UndiciModuleLike | null {
  if (cachedUndiciMod !== undefined) {
    return cachedUndiciMod;
  }
  try {
    const req = createRequire(import.meta.url);
    const ccxtEntry = req.resolve("ccxt");
    const ccxtReq = createRequire(ccxtEntry);
    cachedUndiciMod = ccxtReq("undici") as UndiciModuleLike;
  } catch {
    cachedUndiciMod = null;
  }
  return cachedUndiciMod;
}

const undiciPongHandlers = new Map<object, () => void>();
let undiciPongSubscribed = false;

function handleUndiciPong(message: unknown): void {
  const ws = (message as { readonly websocket?: object } | null)?.websocket;
  if (ws) {
    undiciPongHandlers.get(ws)?.();
  }
}

function registerUndiciPong(socket: object, handler: () => void): () => void {
  undiciPongHandlers.set(socket, handler);
  if (!undiciPongSubscribed) {
    diagnosticsChannel.subscribe("undici:websocket:pong", handleUndiciPong);
    undiciPongSubscribed = true;
  }
  return () => {
    undiciPongHandlers.delete(socket);
    if (undiciPongHandlers.size === 0 && undiciPongSubscribed) {
      diagnosticsChannel.unsubscribe("undici:websocket:pong", handleUndiciPong);
      undiciPongSubscribed = false;
    }
  };
}

function attachKeepaliveToHubSocket(
  socket: WebSocketLike,
  options: {
    readonly pingIntervalMs: number;
    readonly pongTimeoutMs: number;
    readonly onTimeout: (err: Error) => void;
  },
): { start(): void; dispose(): void } {
  if (typeof socket.ping === "function") {
    return attachWebSocketKeepalive(socket, options);
  }
  const undiciMod = loadCcxtUndici();
  if (typeof undiciMod?.ping !== "function") {
    return { start: () => {}, dispose: () => {} };
  }
  if (options.pingIntervalMs <= 0 || options.pongTimeoutMs <= 0) {
    return { start: () => {}, dispose: () => {} };
  }

  let started = false;
  let disposed = false;
  let awaitingPong = false;
  let pingSeq = 0;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let detachPong: (() => void) | null = null;

  const clearTimers = (): void => {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (pongTimer !== null) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    awaitingPong = false;
    clearTimers();
    const cleanup = detachPong;
    detachPong = null;
    cleanup?.();
  };

  const start = (): void => {
    if (started || disposed) {
      return;
    }
    started = true;
    detachPong = registerUndiciPong(socket, () => {
      if (disposed) {
        return;
      }
      if (pongTimer !== null) {
        clearTimeout(pongTimer);
        pongTimer = null;
      }
      awaitingPong = false;
    });
    pingTimer = setInterval(() => {
      if (disposed || awaitingPong) {
        return;
      }
      if (socket.readyState !== undefined && socket.readyState !== 1) {
        return;
      }
      pingSeq += 1;
      awaitingPong = true;
      pongTimer = setTimeout(() => {
        if (disposed || !awaitingPong) {
          return;
        }
        awaitingPong = false;
        const err = new Error(`Hub WebSocket pong timeout after ${options.pongTimeoutMs}ms`);
        dispose();
        options.onTimeout(err);
      }, options.pongTimeoutMs);
      pongTimer.unref?.();
      try {
        undiciMod.ping!(socket, Buffer.from(`hub-hb-${pingSeq}`));
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        dispose();
        options.onTimeout(err);
      }
    }, options.pingIntervalMs);
    pingTimer.unref?.();
  };

  return { start, dispose };
}

function defaultWsFactory(url: string, headers: Readonly<Record<string, string>>): WebSocketLike {
  const undiciMod = loadCcxtUndici();
  if (undiciMod?.WebSocket) {
    return new undiciMod.WebSocket(url, { headers });
  }
  if (Object.keys(headers).length > 0) {
    throw new Error(
      "Cannot send authenticated WebSocket headers: undici WebSocket constructor is unavailable",
    );
  }
  return new WebSocket(url) as unknown as WebSocketLike;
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

interface ChannelDispatchEntry {
  readonly dispatch: (frame: Extract<HubServerFrame, { type: "event" }>) => void;
  readonly unsupported?: (channels: readonly string[]) => void;
  readonly close: () => void;
}

function parseTickPayload(
  raw: unknown,
  expectedInstrumentId: string,
  expectedTimeframe: Timeframe,
): MarketTickEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const barParsed = BarRecordSchema.safeParse(obj.bar);
  if (!barParsed.success) {
    return null;
  }
  const bar = barParsed.data;
  if (bar.instrumentId !== expectedInstrumentId || bar.timeframe !== expectedTimeframe) {
    return null;
  }
  const tsEvent =
    typeof obj.tsEvent === "number" && Number.isSafeInteger(obj.tsEvent) && obj.tsEvent >= 0
      ? obj.tsEvent
      : bar.tsEvent;
  const tsAvailable =
    typeof obj.tsAvailable === "number" &&
    Number.isSafeInteger(obj.tsAvailable) &&
    obj.tsAvailable >= 0
      ? obj.tsAvailable
      : bar.tsAvailable;
  const isBarClosed = typeof obj.isBarClosed === "boolean" ? obj.isBarClosed : bar.isClosed;
  return {
    instrumentId: expectedInstrumentId,
    timeframe: expectedTimeframe,
    tsEvent,
    tsAvailable,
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

function isHubAuthErrorStatus(status: number): boolean {
  return status === 401;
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

  private readonly subscribers = new Map<string, Set<ChannelDispatchEntry>>();
  private readonly knownInstruments = new Map<string, Instrument>();
  private readonly lastBarSeenByChannel = new Map<
    string,
    { tsEvent: number; tsAvailable: number }
  >();
  private readonly lastDerivSeenByChannel = new Map<
    string,
    { tsEvent: number; tsAvailable: number }
  >();
  private readonly activeBackfills = new Set<string>();
  private readonly resetPendingLiveFrames = new Map<
    string,
    Extract<HubServerFrame, { type: "event" }>[]
  >();
  private readonly venueHealthCache = new Map<string, HubVenueHealth>();

  private activeSocket: WebSocketLike | null = null;
  private disposeSocketTimers: (() => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private authProbeController: AbortController | null = null;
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
    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(new Error(`Hub HTTP request timed out after ${this.restTimeoutMs}ms`));
    }, this.restTimeoutMs);
    timer.unref?.();

    const onCallerAbort = (): void => {
      timeoutController.abort(signal?.reason);
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw signal.reason ?? new Error("Hub HTTP request aborted");
      }
      signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    try {
      const response = await this.fetchImpl(`${this.httpBaseUrl}${pathAndQuery}`, {
        method: "GET",
        headers: this.authHeaders(),
        signal: timeoutController.signal,
      });
      if (!response.ok) {
        const bodyText = response.text ? await response.text() : "";
        const { code, message } = parseErrorBody(bodyText);
        if (isHubAuthErrorStatus(response.status)) {
          this.reportHubAuthFailure(`Hub HTTP 401: ${message}`);
        } else if (isUpstreamVenueErrorStatus(response.status, code)) {
          if (pathAndQuery !== HUB_API_PATHS.health) {
            void this.fetchHubHealth().catch(() => {});
          }
        } else if (response.status >= 500) {
          this.reportHubLinkDown(`Hub HTTP ${response.status}: ${message}`, "http");
        }
        throw new Error(`Hub HTTP ${response.status} on ${pathAndQuery}: ${message}`);
      }
      if (
        this.linkFailure === "http" &&
        !this.authFailed &&
        (this.subscribers.size === 0 || (this.connected && this.welcomed))
      ) {
        this.resolveHubLinkRecovered();
      }
      return (await response.json()) as T;
    } catch (err) {
      if (!signal?.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/^Hub HTTP (?:4\d\d|5\d\d)\b/.test(msg)) {
          this.reportHubLinkDown(`Hub HTTP unreachable: ${msg}`, "http");
        }
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  async fetchHubHealth(signal?: AbortSignal): Promise<HubHealthResponse> {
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
        this.knownInstruments.set(parsed.data.instrumentId, parsed.data);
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
    this.knownInstruments.set(instrument.instrumentId, instrument);
    const qs = new URLSearchParams({
      instrumentId: instrument.instrumentId,
      timeframe,
    });
    if (options?.sinceTs !== undefined) {
      qs.set("sinceTs", String(options.sinceTs));
    }
    if (options?.untilTs !== undefined) {
      qs.set("untilTs", String(options.untilTs));
    }
    if (options?.limit !== undefined) {
      qs.set("limit", String(options.limit));
    }
    const res = await this.fetchHubJson<HubBarsResponse>(
      `${HUB_API_PATHS.bars}?${qs.toString()}`,
      options?.signal,
    );
    const bars: BarRecord[] = [];
    for (const item of res.bars ?? []) {
      const parsed = BarRecordSchema.safeParse(item);
      if (parsed.success && parsed.data.instrumentId === instrument.instrumentId) {
        bars.push(parsed.data);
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
    this.knownInstruments.set(instrument.instrumentId, instrument);
    const qs = new URLSearchParams({
      instrumentId: instrument.instrumentId,
    });
    if (kinds.length > 0) {
      qs.set("kinds", kinds.join(","));
    }
    if (options?.sinceTs !== undefined) {
      qs.set("sinceTs", String(options.sinceTs));
    }
    if (options?.untilTs !== undefined) {
      qs.set("untilTs", String(options.untilTs));
    }
    if (options?.limit !== undefined) {
      qs.set("limit", String(options.limit));
    }
    if (options?.granularity !== undefined) {
      qs.set("granularity", options.granularity);
    }
    const res = await this.fetchHubJson<HubDerivativesResponse>(
      `${HUB_API_PATHS.derivatives}?${qs.toString()}`,
      options?.signal,
    );
    const out: DerivativeRecord[] = [];
    for (const item of res.derivatives ?? []) {
      const parsed = DerivativeRecordSchema.safeParse(item);
      if (parsed.success && parsed.data.instrumentId === instrument.instrumentId) {
        out.push(parsed.data);
      }
    }
    return out;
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
      this.activeBackfills.has(formatBarChannel(instrument.instrumentId, timeframe));
  }

  streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
    _callbacks?: BarStreamCallbacks,
  ): AsyncIterable<MarketTickEvent> {
    this.knownInstruments.set(instrument.instrumentId, instrument);
    const channel = formatBarChannel(instrument.instrumentId, timeframe);
    const queue = new AsyncPushQueue<MarketTickEvent>();

    const entry: ChannelDispatchEntry = {
      dispatch: (frame) => {
        const tick = parseTickPayload(frame.payload, instrument.instrumentId, timeframe);
        if (!tick) {
          return;
        }
        if (tick.isBarClosed && tick.bar.isClosed) {
          this.recordBarSeen(channel, tick.tsEvent, tick.tsAvailable);
        }
        queue.push(tick);
      },
      close: () => queue.close(),
    };

    return this.subscribeChannelIterable(channel, entry, queue, signal);
  }

  streamDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord> {
    this.knownInstruments.set(instrument.instrumentId, instrument);
    const queue = new AsyncPushQueue<DerivativeRecord>();
    const entries: Array<{ readonly channel: string; readonly entry: ChannelDispatchEntry }> = [];
    const uniqueKinds = [...new Set(kinds)];

    for (const kind of uniqueKinds) {
      const channel = formatDerivativeChannel(instrument.instrumentId, kind);
      const entry: ChannelDispatchEntry = {
        unsupported: (channels) => {
          if (entries.every((item) => channels.includes(item.channel))) {
            queue.close(new UnsupportedDerivativeChannelError(`Hub does not support ${channel}`));
          }
        },
        dispatch: (frame) => {
          const parsed = DerivativeRecordSchema.safeParse(frame.payload);
          if (!parsed.success || parsed.data.instrumentId !== instrument.instrumentId) {
            return;
          }
          this.recordDerivSeen(channel, parsed.data.tsEvent, parsed.data.tsAvailable);
          queue.push(parsed.data);
        },
        close: () => queue.close(),
      };
      entries.push({ channel, entry });
    }

    return this.subscribeMultipleIterable(entries, queue, signal);
  }

  streamMarketTickers(
    venue: string,
    signal?: AbortSignal,
  ): AsyncIterable<readonly MarketTickerSnapshot[]> {
    const venueLower = venue.trim().toLowerCase();
    const channel = formatTickersChannel(venueLower);
    const queue = new AsyncPushQueue<readonly MarketTickerSnapshot[]>();

    const entry: ChannelDispatchEntry = {
      dispatch: (frame) => {
        const snapshots = parseTickersPayload(frame.payload, venueLower);
        if (snapshots.length > 0) {
          queue.push(snapshots);
        }
      },
      close: () => queue.close(),
    };

    return this.subscribeChannelIterable(channel, entry, queue, signal);
  }

  private async *subscribeChannelIterable<T>(
    channel: string,
    entry: ChannelDispatchEntry,
    queue: AsyncPushQueue<T>,
    signal?: AbortSignal,
  ): AsyncGenerator<T> {
    if (this.closed || signal?.aborted) {
      return;
    }
    this.addSubscriber(channel, entry);
    try {
      yield* queue.iterate(signal);
    } finally {
      this.removeSubscriber(channel, entry);
    }
  }

  private async *subscribeMultipleIterable<T>(
    entries: readonly { readonly channel: string; readonly entry: ChannelDispatchEntry }[],
    queue: AsyncPushQueue<T>,
    signal?: AbortSignal,
  ): AsyncGenerator<T> {
    if (this.closed || signal?.aborted || entries.length === 0) {
      return;
    }
    for (const item of entries) {
      this.addSubscriber(item.channel, item.entry);
    }
    try {
      yield* queue.iterate(signal);
    } finally {
      for (const item of entries) {
        this.removeSubscriber(item.channel, item.entry);
      }
    }
  }

  private addSubscriber(channel: string, entry: ChannelDispatchEntry): void {
    let set = this.subscribers.get(channel);
    const isNewChannel = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.subscribers.set(channel, set);
    }
    set.add(entry);
    if (!isNewChannel && entry.unsupported) {
      const venue = parseHubChannel(channel)?.venue;
      const unsupported = venue && this.venueHealthCache.get(venue)?.unsupportedChannels;
      if (unsupported && unsupported.includes(channel)) entry.unsupported(unsupported);
    }

    if (isNewChannel && this.welcomed && this.connected) {
      this.sendFrame({ type: "subscribe", channels: [channel] });
    }
    this.ensureConnected();
  }

  private removeSubscriber(channel: string, entry: ChannelDispatchEntry): void {
    const set = this.subscribers.get(channel);
    if (!set) {
      return;
    }
    set.delete(entry);
    if (set.size === 0) {
      this.subscribers.delete(channel);
      this.resetPendingLiveFrames.delete(channel);
      if (this.welcomed && this.connected && !this.closed) {
        this.sendFrame({ type: "unsubscribe", channels: [channel] });
      }
      if (this.subscribers.size === 0 && this.linkFailure === "websocket") {
        this.endLinkFailure("no_active_subscriptions");
      }
    }
  }

  private recordBarSeen(channel: string, tsEvent: number, tsAvailable: number): void {
    const prev = this.lastBarSeenByChannel.get(channel);
    if (
      !prev ||
      tsEvent > prev.tsEvent ||
      (tsEvent === prev.tsEvent && tsAvailable > prev.tsAvailable)
    ) {
      this.lastBarSeenByChannel.set(channel, { tsEvent, tsAvailable });
    }
  }

  private recordDerivSeen(channel: string, tsEvent: number, tsAvailable: number): void {
    const prev = this.lastDerivSeenByChannel.get(channel);
    if (
      !prev ||
      tsEvent > prev.tsEvent ||
      (tsEvent === prev.tsEvent && tsAvailable > prev.tsAvailable)
    ) {
      this.lastDerivSeenByChannel.set(channel, { tsEvent, tsAvailable });
    }
  }

  private ensureConnected(): void {
    if (
      this.closed ||
      this.authFailed ||
      this.connected ||
      this.connecting ||
      this.authProbeController !== null ||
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
    const keepalive = attachKeepaliveToHubSocket(socket, {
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
    this.authProbeController?.abort();
    const controller = new AbortController();
    this.authProbeController = controller;
    let detectedAuthFailure = false;
    try {
      const response = await runWithRequestTimeout(this.restTimeoutMs, controller.signal, (signal) =>
        this.fetchImpl(`${this.httpBaseUrl}${HUB_API_PATHS.health}`, {
          method: "GET",
          headers: this.authHeaders(),
          signal,
        }),
      );
      if (response.status === 401) {
        detectedAuthFailure = true;
      }
    } catch {
      // Network/timeout error during probe falls back to normal link-down reconnect handling.
    } finally {
      if (this.authProbeController === controller) {
        this.authProbeController = null;
      }
    }

    if (this.closed || this.authFailed || this.subscribers.size === 0) {
      return;
    }
    if (detectedAuthFailure) {
      this.reportHubAuthFailure(`Hub WSS rejected (401 via health probe): ${reason}`);
      return;
    }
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
        return;
      }

      case "event": {
        if (frame.replayable !== false) {
          if (frame.seq <= this.lastSeqValue) {
            return;
          }
          this.lastSeqValue = frame.seq;
        }
        const entries = this.subscribers.get(frame.channel);
        if (!entries || entries.size === 0) {
          return;
        }
        const pendingBuffer = this.resetPendingLiveFrames.get(frame.channel);
        if (pendingBuffer) {
          pendingBuffer.push(frame);
          return;
        }
        for (const entry of [...entries]) {
          entry.dispatch(frame);
        }
        return;
      }

      case "replay_complete": {
        if (!this.replayingValue || this.hubBootIdValue !== frame.hubBootId) return;
        this.replayingValue = false;
        this.lastSeqValue = Math.max(this.lastSeqValue, frame.headSeq);
        this.resolveHubLinkRecovered();
        return;
      }

      case "resume_reset": {
        const channels = [...this.subscribers.keys()];
        this.replayingValue = false;
        this.hubBootIdValue = frame.hubBootId;
        this.lastSeqValue = frame.headSeq;
        for (const ch of channels) {
          if (!this.resetPendingLiveFrames.has(ch)) {
            this.resetPendingLiveFrames.set(ch, []);
          }
        }
        if (channels.length > 0) {
          this.sendFrame({ type: "subscribe", channels });
        }
        this.onResumeReset?.({
          reason: frame.reason,
          hubBootId: frame.hubBootId,
          headSeq: frame.headSeq,
          channels,
        });
        const socket = this.activeSocket;
        void this.backfillChannelsAfterReset(channels).then(() => {
          if (socket === this.activeSocket) this.resolveHubLinkRecovered();
        });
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

  private async backfillChannelsAfterReset(channels: readonly string[]): Promise<void> {
    const tasks = channels.map((channel) => this.backfillSingleChannel(channel));
    await Promise.allSettled(tasks);
  }

  private async backfillSingleChannel(channel: string): Promise<void> {
    if (this.closed || this.activeBackfills.has(channel)) {
      return;
    }
    const parsed = parseHubChannel(channel);
    if (!parsed) {
      this.resetPendingLiveFrames.delete(channel);
      return;
    }
    this.activeBackfills.add(channel);
    try {
      if (parsed.kind === "bars") {
        let inst = this.knownInstruments.get(parsed.instrumentId);
        if (!inst) {
          const discovered = await this.discoverInstruments(parsed.venue);
          inst = discovered.find((item) => item.instrumentId === parsed.instrumentId);
        }
        if (!inst || this.closed) {
          return;
        }
        const initialPrev = this.lastBarSeenByChannel.get(channel);
        const sinceTs = initialPrev
          ? initialPrev.tsEvent
          : Math.max(0, this.now() - DEFAULT_RESET_BACKFILL_LOOKBACK_MS);
        const res = await this.fetchHistoricalBarsWithMeta(inst, parsed.timeframe, {
          sinceTs,
          strictSince: true,
        });
        const entries = this.subscribers.get(channel);
        if (!entries || entries.size === 0 || this.closed) {
          return;
        }
        const ordered = [...res.bars].sort(
          (a, b) => a.tsEvent - b.tsEvent || a.tsAvailable - b.tsAvailable,
        );
        for (const bar of ordered) {
          const prev = this.lastBarSeenByChannel.get(channel);
          if (
            prev &&
            (bar.tsEvent < prev.tsEvent ||
              (bar.tsEvent === prev.tsEvent && bar.tsAvailable <= prev.tsAvailable))
          ) {
            continue;
          }
          const tick: MarketTickEvent = {
            instrumentId: bar.instrumentId,
            timeframe: bar.timeframe,
            tsEvent: bar.tsEvent,
            tsAvailable: bar.tsAvailable,
            bar,
            isBarClosed: bar.isClosed,
          };
          if (bar.isClosed) {
            this.recordBarSeen(channel, bar.tsEvent, bar.tsAvailable);
          }
          const synthFrame: Extract<HubServerFrame, { type: "event" }> = {
            type: "event",
            seq: 0,
            channel,
            tsAvailable: bar.tsAvailable,
            payload: tick,
            replayable: false,
          };
          for (const entry of [...entries]) {
            entry.dispatch(synthFrame);
          }
        }
      } else if (parsed.kind === "derivatives") {
        let inst = this.knownInstruments.get(parsed.instrumentId);
        if (!inst) {
          const discovered = await this.discoverInstruments(parsed.venue);
          inst = discovered.find((item) => item.instrumentId === parsed.instrumentId);
        }
        if (!inst || this.closed) {
          return;
        }
        const initialPrev = this.lastDerivSeenByChannel.get(channel);
        const sinceTs = initialPrev
          ? initialPrev.tsEvent
          : Math.max(0, this.now() - DEFAULT_RESET_BACKFILL_LOOKBACK_MS);
        const rows = await this.fetchHistoricalDerivatives(inst, [parsed.derivativeKind], {
          sinceTs,
        });
        const entries = this.subscribers.get(channel);
        if (!entries || entries.size === 0 || this.closed) {
          return;
        }
        const ordered = [...rows].sort(
          (a, b) => a.tsEvent - b.tsEvent || a.tsAvailable - b.tsAvailable,
        );
        for (const row of ordered) {
          const prev = this.lastDerivSeenByChannel.get(channel);
          if (
            prev &&
            (row.tsEvent < prev.tsEvent ||
              (row.tsEvent === prev.tsEvent && row.tsAvailable <= prev.tsAvailable))
          ) {
            continue;
          }
          this.recordDerivSeen(channel, row.tsEvent, row.tsAvailable);
          const synthFrame: Extract<HubServerFrame, { type: "event" }> = {
            type: "event",
            seq: 0,
            channel,
            tsAvailable: row.tsAvailable,
            payload: row,
            replayable: false,
          };
          for (const entry of [...entries]) {
            entry.dispatch(synthFrame);
          }
        }
      } else {
        const snapshots = await this.fetchMarketTickerSnapshots(parsed.venue);
        const entries = this.subscribers.get(channel);
        if (!entries || entries.size === 0 || this.closed || snapshots.length === 0) {
          return;
        }
        const synthFrame: Extract<HubServerFrame, { type: "event" }> = {
          type: "event",
          seq: 0,
          channel,
          tsAvailable: this.now(),
          payload: snapshots,
          replayable: false,
        };
        for (const entry of [...entries]) {
          entry.dispatch(synthFrame);
        }
      }
    } catch {
      // Hub network/5xx and venue-scoped HTTP errors are already reported inside fetchHubJson.
    } finally {
      this.drainResetPendingLiveFrames(channel, parsed);
      this.activeBackfills.delete(channel);
    }
  }

  private drainResetPendingLiveFrames(
    channel: string,
    parsed: NonNullable<ReturnType<typeof parseHubChannel>>,
  ): void {
    const buffered = this.resetPendingLiveFrames.get(channel);
    this.resetPendingLiveFrames.delete(channel);
    if (!buffered || buffered.length === 0 || this.closed) {
      return;
    }
    const entries = this.subscribers.get(channel);
    if (!entries || entries.size === 0) {
      return;
    }
    for (const liveFrame of buffered) {
      if (parsed.kind === "bars") {
        const tick = parseTickPayload(liveFrame.payload, parsed.instrumentId, parsed.timeframe);
        if (!tick) {
          continue;
        }
        const latest = this.lastBarSeenByChannel.get(channel);
        if (latest) {
          if (tick.isBarClosed && tick.bar.isClosed) {
            if (
              tick.tsEvent < latest.tsEvent ||
              (tick.tsEvent === latest.tsEvent && tick.tsAvailable <= latest.tsAvailable)
            ) {
              continue;
            }
          } else if (tick.tsEvent <= latest.tsEvent) {
            continue;
          }
        }
      } else if (parsed.kind === "derivatives") {
        const rec = DerivativeRecordSchema.safeParse(liveFrame.payload);
        if (!rec.success || rec.data.instrumentId !== parsed.instrumentId) {
          continue;
        }
        const latest = this.lastDerivSeenByChannel.get(channel);
        if (
          latest &&
          (rec.data.tsEvent < latest.tsEvent ||
            (rec.data.tsEvent === latest.tsEvent && rec.data.tsAvailable <= latest.tsAvailable))
        ) {
          continue;
        }
      }
      for (const entry of [...entries]) {
        entry.dispatch(liveFrame);
      }
    }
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
        for (const entry of this.subscribers.get(channel) ?? []) {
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

    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.authProbeController) {
      this.authProbeController.abort();
      this.authProbeController = null;
    }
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
        if (typeof socket.terminate === "function") {
          socket.terminate();
        } else {
          socket.close?.();
        }
      } catch {
        // Ignore close errors.
      }
    }

    for (const entries of this.subscribers.values()) {
      for (const entry of entries) {
        entry.close();
      }
    }
    this.subscribers.clear();
    this.resetPendingLiveFrames.clear();
    this.activeBackfills.clear();
    this.lastBarSeenByChannel.clear();
    this.lastDerivSeenByChannel.clear();
    this.knownInstruments.clear();
  }
}
