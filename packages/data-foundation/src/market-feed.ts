import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  TIMEFRAMES,
  assertDecimalStr,
  cmpDec,
  maxDec,
  minDec,
  NOOP_HEALTH_REPORTER,
  type BarRecord,
  type DecimalStr,
  type DerivativeKind,
  type DerivativeRecord,
  type HealthReporter,
  type Instrument,
  type MarketTickEvent,
  type MarketTickerSnapshot,
  type Timeframe,
  MarketTickerSnapshotSchema,
  mulDec,
} from "@talaria/types";
import { BINANCE_EXCHANGE_MARKETS, BINANCE_VENUE } from "./catalog.js";
import { BinanceCombinedStreamMux, ControlAckTimeoutError } from "./combined-stream-mux.js";
import {
  DEFAULT_BATCH_REST_TIMEOUT_MS,
  DEFAULT_UPSTREAM_REST_TIMEOUT_MS,
  DEFAULT_WS_PING_INTERVAL_MS,
  DEFAULT_WS_PONG_TIMEOUT_MS,
  attachWebSocketKeepalive,
  createProxiedFetch,
  createProxiedWebSocket,
  isRestResetOrTimeout,
  runWithRequestTimeout,
} from "./proxy-support.js";
import {
  computeEligibleClosedEndTs,
  deriveCoverageFromBars,
  type BarCoverageInterval,
} from "./coverage-intervals.js";
import {
  addExchangeDecimal,
  alignPriceToTick,
  alignQtyToStep,
  barCloseTs,
  divideExchangeDecimal,
  normalizeExchangeDecimal,
  subtractExchangeDecimal,
  timeframeToMs,
} from "./decimal-normalize.js";
import {
  PERIODIC_DERIV_BUCKET_MS,
  PERIODIC_DERIV_SETTLE_DELAY_MS,
  runPeriodicDerivPoller,
  sleepWithAbort,
} from "./feed-microstructure-helpers.js";
import {
  ExchangeAccessBlockedError,
  MIN_RATE_LIMIT_BACKOFF_MS,
  RateLimitCooldownError,
  parseBinanceUsedWeightHeaders,
  parseExchangeAccessBlockedStatus,
  parseRetryAfterUntilTs,
  type ExchangeAccessErrorCode,
  type HeadersLike,
} from "./health-probes.js";
import { extractZipTextEntries, parseCsvRows } from "./zip-csv.js";

export interface HistoricalQueryOptions {
  readonly sinceTs?: number;
  readonly untilTs?: number;
  readonly limit?: number;
  readonly granularity?: string;
  /** When true, fallback/backfill paths must not widen queries earlier than `sinceTs`. */
  readonly strictSince?: boolean;
  readonly signal?: AbortSignal;
}

export interface HistoricalBarsFetchResult {
  readonly bars: readonly BarRecord[];
  readonly coveredRanges?: readonly BarCoverageInterval[];
  readonly degraded?: boolean;
}

export interface BarStreamCallbacks {
  readonly onReconnected?: () => void;
}

export interface MarketFeed {
  fetchHistoricalBars(
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ): Promise<readonly BarRecord[]>;
  fetchHistoricalBarsWithMeta?(
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ): Promise<HistoricalBarsFetchResult>;
  fetchHistoricalDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    options?: HistoricalQueryOptions,
  ): Promise<readonly DerivativeRecord[]>;
  streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
    callbacks?: BarStreamCallbacks,
  ): AsyncIterable<MarketTickEvent>;
  /** True while a shared socket is probing/reconnecting on behalf of this stream. */
  probeBarConnection?(instrument: Instrument, timeframe: Timeframe): boolean;
  /** The feed reports and recovers one outage covering all its live subscriptions. */
  isSharedLinkUnavailable?(): boolean;
  streamDerivatives?(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord>;
  fetchMarketTickerSnapshots?(
    venue: string,
    signal?: AbortSignal,
  ): Promise<readonly MarketTickerSnapshot[]>;
  streamMarketTickers?(
    venue: string,
    signal?: AbortSignal,
  ): AsyncIterable<readonly MarketTickerSnapshot[]>;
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

export interface RawTradeEntry {
  readonly price?: number | string;
  readonly amount?: number | string;
  readonly timestamp?: number;
  readonly symbol?: string;
}

export interface CcxtWsLike {
  watchOHLCV(symbol: string, timeframe: string): Promise<readonly RawOhlcvTuple[]>;
  watchTrades?(symbol: string): Promise<readonly RawTradeEntry[]>;
  watchMarkPrice?(symbol: string): Promise<RawFundingRateEntry>;
  watchFundingRate?(symbol: string): Promise<RawFundingRateEntry>;
  close?(): Promise<void>;
}

export type BinanceFetchLike = (
  input: string,
  init?: { readonly signal?: AbortSignal },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: HeadersLike;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text?(): Promise<string>;
}>;

export interface WebSocketLike {
  readonly readyState?: number;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
  removeEventListener?(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
  send?(data: string): void;
  on?(event: "pong", listener: (data?: unknown) => void): void;
  off?(event: "pong", listener: (data?: unknown) => void): void;
  removeListener?(event: "pong", listener: (data?: unknown) => void): void;
  ping?(data?: unknown): void;
  terminate?(): void;
  close(code?: number, reason?: string): void;
}

export interface CcxtBinanceUsdmFeedOptions {
  readonly fetchFn?: BinanceFetchLike;
  readonly klineWsFactory?: (url: string) => WebSocketLike;
  readonly markPriceWsFactory?: (url: string) => WebSocketLike;
  readonly tickerWsFactory?: (url: string) => WebSocketLike;
  readonly tickerWsMaxLifetimeMs?: number;
  readonly combinedStreamWsFactory?: (url: string) => WebSocketLike;
  readonly useCombinedStreams?: boolean;
  readonly combinedStreamMaxStreams?: number;
  readonly combinedStreamControlPaceMs?: number;
  readonly combinedStreamMaxLifetimeMs?: number;
  readonly enableTradeFormingBars?: boolean;
  readonly realtimeQuoteStream?: "aggTrade" | "bookTicker";
  readonly tradeFormingThrottleMs?: number;
  readonly wsPingIntervalMs?: number;
  readonly wsPongTimeoutMs?: number;
  readonly now?: () => number;
  readonly derivPollIntervalMs?: number;
  readonly periodicDerivBucketMs?: number;
  readonly periodicDerivSettleDelayMs?: number;
  readonly fundingSettlementPollIntervalMs?: number;
  readonly fundingSettlementDelayMs?: number;
  readonly proxyUrl?: string | null;
  /** WebSocket-only override. Omit to share the REST proxy. */
  readonly wsProxyUrl?: string;
  /** Retry public polling reads once on socket reset or timeout. */
  readonly retryRestPoll?: boolean;
  readonly restTimeoutMs?: number;
  readonly batchRestTimeoutMs?: number;
  readonly visionTimeoutMs?: number;
  readonly health?: HealthReporter;
  readonly fapiWeightLimit1m?: number;
  readonly spotWeightLimit1m?: number;
  readonly weightWarnThresholdPct?: number;
  readonly batchWeightBudgetPct?: number;
  readonly unexpectedWeightThresholdPct?: number;
  readonly rateLimitStatePath?: string;
  readonly postBanRecoveryWindowMs?: number;
  readonly postBanBatchWeightBudgetPct?: number;
  readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const BINANCE_FAPI_BASE = "https://fapi.binance.com";
const BINANCE_SPOT_BASE = "https://api.binance.com";
const BINANCE_SPOT_VISION_API_BASE = "https://data-api.binance.vision";
const BINANCE_FSTREAM_WS_BASE = "wss://fstream.binance.com/market/ws";
const BINANCE_FSTREAM_COMBINED_WS_BASE = "wss://fstream.binance.com/market/stream";
const BINANCE_SPOT_COMBINED_WS_BASE = "wss://stream.binance.com:9443/stream";
const DEFAULT_TICKER_WS_MAX_LIFETIME_MS = 23 * 60 * 60 * 1_000;
const BINANCE_SPOT_WS_BASE = "wss://stream.binance.com:9443/ws";
const BINANCE_VISION_BASE = "https://data.binance.vision";
const THIRTY_DAYS_MS = 30 * 86_400_000;
const DAY_MS = 86_400_000;
const THREE_DAYS_MS = 259_200_000;
const WEEK_MS = 604_800_000;
const BINANCE_3D_EPOCH_OFFSET_MS = 86_400_000;
const BINANCE_1W_EPOCH_OFFSET_MS = 345_600_000;
const MIN_VISION_METRICS_TS = Date.UTC(2020, 8, 1); // 2020-09-01T00:00:00Z
const MICROSECOND_TS_THRESHOLD = 100_000_000_000_000;
const BINANCE_ZIP_CACHE_LIMIT = 24;
const VISION_ZIP_CONCURRENCY = 6;
const VISION_METRICS_CONCURRENCY = 12;
const DEFAULT_POLL_MS = 60_000;
const DEFAULT_FUNDING_SETTLEMENT_POLL_INTERVAL_MS = 30 * 60_000;
const DEFAULT_FUNDING_SETTLEMENT_DELAY_MS = 15_000;
const DEFAULT_FAPI_WEIGHT_LIMIT_1M = 2_400;
const DEFAULT_SPOT_WEIGHT_LIMIT_1M = 6_000;
const DEFAULT_WEIGHT_WARN_THRESHOLD_PCT = 60;
const DEFAULT_BATCH_WEIGHT_BUDGET_PCT = 50;
const DEFAULT_POST_BAN_RECOVERY_WINDOW_MS = 15 * 60_000;
const DEFAULT_POST_BAN_BATCH_WEIGHT_BUDGET_PCT = 25;
const DEFAULT_UNEXPECTED_WEIGHT_THRESHOLD_PCT = 10;
const BATCH_WEIGHT_WINDOW_MARGIN_MS = 250;
const MAX_OWN_REQUEST_WEIGHT_ESTIMATE = 20;
const UNEXPECTED_WEIGHT_SLACK = 100;
export const DEFAULT_VISION_ARCHIVE_TIMEOUT_MS = 30_000;
const BINANCE_VISION_DIRECT_TIMEFRAMES = new Set<Timeframe>([
  "1m",
  "3m",
  "5m",
  "15m",
  "30m",
  "1h",
  "2h",
  "4h",
  "6h",
  "8h",
  "12h",
  "1d",
]);

function parseSafeInt(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function normalizeVisionKlineTs(raw: unknown): number | null {
  const parsed = parseSafeInt(raw);
  if (parsed === null) {
    return null;
  }
  return parsed > MICROSECOND_TS_THRESHOLD ? Math.floor(parsed / 1000) : parsed;
}

function parseWsMessageJson(data: unknown): unknown {
  if (typeof data === "string") {
    return JSON.parse(data);
  }
  if (data instanceof Uint8Array || Buffer.isBuffer(data)) {
    return JSON.parse(Buffer.from(data).toString("utf8"));
  }
  return data;
}

function toBinanceRawSymbol(instrument: Instrument): string {
  return `${instrument.baseAsset}${instrument.quoteAsset}`;
}

function parseBinancePerpRawSymbol(rawSymbol: string): {
  readonly instrumentId: string;
  readonly symbol: string;
} | null {
  const normalized = rawSymbol.trim().toUpperCase();
  if (!normalized || normalized.includes("_")) {
    return null;
  }
  for (const quote of ["USDT", "USDC"] as const) {
    if (normalized.endsWith(quote) && normalized.length > quote.length) {
      const base = normalized.slice(0, normalized.length - quote.length);
      return {
        instrumentId: `BINANCE:${base}-${quote}-PERP`,
        symbol: `${base}/${quote}:${quote}`,
      };
    }
  }
  return null;
}

function safeNonNegTickerDecimal(raw: unknown): DecimalStr | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string" && raw.trim().length === 0) return undefined;
  try {
    const val = normalizeExchangeDecimal(raw);
    return cmpDec(val, assertDecimalStr("0")) >= 0 ? val : undefined;
  } catch {
    return undefined;
  }
}

function safeSignedTickerDecimal(raw: unknown): DecimalStr | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string" && raw.trim().length === 0) return undefined;
  try {
    return normalizeExchangeDecimal(raw);
  } catch {
    return undefined;
  }
}

const BINANCE_STATS_PERIODS = new Set<Timeframe>([
  "5m",
  "15m",
  "30m",
  "1h",
  "2h",
  "4h",
  "6h",
  "12h",
  "1d",
]);

function isTimeframeValue(value: string | undefined): value is Timeframe {
  return value !== undefined && (TIMEFRAMES as readonly string[]).includes(value);
}

function toBinanceStatsPeriod(timeframe?: Timeframe): Timeframe | null {
  if (timeframe === undefined) {
    return "5m";
  }
  return BINANCE_STATS_PERIODS.has(timeframe) ? timeframe : null;
}

function normalizeOhlcvTuple(
  instrument: Instrument,
  timeframe: Timeframe,
  tuple: readonly (number | string | undefined)[],
  tsAvailable: number,
  isClosed: boolean,
): BarRecord {
  const [tsOpen, o, h, l, c, v] = tuple;
  if (typeof tsOpen !== "number" || !Number.isSafeInteger(tsOpen) || tsOpen < 0) {
    throw new TypeError(`Invalid OHLCV timestamp from exchange: ${String(tsOpen)}`);
  }
  const quoteVol = tuple[7];
  const takerBuyVol = tuple[9];
  const takerBuyQuoteVol = tuple[10];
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
    ...(quoteVol !== undefined && quoteVol !== "" && quoteVol !== null
      ? { quoteVolume: normalizeExchangeDecimal(quoteVol) }
      : {}),
    ...(takerBuyVol !== undefined && takerBuyVol !== "" && takerBuyVol !== null
      ? { takerBuyVolume: alignQtyToStep(takerBuyVol, instrument.qtyStep) }
      : {}),
    ...(takerBuyQuoteVol !== undefined && takerBuyQuoteVol !== "" && takerBuyQuoteVol !== null
      ? { takerBuyQuoteVolume: normalizeExchangeDecimal(takerBuyQuoteVol) }
      : {}),
    isClosed,
  });
}

function extractWebSocketErrorMessage(event: unknown, fallback: string): string {
  const errObj = event as { message?: unknown; error?: unknown } | null | undefined;
  if (errObj?.error instanceof Error) {
    const msg = errObj.error.message.trim();
    if (msg.length > 0) {
      return msg;
    }
    const agg = errObj.error as { errors?: unknown };
    if (Array.isArray(agg.errors)) {
      const sub = agg.errors
        .map((e) => (e instanceof Error ? e.message.trim() : String(e ?? "").trim()))
        .find((m) => m.length > 0);
      if (sub) {
        return sub;
      }
    }
    const code = (errObj.error as { code?: unknown }).code;
    if (typeof code === "string" && code.trim().length > 0) {
      return `${fallback} (${code.trim()})`;
    }
  }
  const msg = typeof errObj?.message === "string" ? errObj.message.trim() : "";
  return msg.length > 0 ? msg : fallback;
}

interface ManagedNativeWsSession {
  readonly isClosed: () => boolean;
  readonly getError: () => unknown;
  readonly dispose: () => void;
}

function bindManagedNativeWebSocket(params: {
  readonly socket: WebSocketLike;
  readonly activeSockets: Set<WebSocketLike>;
  readonly signal: AbortSignal | undefined;
  readonly isFeedClosed: () => boolean;
  readonly label: string;
  readonly onMessage: (event: unknown) => void;
  readonly onOpen?: () => void;
  readonly onSignalOrStateChange: (fatalError: unknown) => void;
  readonly wsPingIntervalMs?: number;
  readonly wsPongTimeoutMs?: number;
}): ManagedNativeWsSession {
  const {
    socket,
    activeSockets,
    signal,
    isFeedClosed,
    label,
    onMessage,
    onOpen,
    onSignalOrStateChange,
    wsPingIntervalMs,
    wsPongTimeoutMs,
  } = params;
  activeSockets.add(socket);
  let closed = false;
  let streamError: unknown = null;

  const isStopped = (): boolean => Boolean(signal?.aborted) || isFeedClosed();

  const keepalive = attachWebSocketKeepalive(socket, {
    pingIntervalMs: wsPingIntervalMs,
    pongTimeoutMs: wsPongTimeoutMs,
    onTimeout: (err) => {
      if (isStopped() || closed) {
        return;
      }
      closed = true;
      if (!streamError) {
        streamError = new Error(`${label} ${err.message}`);
      }
      try {
        if (typeof socket.terminate === "function") {
          socket.terminate();
        } else {
          socket.close();
        }
      } catch {
        // Ignore teardown close errors
      }
      onSignalOrStateChange(streamError);
    },
  });

  const handleOpen = (): void => {
    if (!isStopped() && !closed) {
      keepalive.start();
    }
    onOpen?.();
  };

  const onError = (event: unknown): void => {
    if (isStopped()) {
      onSignalOrStateChange(null);
      return;
    }
    if (!streamError) {
      streamError = new Error(extractWebSocketErrorMessage(event, `${label} WebSocket error`));
    }
    onSignalOrStateChange(streamError);
  };

  const onClose = (event: unknown): void => {
    closed = true;
    keepalive.dispose();
    let fatalError: unknown = null;
    if (!isStopped() && !streamError) {
      const code =
        event && typeof event === "object" ? (event as { code?: unknown }).code : undefined;
      streamError = new Error(
        typeof code === "number"
          ? `${label} WebSocket closed unexpectedly (code ${code})`
          : `${label} WebSocket closed unexpectedly`,
      );
      fatalError = streamError;
    }
    onSignalOrStateChange(fatalError);
  };

  const onAbort = (): void => {
    keepalive.dispose();
    onSignalOrStateChange(null);
  };

  socket.addEventListener("open", handleOpen);
  socket.addEventListener("message", onMessage);
  socket.addEventListener("error", onError);
  socket.addEventListener("close", onClose);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (socket.readyState === 1 && !isStopped()) {
    keepalive.start();
  }

  return {
    isClosed: () => closed,
    getError: () => streamError,
    dispose: () => {
      keepalive.dispose();
      activeSockets.delete(socket);
      signal?.removeEventListener("abort", onAbort);
      socket.removeEventListener?.("open", handleOpen);
      socket.removeEventListener?.("message", onMessage);
      socket.removeEventListener?.("error", onError);
      socket.removeEventListener?.("close", onClose);
      try {
        socket.close();
      } catch {
        // Ignore close errors during teardown
      }
    },
  };
}

function parsePositiveTradeDecimal(raw: unknown): DecimalStr | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string" && raw.trim().length === 0) return null;
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  try {
    const dec = normalizeExchangeDecimal(raw);
    return cmpDec(dec, assertDecimalStr("0")) > 0 ? dec : null;
  } catch {
    return null;
  }
}

function sameOhlcvBar(a: BarRecord, b: BarRecord): boolean {
  return (
    a.tsEvent === b.tsEvent &&
    a.open === b.open &&
    a.high === b.high &&
    a.low === b.low &&
    a.close === b.close &&
    a.volume === b.volume &&
    a.quoteVolume === b.quoteVolume &&
    a.takerBuyVolume === b.takerBuyVolume &&
    a.takerBuyQuoteVolume === b.takerBuyQuoteVolume
  );
}

function positiveDecimalStepFromFilter(rawFilterStep: unknown): DecimalStr | null {
  if (rawFilterStep !== undefined && rawFilterStep !== null && rawFilterStep !== "") {
    try {
      const normalized = normalizeExchangeDecimal(rawFilterStep as string | number);
      if (cmpDec(normalized, assertDecimalStr("0")) > 0) {
        return normalized;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function scaleFromDecimalStr(step: DecimalStr): number {
  const dotIdx = step.indexOf(".");
  return dotIdx === -1 ? 0 : step.length - dotIdx - 1;
}

interface OwnRequestCounter {
  minuteBucket: number;
  currentCount: number;
  prevCount: number;
}

interface ScopeWeightSnapshot {
  readonly usedWeight: number;
  readonly limit: number;
  readonly observedTs: number;
  readonly minuteBucket: number;
}

function isTransientBatchError(err: unknown): boolean {
  if (err instanceof ExchangeAccessBlockedError || err instanceof RateLimitCooldownError) {
    return false;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/Binance HTTP 4\d\d|OKX HTTP 4\d\d/i.test(message)) {
    return false;
  }
  if (/Binance HTTP 5\d\d|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|fetch failed|timed out/i.test(message)) {
    return true;
  }
  if (err instanceof Error && err.cause && typeof err.cause === "object") {
    const code = (err.cause as { code?: unknown }).code;
    if (code === "ECONNRESET" || code === "ETIMEDOUT" || code === "EPIPE") {
      return true;
    }
  }
  return false;
}

const BATCH_TRANSIENT_RETRY_DELAY_MS = 200;

interface ScopeAccessBlockState {
  readonly status: 451 | 403;
  readonly code: ExchangeAccessErrorCode;
  readonly message: string;
}

/**
 * Binance Spot & USDT-M Perpetual feed adapter backed by native REST, WebSocket, and
 * `data.binance.vision` archives. Immediately normalizes all exchange numbers into DecimalStr
 * at the boundary.
 */
export class CcxtBinanceUsdmFeed implements MarketFeed {
  private readonly fetchFn: BinanceFetchLike;
  private readonly klineWsFactory: ((url: string) => WebSocketLike) | undefined;
  private readonly markPriceWsFactory: ((url: string) => WebSocketLike) | undefined;
  private readonly tickerWsFactory: ((url: string) => WebSocketLike) | undefined;
  private readonly tickerWsMaxLifetimeMs: number;
  private readonly combinedStreamWsFactory: ((url: string) => WebSocketLike) | undefined;
  private readonly useCombinedStreams: boolean | undefined;
  private readonly combinedStreamMaxStreams: number | undefined;
  private readonly combinedStreamControlPaceMs: number | undefined;
  private readonly combinedStreamMaxLifetimeMs: number | undefined;
  private readonly enableTradeFormingBars: boolean;
  private readonly realtimeQuoteStream: "aggTrade" | "bookTicker";
  private readonly tradeFormingThrottleMs: number;
  private readonly wsPingIntervalMs: number;
  private readonly wsPongTimeoutMs: number;
  private readonly combinedMuxByScope = new Map<"fapi" | "spot", BinanceCombinedStreamMux>();
  private readonly combinedMuxFatalListeners = new Map<
    "fapi" | "spot",
    Set<(err: ExchangeAccessBlockedError) => void>
  >();
  private readonly combinedPreviewResets = new Map<string, Set<() => void>>();
  private readonly combinedReconnectListeners = new Map<string, Set<() => void>>();
  private readonly reconnectStaggerTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly activeKlineSockets = new Set<WebSocketLike>();
  private readonly activeMarkPriceSockets = new Set<WebSocketLike>();
  private readonly activeTickerSockets = new Set<WebSocketLike>();
  private readonly closeController = new AbortController();
  private closed = false;
  private readonly now: () => number;
  private readonly derivPollIntervalMs: number;
  private readonly periodicDerivBucketMs: number;
  private readonly periodicDerivSettleDelayMs: number;
  private readonly fundingSettlementPollIntervalMs: number;
  private readonly fundingSettlementDelayMs: number;
  private readonly zipRowCache = new Map<string, readonly (readonly string[])[]>();
  private readonly inFlightZipFetches = new Map<
    string,
    Promise<{ readonly rows: readonly (readonly string[])[]; readonly failed: boolean }>
  >();
  private readonly rateLimitedUntilByScope: Record<"fapi" | "spot" | "spot_vision", number> = {
    fapi: 0,
    spot: 0,
    spot_vision: 0,
  };
  private readonly activeRateLimitCodesByScope: Record<
    "fapi" | "spot" | "spot_vision",
    Set<"RATE_LIMIT_EXCEEDED" | "RATE_LIMIT_IP_BANNED">
  > = {
    fapi: new Set(),
    spot: new Set(),
    spot_vision: new Set(),
  };
  private readonly postBanRecoveryUntilByScope: Record<"fapi" | "spot" | "spot_vision", number> = {
    fapi: 0,
    spot: 0,
    spot_vision: 0,
  };
  private readonly rateLimitStatePath: string | undefined;
  private readonly postBanRecoveryWindowMs: number;
  private readonly postBanBatchWeightBudgetPct: number;
  private readonly accessBlockedByScope: Record<
    "fapi" | "spot" | "spot_vision",
    ScopeAccessBlockState | null
  > = {
    fapi: null,
    spot: null,
    spot_vision: null,
  };
  private readonly activeWeightWarnByScope: Record<"fapi" | "spot", boolean> = {
    fapi: false,
    spot: false,
  };
  private readonly ownRequestCountersByScope: Record<"fapi" | "spot", OwnRequestCounter> = {
    fapi: { minuteBucket: -1, currentCount: 0, prevCount: 0 },
    spot: { minuteBucket: -1, currentCount: 0, prevCount: 0 },
  };
  private readonly lastWeightSnapshotByScope: Record<"fapi" | "spot", ScopeWeightSnapshot | null> = {
    fapi: null,
    spot: null,
  };
  private readonly derivPollWarnedInstruments = new Set<string>();
  private readonly wsProxyUrl: string | null | undefined;
  private readonly retryRestPoll: boolean;
  private readonly restTimeoutMs: number;
  private readonly batchRestTimeoutMs: number;
  private readonly visionTimeoutMs: number;
  private readonly health: HealthReporter;
  private readonly fapiWeightLimit1m: number;
  private readonly spotWeightLimit1m: number;
  private readonly weightWarnThresholdPct: number;
  private readonly batchWeightBudgetPct: number;
  private readonly unexpectedWeightThresholdPct: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: CcxtBinanceUsdmFeedOptions = {}) {
    this.wsProxyUrl = options.wsProxyUrl ?? options.proxyUrl;
    this.retryRestPoll = options.retryRestPoll ?? false;
    this.restTimeoutMs = options.restTimeoutMs ?? DEFAULT_UPSTREAM_REST_TIMEOUT_MS;
    this.batchRestTimeoutMs =
      options.batchRestTimeoutMs ?? options.restTimeoutMs ?? DEFAULT_BATCH_REST_TIMEOUT_MS;
    this.visionTimeoutMs = options.visionTimeoutMs ?? DEFAULT_VISION_ARCHIVE_TIMEOUT_MS;
    this.health = options.health ?? NOOP_HEALTH_REPORTER;
    this.fapiWeightLimit1m = Math.max(
      1,
      options.fapiWeightLimit1m ?? DEFAULT_FAPI_WEIGHT_LIMIT_1M,
    );
    this.spotWeightLimit1m = Math.max(
      1,
      options.spotWeightLimit1m ?? DEFAULT_SPOT_WEIGHT_LIMIT_1M,
    );
    this.weightWarnThresholdPct = Math.max(
      1,
      Math.min(100, options.weightWarnThresholdPct ?? DEFAULT_WEIGHT_WARN_THRESHOLD_PCT),
    );
    this.batchWeightBudgetPct = Math.max(
      1,
      Math.min(100, options.batchWeightBudgetPct ?? DEFAULT_BATCH_WEIGHT_BUDGET_PCT),
    );
    this.unexpectedWeightThresholdPct = Math.max(
      1,
      Math.min(
        100,
        options.unexpectedWeightThresholdPct ?? DEFAULT_UNEXPECTED_WEIGHT_THRESHOLD_PCT,
      ),
    );
    this.sleepFn = options.sleepFn ?? sleepWithAbort;
    this.fetchFn =
      options.fetchFn ??
      (createProxiedFetch({ explicitProxy: options.proxyUrl }) as unknown as BinanceFetchLike);
    this.klineWsFactory = options.klineWsFactory;
    this.markPriceWsFactory = options.markPriceWsFactory;
    this.tickerWsFactory = options.tickerWsFactory;
    this.tickerWsMaxLifetimeMs = Math.max(
      1,
      options.tickerWsMaxLifetimeMs ?? DEFAULT_TICKER_WS_MAX_LIFETIME_MS,
    );
    this.combinedStreamWsFactory = options.combinedStreamWsFactory;
    this.useCombinedStreams = options.useCombinedStreams;
    this.combinedStreamMaxStreams = options.combinedStreamMaxStreams;
    this.combinedStreamControlPaceMs = options.combinedStreamControlPaceMs;
    this.combinedStreamMaxLifetimeMs = options.combinedStreamMaxLifetimeMs;
    this.enableTradeFormingBars = options.enableTradeFormingBars ?? true;
    this.realtimeQuoteStream = options.realtimeQuoteStream ?? "aggTrade";
    this.tradeFormingThrottleMs = Math.max(0, options.tradeFormingThrottleMs ?? 50);
    this.wsPingIntervalMs = Math.max(0, options.wsPingIntervalMs ?? DEFAULT_WS_PING_INTERVAL_MS);
    this.wsPongTimeoutMs = Math.max(0, options.wsPongTimeoutMs ?? DEFAULT_WS_PONG_TIMEOUT_MS);
    this.now = options.now ?? (() => Date.now());
    this.derivPollIntervalMs = options.derivPollIntervalMs ?? DEFAULT_POLL_MS;
    this.periodicDerivBucketMs = Math.max(
      1,
      options.periodicDerivBucketMs ?? PERIODIC_DERIV_BUCKET_MS,
    );
    this.periodicDerivSettleDelayMs = Math.max(
      0,
      options.periodicDerivSettleDelayMs ?? PERIODIC_DERIV_SETTLE_DELAY_MS,
    );
    this.fundingSettlementPollIntervalMs = Math.max(
      1,
      options.fundingSettlementPollIntervalMs ?? DEFAULT_FUNDING_SETTLEMENT_POLL_INTERVAL_MS,
    );
    this.fundingSettlementDelayMs = Math.max(
      0,
      options.fundingSettlementDelayMs ?? DEFAULT_FUNDING_SETTLEMENT_DELAY_MS,
    );
    this.rateLimitStatePath = options.rateLimitStatePath;
    this.postBanRecoveryWindowMs = Math.max(
      0,
      options.postBanRecoveryWindowMs ?? DEFAULT_POST_BAN_RECOVERY_WINDOW_MS,
    );
    this.postBanBatchWeightBudgetPct = Math.max(
      1,
      Math.min(100, options.postBanBatchWeightBudgetPct ?? DEFAULT_POST_BAN_BATCH_WEIGHT_BUDGET_PCT),
    );
    this.loadPersistedRateLimitState();
  }

  private loadPersistedRateLimitState(): void {
    if (!this.rateLimitStatePath || !existsSync(this.rateLimitStatePath)) {
      return;
    }
    try {
      const raw = readFileSync(this.rateLimitStatePath, "utf8");
      const parsed = JSON.parse(raw) as {
        version?: number;
        scopes?: Partial<
          Record<
            "fapi" | "spot" | "spot_vision",
            {
              retryUntilTs?: unknown;
              codes?: unknown;
              postBanRecoveryUntilTs?: unknown;
            }
          >
        >;
      };
      if (!parsed || parsed.version !== 1 || !parsed.scopes || typeof parsed.scopes !== "object") {
        return;
      }
      const nowTs = this.now();
      for (const scope of ["fapi", "spot", "spot_vision"] as const) {
        const entry = parsed.scopes[scope];
        if (!entry || typeof entry !== "object") {
          continue;
        }
        if (typeof entry.retryUntilTs === "number" && Number.isFinite(entry.retryUntilTs) && entry.retryUntilTs > nowTs) {
          this.rateLimitedUntilByScope[scope] = entry.retryUntilTs;
          if (Array.isArray(entry.codes)) {
            for (const c of entry.codes) {
              if (c === "RATE_LIMIT_EXCEEDED" || c === "RATE_LIMIT_IP_BANNED") {
                this.activeRateLimitCodesByScope[scope].add(c);
              }
            }
          }
          if (this.activeRateLimitCodesByScope[scope].size === 0) {
            this.activeRateLimitCodesByScope[scope].add("RATE_LIMIT_EXCEEDED");
          }
          this.health.recordComponentCheck({
            componentId: `feed:binance:${scope}`,
            sourceLayer: "data-foundation",
            status: "warn",
            venue: BINANCE_VENUE,
            streamKey: `binance:${scope}`,
            checkedTs: nowTs,
            message: "Hydrated rate-limit cooldown",
            // Keep enforcing the saved cooldown, without reviving a prior process's fault.
            details: { market: scope, retryUntilTs: entry.retryUntilTs, advisory: true },
          });
        }
        if (
          typeof entry.postBanRecoveryUntilTs === "number" &&
          Number.isFinite(entry.postBanRecoveryUntilTs) &&
          entry.postBanRecoveryUntilTs > nowTs
        ) {
          this.postBanRecoveryUntilByScope[scope] = entry.postBanRecoveryUntilTs;
        }
      }
    } catch {
      // Ignore corrupt or unreadable persisted cooldown state
    }
  }

  private persistRateLimitState(): void {
    if (!this.rateLimitStatePath) {
      return;
    }
    try {
      const dir = path.dirname(this.rateLimitStatePath);
      mkdirSync(dir, { recursive: true });
      const payload = {
        version: 1,
        updatedTs: this.now(),
        scopes: {
          fapi: {
            retryUntilTs: this.rateLimitedUntilByScope.fapi,
            codes: Array.from(this.activeRateLimitCodesByScope.fapi),
            postBanRecoveryUntilTs: this.postBanRecoveryUntilByScope.fapi,
          },
          spot: {
            retryUntilTs: this.rateLimitedUntilByScope.spot,
            codes: Array.from(this.activeRateLimitCodesByScope.spot),
            postBanRecoveryUntilTs: this.postBanRecoveryUntilByScope.spot,
          },
          spot_vision: {
            retryUntilTs: this.rateLimitedUntilByScope.spot_vision,
            codes: Array.from(this.activeRateLimitCodesByScope.spot_vision),
            postBanRecoveryUntilTs: this.postBanRecoveryUntilByScope.spot_vision,
          },
        },
      };
      const tmpPath = `${this.rateLimitStatePath}.tmp-${process.pid}`;
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      renameSync(tmpPath, this.rateLimitStatePath);
    } catch {
      // Persistence failure must never break request handling
    }
  }

  private resolveBinanceScope(url: string): "fapi" | "spot" | "spot_vision" | null {
    if (url.startsWith(BINANCE_FAPI_BASE)) {
      return "fapi";
    }
    if (url.startsWith(BINANCE_SPOT_BASE)) {
      return "spot";
    }
    if (url.startsWith(BINANCE_SPOT_VISION_API_BASE)) {
      return "spot_vision";
    }
    return null;
  }

  private recordOwnRequest(scope: "fapi" | "spot", nowTs: number): void {
    const bucket = Math.floor(nowTs / 60_000);
    const counter = this.ownRequestCountersByScope[scope];
    if (bucket === counter.minuteBucket) {
      counter.currentCount += 1;
    } else if (bucket === counter.minuteBucket + 1) {
      counter.prevCount = counter.currentCount;
      counter.currentCount = 1;
      counter.minuteBucket = bucket;
    } else {
      counter.prevCount = 0;
      counter.currentCount = 1;
      counter.minuteBucket = bucket;
    }
  }

  private getRecentOwnRequestCount(scope: "fapi" | "spot", nowTs: number): number {
    const bucket = Math.floor(nowTs / 60_000);
    const counter = this.ownRequestCountersByScope[scope];
    if (bucket === counter.minuteBucket) {
      return counter.currentCount + counter.prevCount;
    }
    if (bucket === counter.minuteBucket + 1) {
      return counter.currentCount;
    }
    return 0;
  }

  private async waitForBatchWeightBudget(
    scope: "fapi" | "spot",
    signal?: AbortSignal,
  ): Promise<void> {
    const nowTs = this.now();
    const effectiveBudgetPct =
      nowTs < this.postBanRecoveryUntilByScope[scope]
        ? Math.min(this.batchWeightBudgetPct, this.postBanBatchWeightBudgetPct)
        : this.batchWeightBudgetPct;
    if (effectiveBudgetPct >= 100) {
      return;
    }
    const snapshot = this.lastWeightSnapshotByScope[scope];
    if (!snapshot) {
      return;
    }
    const currentBucket = Math.floor(nowTs / 60_000);
    if (snapshot.minuteBucket !== currentBucket) {
      return;
    }
    if (snapshot.usedWeight * 100 < snapshot.limit * effectiveBudgetPct) {
      return;
    }
    const waitMs = Math.max(
      1,
      (currentBucket + 1) * 60_000 - nowTs + BATCH_WEIGHT_WINDOW_MARGIN_MS,
    );
    const effectiveSignal = signal
      ? AbortSignal.any([signal, this.closeController.signal])
      : this.closeController.signal;
    await this.sleepFn(waitMs, effectiveSignal);
    if (signal?.aborted || this.closed) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    if (this.lastWeightSnapshotByScope[scope] === snapshot) {
      this.lastWeightSnapshotByScope[scope] = null;
    }
  }

  private toAccessBlockedError(
    scope: "fapi" | "spot" | "spot_vision",
    state: ScopeAccessBlockState,
  ): ExchangeAccessBlockedError {
    return new ExchangeAccessBlockedError({
      venue: BINANCE_VENUE,
      scope,
      status: state.status,
      code: state.code,
      message: state.message,
    });
  }

  private throwIfScopeAccessBlocked(
    scope: "fapi" | "spot" | "spot_vision",
    contextLabel: string,
  ): void {
    const blocked = this.accessBlockedByScope[scope];
    if (blocked !== null) {
      throw new ExchangeAccessBlockedError({
        venue: BINANCE_VENUE,
        scope,
        status: blocked.status,
        code: blocked.code,
        message: `${blocked.message} (blocked ${contextLabel})`,
      });
    }
  }

  private recordScopeAccessBlocked(params: {
    readonly scope: "fapi" | "spot" | "spot_vision";
    readonly status: 451 | 403;
    readonly detail: string;
    readonly nowTs: number;
  }): ExchangeAccessBlockedError {
    const { scope, status, detail, nowTs } = params;
    const code: ExchangeAccessErrorCode =
      status === 451 ? "EXCHANGE_GEO_BLOCKED" : "EXCHANGE_ACCESS_FORBIDDEN";
    const scopeLabel =
      scope === "fapi" ? "FAPI" : scope === "spot" ? "Spot" : "Spot Vision";
    const baseMsg =
      status === 451
        ? `Binance ${scopeLabel} geo-blocked (HTTP 451)`
        : `Binance ${scopeLabel} access forbidden (HTTP 403)`;
    const message = detail ? `${baseMsg}: ${detail}` : baseMsg;
    const blockState: ScopeAccessBlockState = { status, code, message };
    this.accessBlockedByScope[scope] = blockState;
    const streamKey = `binance:${scope}`;
    const componentId = `feed:binance:${scope}`;
    this.health.reportAnomaly({
      code,
      category: "network",
      severity: "error",
      transient: false,
      sourceLayer: "data-foundation",
      venue: BINANCE_VENUE,
      streamKey,
      ts: nowTs,
      message,
      metadata: {
        componentId,
        market: scope,
        status,
      },
    });
    this.health.recordComponentCheck({
      componentId,
      sourceLayer: "data-foundation",
      status: "fail",
      venue: BINANCE_VENUE,
      streamKey,
      checkedTs: nowTs,
      message: `HTTP ${status} access blocked`,
      details: {
        market: scope,
        status,
        code,
      },
    });
    return this.toAccessBlockedError(scope, blockState);
  }

  private evaluateWeightHeaders(
    scope: "fapi" | "spot",
    headers: HeadersLike | undefined,
  ): void {
    const parsed = parseBinanceUsedWeightHeaders(headers);
    if (parsed.length === 0) {
      return;
    }
    const primary = parsed.find((h) => h.windowSuffix === "1m") ?? parsed[0]!;
    const limit = scope === "fapi" ? this.fapiWeightLimit1m : this.spotWeightLimit1m;
    const streamKey = `binance:${scope}`;
    const componentId = `feed:binance:${scope}:weight`;
    const nowTs = this.now();
    if (primary.windowSuffix === "1m") {
      this.lastWeightSnapshotByScope[scope] = {
        usedWeight: primary.usedWeight,
        limit,
        observedTs: nowTs,
        minuteBucket: Math.floor(nowTs / 60_000),
      };
    }
    const isHighWatermark = primary.usedWeight * 100 >= limit * this.weightWarnThresholdPct;
    const recentOwnRequests = this.getRecentOwnRequestCount(scope, nowTs);
    const canaryFloor = Math.ceil((limit * this.unexpectedWeightThresholdPct) / 100);
    const ownCeiling =
      recentOwnRequests * MAX_OWN_REQUEST_WEIGHT_ESTIMATE + UNEXPECTED_WEIGHT_SLACK;
    const isUnexpectedExternalWeight =
      primary.windowSuffix === "1m" &&
      this.unexpectedWeightThresholdPct < 100 &&
      primary.usedWeight >= canaryFloor &&
      primary.usedWeight > ownCeiling;
    const isApproaching = isHighWatermark || isUnexpectedExternalWeight;

    if (isApproaching) {
      const usedPct = Math.floor((primary.usedWeight * 100) / limit);
      const advisory = !isHighWatermark;
      this.activeWeightWarnByScope[scope] = true;
      const message =
        isUnexpectedExternalWeight && !isHighWatermark
          ? `Binance ${scope.toUpperCase()} request weight ${primary.usedWeight}/${limit} (${usedPct}%) exceeds expected self usage — egress IP may not be exclusive`
          : `Binance ${scope.toUpperCase()} request weight ${primary.usedWeight}/${limit} (${usedPct}%) approaching limit`;
      this.health.reportAnomaly({
        code: "RATE_LIMIT_APPROACHING",
        category: "rate_limit",
        severity: "warn",
        sourceLayer: "data-foundation",
        venue: BINANCE_VENUE,
        streamKey,
        ts: nowTs,
        message,
        metadata: {
          componentId,
          market: scope,
          headerName: primary.headerName,
          usedWeight: primary.usedWeight,
          limit,
          usedPct,
          suspectedNonExclusive: isUnexpectedExternalWeight,
          recentOwnRequests,
          advisory,
        },
      });
      this.health.recordComponentCheck({
        componentId,
        sourceLayer: "data-foundation",
        status: "warn",
        venue: BINANCE_VENUE,
        streamKey,
        checkedTs: nowTs,
        message: `Weight ${primary.usedWeight}/${limit} (${usedPct}%)`,
        details: {
          usedWeight: primary.usedWeight,
          limit,
          usedPct,
          suspectedNonExclusive: isUnexpectedExternalWeight,
          recentOwnRequests,
          advisory,
        },
      });
    } else if (this.activeWeightWarnByScope[scope]) {
      this.activeWeightWarnByScope[scope] = false;
      this.health.resolveAnomaly({
        code: "RATE_LIMIT_APPROACHING",
        venue: BINANCE_VENUE,
        streamKey,
        ts: nowTs,
        reason: "weight_below_threshold",
      });
      this.health.recordComponentCheck({
        componentId,
        sourceLayer: "data-foundation",
        status: "pass",
        venue: BINANCE_VENUE,
        streamKey,
        checkedTs: nowTs,
        details: { usedWeight: primary.usedWeight, limit },
      });
    }
  }

  private throwIfScopeRateLimited(
    scope: "fapi" | "spot" | "spot_vision",
    contextLabel: string,
  ): void {
    const untilTs = this.rateLimitedUntilByScope[scope];
    if (untilTs > 0 && this.now() < untilTs) {
      const scopeLabel =
        scope === "fapi" ? "FAPI" : scope === "spot" ? "Spot" : "Spot Vision";
      const code = this.activeRateLimitCodesByScope[scope].has("RATE_LIMIT_IP_BANNED")
        ? "RATE_LIMIT_IP_BANNED"
        : "RATE_LIMIT_EXCEEDED";
      throw new RateLimitCooldownError({
        venue: BINANCE_VENUE,
        scope,
        code,
        status: code === "RATE_LIMIT_IP_BANNED" ? 418 : 429,
        retryUntilTs: untilTs,
        message: `Binance ${scopeLabel} rate-limited until ${new Date(untilTs).toISOString()} (${untilTs}) for ${contextLabel}`,
      });
    }
  }

  private recordScopeRateLimit(params: {
    readonly scope: "fapi" | "spot" | "spot_vision";
    readonly status: 418 | 429;
    readonly retryUntilTs: number;
    readonly nowTs: number;
  }): void {
    const { scope, status, retryUntilTs, nowTs } = params;
    this.rateLimitedUntilByScope[scope] = Math.max(
      this.rateLimitedUntilByScope[scope],
      Math.max(retryUntilTs, nowTs + MIN_RATE_LIMIT_BACKOFF_MS),
    );
    this.postBanRecoveryUntilByScope[scope] = Math.max(
      this.postBanRecoveryUntilByScope[scope],
      this.rateLimitedUntilByScope[scope] + this.postBanRecoveryWindowMs,
    );
    const streamKey = `binance:${scope}`;
    const componentId = `feed:binance:${scope}`;
    const code = status === 418 ? "RATE_LIMIT_IP_BANNED" : "RATE_LIMIT_EXCEEDED";
    this.activeRateLimitCodesByScope[scope].add(code);
    this.persistRateLimitState();
    this.health.reportAnomaly({
      code,
      category: "rate_limit",
      severity: status === 418 ? "critical" : "error",
      sourceLayer: "data-foundation",
      venue: BINANCE_VENUE,
      streamKey,
      ts: nowTs,
      message:
        status === 418
          ? `Binance ${scope.toUpperCase()} IP banned (HTTP 418) until ${new Date(this.rateLimitedUntilByScope[scope]).toISOString()}`
          : `Binance ${scope.toUpperCase()} rate limit exceeded (HTTP 429)`,
      metadata: {
        componentId,
        market: scope,
        status,
        retryUntilTs: this.rateLimitedUntilByScope[scope],
      },
    });
    this.health.recordComponentCheck({
      componentId,
      sourceLayer: "data-foundation",
      status: "warn",
      venue: BINANCE_VENUE,
      streamKey,
      checkedTs: nowTs,
      message: `HTTP ${status} rate limit`,
      details: {
        market: scope,
        status,
        retryUntilTs: this.rateLimitedUntilByScope[scope],
      },
    });
  }

  private resolveScopeRateLimitIfClear(scope: "fapi" | "spot" | "spot_vision"): void {
    if (this.activeRateLimitCodesByScope[scope].size === 0) {
      return;
    }
    const nowTs = this.now();
    if (this.rateLimitedUntilByScope[scope] > 0 && nowTs < this.rateLimitedUntilByScope[scope]) {
      return;
    }
    this.rateLimitedUntilByScope[scope] = 0;
    const codesToResolve = Array.from(this.activeRateLimitCodesByScope[scope]);
    this.activeRateLimitCodesByScope[scope].clear();
    this.persistRateLimitState();
    const streamKey = `binance:${scope}`;
    const componentId = `feed:binance:${scope}`;
    for (const prevCode of codesToResolve) {
      this.health.resolveAnomaly({
        code: prevCode,
        venue: BINANCE_VENUE,
        streamKey,
        ts: nowTs,
        reason: "clean_response",
      });
    }
    this.health.recordComponentCheck({
      componentId,
      sourceLayer: "data-foundation",
      status: "pass",
      venue: BINANCE_VENUE,
      streamKey,
      checkedTs: nowTs,
    });
  }

  private async fetchBinanceJson(
    url: string,
    signal?: AbortSignal,
    options?: { readonly isBatch?: boolean },
  ): Promise<unknown> {
    const scope = this.resolveBinanceScope(url);
    const isBatch = options?.isBatch ?? true;
    const effectiveTimeoutMs = isBatch ? this.batchRestTimeoutMs : this.restTimeoutMs;
    const maxAttempts = (isBatch || this.retryRestPoll) && effectiveTimeoutMs >= 1_000 ? 2 : 1;
    const effectiveAbortSignal = signal
      ? AbortSignal.any([signal, this.closeController.signal])
      : this.closeController.signal;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (scope !== null) {
        this.throwIfScopeAccessBlocked(scope, url);
        this.throwIfScopeRateLimited(scope, url);
      }
      if (isBatch && (scope === "fapi" || scope === "spot")) {
        await this.waitForBatchWeightBudget(scope, signal);
      }
      if (scope !== null) {
        this.throwIfScopeAccessBlocked(scope, url);
        this.throwIfScopeRateLimited(scope, url);
      }
      if (scope === "fapi" || scope === "spot") {
        this.recordOwnRequest(scope, this.now());
      }
      try {
        return await runWithRequestTimeout(effectiveTimeoutMs, signal, async (effectiveSignal) => {
          const res = await this.fetchFn(url, { signal: effectiveSignal });
          if ((scope === "fapi" || scope === "spot") && res.headers) {
            this.evaluateWeightHeaders(scope, res.headers);
          }
          if (!res.ok) {
            let bodyText = "";
            if (
              scope !== null &&
              (res.status === 418 || res.status === 429 || res.status === 451 || res.status === 403)
            ) {
              if (typeof res.text === "function") {
                bodyText = await res.text().catch(() => "");
              }
              if (!bodyText) {
                const parsedBody = await res.json().catch(() => null);
                if (parsedBody && typeof parsedBody === "object") {
                  const msgVal = (parsedBody as { msg?: unknown }).msg;
                  if (typeof msgVal === "string") {
                    bodyText = msgVal;
                  }
                }
              }
            }
            const snippet = bodyText.trim().slice(0, 200);
            if (scope !== null && (res.status === 451 || res.status === 403)) {
              throw this.recordScopeAccessBlocked({
                scope,
                status: res.status,
                detail: snippet,
                nowTs: this.now(),
              });
            }
            if (scope !== null && (res.status === 418 || res.status === 429)) {
              const nowTs = this.now();
              let untilTs = 0;
              const banMatch = /banned until (\d+)/.exec(bodyText);
              const parsedBanTs = banMatch ? parseSafeInt(banMatch[1]) : null;
              if (parsedBanTs !== null && parsedBanTs > nowTs) {
                untilTs = parsedBanTs;
              } else {
                untilTs = parseRetryAfterUntilTs(res.headers, nowTs, 60_000);
              }
              this.recordScopeRateLimit({
                scope,
                status: res.status,
                retryUntilTs: untilTs,
                nowTs,
              });
            }
            throw new Error(
              snippet
                ? `Binance HTTP ${res.status} for ${url}: ${snippet}`
                : `Binance HTTP ${res.status} for ${url}`,
            );
          }
          if (scope !== null) {
            this.resolveScopeRateLimitIfClear(scope);
          }
          return res.json();
        });
      } catch (err) {
        if (
          attempt + 1 < maxAttempts &&
          !signal?.aborted &&
          !this.closed &&
          (isRestResetOrTimeout(err) || (isBatch && isTransientBatchError(err)))
        ) {
          await this.sleepFn(BATCH_TRANSIENT_RETRY_DELAY_MS, effectiveAbortSignal);
          continue;
        }
        throw err;
      }
    }
    throw new Error(`Binance request failed for ${url}`);
  }

  private async fetchBinanceVisionZipRowsWithStatus(
    zipUrl: string,
  ): Promise<{ readonly rows: readonly (readonly string[])[]; readonly failed: boolean }> {
    const cached = this.zipRowCache.get(zipUrl);
    if (cached !== undefined) {
      this.zipRowCache.delete(zipUrl);
      this.zipRowCache.set(zipUrl, cached);
      return { rows: cached, failed: false };
    }
    const existing = this.inFlightZipFetches.get(zipUrl);
    if (existing) {
      return existing;
    }
    const task = (async (): Promise<{
      readonly rows: readonly (readonly string[])[];
      readonly failed: boolean;
    }> => {
      try {
        return await runWithRequestTimeout(this.visionTimeoutMs, undefined, async (effectiveSignal) => {
          const res = await this.fetchFn(zipUrl, { signal: effectiveSignal });
          if (!res.ok) {
            if (res.status === 404) {
              this.putZipRowCache(zipUrl, []);
              return { rows: [], failed: false };
            }
            return { rows: [], failed: true };
          }
          const buf = Buffer.from(await res.arrayBuffer());
          const parsedRows: (readonly string[])[] = [];
          for (const entry of extractZipTextEntries(buf)) {
            parsedRows.push(...parseCsvRows(entry.text));
          }
          this.putZipRowCache(zipUrl, parsedRows);
          return { rows: parsedRows, failed: false };
        });
      } catch {
        return { rows: [], failed: true };
      }
    })().finally(() => {
      if (this.inFlightZipFetches.get(zipUrl) === task) {
        this.inFlightZipFetches.delete(zipUrl);
      }
    });
    this.inFlightZipFetches.set(zipUrl, task);
    return task;
  }

  private async fetchBinanceVisionZipRows(
    zipUrl: string,
  ): Promise<readonly (readonly string[])[]> {
    const res = await this.fetchBinanceVisionZipRowsWithStatus(zipUrl);
    return res.rows;
  }

  private listCompletedVisionMonthUrls(
    sinceTs: number,
    untilTs: number,
    currentMonthStartTs: number,
    buildUrl: (yyyy: string, mm: string) => string,
  ): string[] {
    const urls: string[] = [];
    const sinceDate = new Date(sinceTs);
    let year = sinceDate.getUTCFullYear();
    let month = sinceDate.getUTCMonth();
    let monthStartTs = Date.UTC(year, month, 1);

    while (monthStartTs < currentMonthStartTs && monthStartTs <= untilTs) {
      const yyyy = String(year);
      const mm = String(month + 1).padStart(2, "0");
      urls.push(buildUrl(yyyy, mm));
      month += 1;
      if (month === 12) {
        month = 0;
        year += 1;
      }
      monthStartTs = Date.UTC(year, month, 1);
    }
    return urls;
  }

  private async fetchVisionZipBatchedWithStatus(
    urls: readonly string[],
    concurrency: number,
  ): Promise<{
    readonly chunks: readonly (readonly (readonly string[])[])[];
    readonly hadFailure: boolean;
  }> {
    const out: (readonly (readonly string[])[])[] = [];
    let hadFailure = false;
    for (let i = 0; i < urls.length; i += concurrency) {
      const batch = urls.slice(i, i + concurrency);
      const chunkResults = await Promise.all(
        batch.map((zipUrl) => this.fetchBinanceVisionZipRowsWithStatus(zipUrl)),
      );
      for (const item of chunkResults) {
        if (item.failed) {
          hadFailure = true;
        }
        out.push(item.rows);
      }
    }
    return { chunks: out, hadFailure };
  }

  private async fetchVisionZipBatched(
    urls: readonly string[],
    concurrency: number,
  ): Promise<readonly (readonly (readonly string[])[])[]> {
    const res = await this.fetchVisionZipBatchedWithStatus(urls, concurrency);
    return res.chunks;
  }

  private putZipRowCache(zipUrl: string, rows: readonly (readonly string[])[]): void {
    if (this.zipRowCache.size >= BINANCE_ZIP_CACHE_LIMIT) {
      const oldestKey = this.zipRowCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.zipRowCache.delete(oldestKey);
      }
    }
    this.zipRowCache.set(zipUrl, rows);
  }

  async fetchHistoricalBars(
    instrument: Instrument,
    timeframe: Timeframe,
    options: HistoricalQueryOptions = {},
  ): Promise<readonly BarRecord[]> {
    const res = await this.fetchHistoricalBarsWithMeta(instrument, timeframe, options);
    return res.bars;
  }

  async fetchHistoricalBarsWithMeta(
    instrument: Instrument,
    timeframe: Timeframe,
    options: HistoricalQueryOptions = {},
  ): Promise<HistoricalBarsFetchResult> {
    // Raw Binance REST klines + data.binance.vision monthly ZIP archives
    const queryNowTs = this.now();
    const rawSymbol = toBinanceRawSymbol(instrument);
    const isSpot = instrument.contractType === "spot";
    const baseUrl = isSpot
      ? `${BINANCE_SPOT_BASE}/api/v3/klines`
      : `${BINANCE_FAPI_BASE}/fapi/v1/klines`;
    const tfMs = timeframeToMs(timeframe);
    const byTs = new Map<number, BarRecord>();
    const initialUntilTs = options.untilTs ?? queryNowTs;
    const sinceBound = options.sinceTs;
    let usedVisionFallback = false;

    let minArchiveTs = Number.MAX_SAFE_INTEGER;
    let maxArchiveTs = -1;
    const nowDate = new Date(queryNowTs);
    const currentMonthStartTs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1);
    const estimatedBars =
      sinceBound !== undefined && initialUntilTs >= sinceBound
        ? Math.ceil((initialUntilTs - sinceBound) / tfMs)
        : 0;
    const shouldCheckVisionArchive =
      BINANCE_VISION_DIRECT_TIMEFRAMES.has(timeframe) &&
      !(options.limit !== undefined && options.limit <= 1000) &&
      sinceBound !== undefined &&
      sinceBound <= initialUntilTs &&
      sinceBound < currentMonthStartTs &&
      (timeframe === "1m" ||
        estimatedBars > 900 ||
        queryNowTs - sinceBound > THIRTY_DAYS_MS ||
        initialUntilTs - sinceBound > THIRTY_DAYS_MS);

    let degraded = false;
    if (shouldCheckVisionArchive && sinceBound !== undefined) {
      const urls = this.listCompletedVisionMonthUrls(
        sinceBound,
        initialUntilTs,
        currentMonthStartTs,
        (yyyy, mm) =>
          isSpot
            ? `${BINANCE_VISION_BASE}/data/spot/monthly/klines/${rawSymbol}/${timeframe}/${rawSymbol}-${timeframe}-${yyyy}-${mm}.zip`
            : `${BINANCE_VISION_BASE}/data/futures/um/monthly/klines/${rawSymbol}/${timeframe}/${rawSymbol}-${timeframe}-${yyyy}-${mm}.zip`,
      );
      const visionRes = await this.fetchVisionZipBatchedWithStatus(urls, VISION_ZIP_CONCURRENCY);
      if (visionRes.hadFailure) {
        degraded = true;
      }
      const receiptTs = this.now();
      for (const csvRows of visionRes.chunks) {
        for (const cols of csvRows) {
          if (cols.length < 11) continue;
          const tsOpen = normalizeVisionKlineTs(cols[0]);
          if (tsOpen === null) continue;
          if (tsOpen < sinceBound || tsOpen > initialUntilTs) continue;
          if (barCloseTs(tsOpen, timeframe) > receiptTs) continue;
          if (tsOpen < minArchiveTs) minArchiveTs = tsOpen;
          if (tsOpen > maxArchiveTs) maxArchiveTs = tsOpen;
          byTs.set(
            tsOpen,
            normalizeOhlcvTuple(
              instrument,
              timeframe,
              [tsOpen, cols[1], cols[2], cols[3], cols[4], cols[5], cols[6], cols[7], cols[8], cols[9], cols[10]],
              receiptTs,
              true,
            ),
          );
        }
      }
    }

    const alignedSince =
      sinceBound !== undefined ? Math.ceil(sinceBound / tfMs) * tfMs : undefined;
    const latestClosedOpenTs = Math.floor(Math.min(initialUntilTs, queryNowTs - tfMs) / tfMs) * tfMs;
    const archiveCoversStart =
      byTs.size > 0 && alignedSince !== undefined && minArchiveTs <= alignedSince;
    const archiveFullyCovered =
      archiveCoversStart && maxArchiveTs >= latestClosedOpenTs;

    let startCursor = archiveCoversStart ? maxArchiveTs + tfMs : sinceBound;
    const fitsSingleForwardPage =
      startCursor !== undefined &&
      initialUntilTs >= startCursor &&
      Math.ceil((initialUntilTs - startCursor) / tfMs) <= 900;
    const useBackwardTail = options.limit !== undefined && !fitsSingleForwardPage;
    let endCursor = initialUntilTs;
    const maxPages = options.limit ? Math.max(1, Math.ceil(options.limit / 1000) + 1) : 200;

    let completedNormally = false;
    if (!archiveFullyCovered && (startCursor === undefined || startCursor <= initialUntilTs)) {
      for (let page = 0; page < maxPages; page += 1) {
        let pageLimit: number;
        let qs: URLSearchParams;
        if (useBackwardTail) {
          const remaining = Math.max(1, options.limit! - byTs.size);
          pageLimit = Math.min(1000, remaining + 2);
          qs = new URLSearchParams({
            symbol: rawSymbol,
            interval: timeframe,
            limit: String(pageLimit),
            endTime: String(endCursor),
          });
        } else {
          if (
            timeframe !== "1M" &&
            startCursor !== undefined &&
            (options.untilTs !== undefined || archiveCoversStart) &&
            initialUntilTs >= startCursor
          ) {
            const neededBars = Math.floor((initialUntilTs - startCursor) / tfMs) + 2;
            pageLimit = neededBars <= 99 ? 99 : neededBars <= 499 ? 499 : 1000;
          } else {
            pageLimit = 1000;
          }
          qs = new URLSearchParams({
            symbol: rawSymbol,
            interval: timeframe,
            limit: String(pageLimit),
          });
          if (startCursor !== undefined) {
            qs.set("startTime", String(startCursor));
          }
          if (options.untilTs !== undefined || archiveCoversStart) {
            qs.set("endTime", String(initialUntilTs));
          }
        }
        let rows: unknown;
        try {
          rows = await this.fetchBinanceJson(`${baseUrl}?${qs.toString()}`);
        } catch (err) {
          let fetchError: unknown = err;
          if (isSpot) {
            try {
              rows = await this.fetchBinanceJson(
                `${BINANCE_SPOT_VISION_API_BASE}/api/v3/klines?${qs.toString()}`,
              );
            } catch (spotErr) {
              fetchError = spotErr;
              rows = undefined;
            }
          }
          if (
            rows === undefined &&
            (fetchError instanceof ExchangeAccessBlockedError ||
              err instanceof ExchangeAccessBlockedError)
          ) {
            throw fetchError instanceof ExchangeAccessBlockedError ? fetchError : err;
          }
          if (rows === undefined) {
            usedVisionFallback = true;
            const fallbackBars = await this.fetchBinanceVisionFallbackBars(
              instrument,
              timeframe,
              startCursor ?? sinceBound,
              initialUntilTs,
              queryNowTs,
              options.limit,
              options.strictSince === true,
            );
            for (const bar of fallbackBars) {
              if (!byTs.has(bar.tsEvent)) {
                byTs.set(bar.tsEvent, bar);
              }
            }
            if (page === 0 && byTs.size === 0) {
              const detail =
                fetchError instanceof Error
                  ? fetchError.message
                  : String(fetchError ?? "");
              throw new Error(
                detail
                  ? `Failed to fetch Binance klines for ${rawSymbol}: ${detail}`
                  : `Failed to fetch Binance klines for ${rawSymbol}`,
              );
            }
            break;
          }
        }
        const receiptTs = this.now();
        if (!Array.isArray(rows) || rows.length === 0) {
          completedNormally = true;
          break;
        }

        let minTsInPage = Number.MAX_SAFE_INTEGER;
        let maxTsInPage = -1;
        for (const r of rows) {
          if (!Array.isArray(r) || typeof r[0] !== "number") continue;
          const tsOpen = r[0];
          if (tsOpen < minTsInPage) minTsInPage = tsOpen;
          if (tsOpen > maxTsInPage) maxTsInPage = tsOpen;
          if (tsOpen > initialUntilTs || barCloseTs(tsOpen, timeframe) > receiptTs) continue;
          if (useBackwardTail && startCursor !== undefined && tsOpen < startCursor) continue;
          if (!byTs.has(tsOpen)) {
            byTs.set(
              tsOpen,
              normalizeOhlcvTuple(
                instrument,
                timeframe,
                [r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10]],
                receiptTs,
                true,
              ),
            );
          }
        }

        if (useBackwardTail) {
          if (minTsInPage === Number.MAX_SAFE_INTEGER || rows.length < pageLimit) {
            completedNormally = true;
            break;
          }
          if (startCursor !== undefined && minTsInPage <= startCursor) {
            completedNormally = true;
            break;
          }
          if (options.limit !== undefined && byTs.size >= options.limit) {
            completedNormally = true;
            break;
          }
          const nextEndCursor = minTsInPage - 1;
          if (nextEndCursor < 0 || nextEndCursor >= endCursor) {
            completedNormally = true;
            break;
          }
          endCursor = nextEndCursor;
        } else {
          if (maxTsInPage < 0 || rows.length < pageLimit) {
            completedNormally = true;
            break;
          }
          if (startCursor === undefined) {
            completedNormally = true;
            break;
          }
          startCursor = maxTsInPage + tfMs;
          if (startCursor > initialUntilTs) {
            completedNormally = true;
            break;
          }
        }
      }
      if (!usedVisionFallback && !completedNormally) {
        degraded = true;
      }
    }

    const sorted = Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
    const result =
      options.limit !== undefined && sorted.length > options.limit
        ? sorted.slice(sorted.length - options.limit)
        : sorted;

    if (usedVisionFallback || degraded) {
      return {
        bars: result,
        coveredRanges: deriveCoverageFromBars(result),
        degraded: true,
      };
    }

    const finalFetchTs = this.now();
    const finalUntilTs = options.untilTs ?? finalFetchTs;
    const coveredEndTs = computeEligibleClosedEndTs(finalUntilTs, finalFetchTs, timeframe);
    const hitLimit = options.limit !== undefined && sorted.length >= options.limit;
    let coveredRanges: readonly BarCoverageInterval[];
    if (!hitLimit) {
      if (sinceBound !== undefined && sinceBound < coveredEndTs) {
        coveredRanges = [{ startTs: sinceBound, endTs: coveredEndTs }];
      } else if (result.length > 0 && result[0]!.tsEvent < coveredEndTs) {
        coveredRanges = [{ startTs: result[0]!.tsEvent, endTs: coveredEndTs }];
      } else {
        coveredRanges = deriveCoverageFromBars(result);
      }
    } else if (useBackwardTail) {
      coveredRanges =
        result.length > 0 && result[0]!.tsEvent < coveredEndTs
          ? [{ startTs: result[0]!.tsEvent, endTs: coveredEndTs }]
          : deriveCoverageFromBars(result);
    } else if (sorted.length > result.length) {
      coveredRanges =
        result.length > 0 && result[0]!.tsEvent < coveredEndTs
          ? [{ startTs: result[0]!.tsEvent, endTs: coveredEndTs }]
          : deriveCoverageFromBars(result);
    } else if (sinceBound !== undefined && result.length > 0) {
      const lastClose = barCloseTs(result[result.length - 1]!.tsEvent, timeframe);
      coveredRanges =
        sinceBound < lastClose
          ? [{ startTs: sinceBound, endTs: Math.min(lastClose, coveredEndTs) }]
          : deriveCoverageFromBars(result);
    } else {
      coveredRanges = deriveCoverageFromBars(result);
    }

    return {
      bars: result,
      coveredRanges,
      degraded: false,
    };
  }

  private async fetchBinanceVisionFallbackBars(
    instrument: Instrument,
    timeframe: Timeframe,
    sinceBound: number | undefined,
    untilTs: number,
    fetchTs: number,
    limit: number | undefined,
    strictSince = false,
  ): Promise<readonly BarRecord[]> {
    const rawSymbol = toBinanceRawSymbol(instrument);
    const marketPath = instrument.contractType === "spot" ? "spot" : "futures/um";
    const nowDate = new Date(fetchTs);
    const currentMonthStartTs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1);
    const currentUtcDayStartTs = Date.UTC(
      nowDate.getUTCFullYear(),
      nowDate.getUTCMonth(),
      nowDate.getUTCDate(),
    );
    const minMonthScanStart = Date.UTC(nowDate.getUTCFullYear() - 2, nowDate.getUTCMonth(), 1);

    const loadDirectVisionBars = async (
      tf: Timeframe,
      windowStart: number,
      windowEnd: number,
    ): Promise<BarRecord[]> => {
      if (windowEnd < windowStart) {
        return [];
      }
      const urls: string[] = [];
      const monthScanStart = Math.max(windowStart, minMonthScanStart);
      const startDate = new Date(monthScanStart);
      let year = startDate.getUTCFullYear();
      let month = startDate.getUTCMonth();
      let monthCursor = Date.UTC(year, month, 1);

      while (monthCursor < currentMonthStartTs && monthCursor <= windowEnd) {
        const yyyy = String(year);
        const mm = String(month + 1).padStart(2, "0");
        urls.push(
          `${BINANCE_VISION_BASE}/data/${marketPath}/monthly/klines/${rawSymbol}/${tf}/${rawSymbol}-${tf}-${yyyy}-${mm}.zip`,
        );
        month += 1;
        if (month === 12) {
          month = 0;
          year += 1;
        }
        monthCursor = Date.UTC(year, month, 1);
      }

      const alignedDayStart = Math.floor(windowStart / DAY_MS) * DAY_MS;
      let dayCursor = Math.max(currentMonthStartTs, alignedDayStart);
      while (dayCursor < currentUtcDayStartTs && dayCursor <= windowEnd) {
        const d = new Date(dayCursor);
        const yyyy = String(d.getUTCFullYear());
        const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
        const dd = String(d.getUTCDate()).padStart(2, "0");
        urls.push(
          `${BINANCE_VISION_BASE}/data/${marketPath}/daily/klines/${rawSymbol}/${tf}/${rawSymbol}-${tf}-${yyyy}-${mm}-${dd}.zip`,
        );
        dayCursor += DAY_MS;
      }

      const outByTs = new Map<number, BarRecord>();
      const batchSize = 8;
      for (let i = 0; i < urls.length; i += batchSize) {
        const batch = urls.slice(i, i + batchSize);
        const chunkResults = await Promise.all(
          batch.map((zipUrl) => this.fetchBinanceVisionZipRows(zipUrl)),
        );
        const receiptTs = this.now();
        for (const csvRows of chunkResults) {
          for (const cols of csvRows) {
            if (cols.length < 11) continue;
            const tsOpen = normalizeVisionKlineTs(cols[0]);
            if (tsOpen === null) continue;
            if (tsOpen < windowStart || tsOpen > windowEnd) continue;
            if (barCloseTs(tsOpen, tf) > receiptTs) continue;
            outByTs.set(
              tsOpen,
              normalizeOhlcvTuple(
                instrument,
                tf,
                [tsOpen, cols[1], cols[2], cols[3], cols[4], cols[5], cols[6], cols[7], cols[8], cols[9], cols[10]],
                receiptTs,
                true,
              ),
            );
          }
        }
      }

      return Array.from(outByTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
    };

    if (instrument.contractType === "spot" || BINANCE_VISION_DIRECT_TIMEFRAMES.has(timeframe)) {
      const effectiveLimit = limit ?? 200;
      const tfMs = timeframeToMs(timeframe);
      let windowStart: number;
      if (strictSince && sinceBound !== undefined) {
        if (sinceBound >= currentUtcDayStartTs) {
          return [];
        }
        windowStart = sinceBound;
      } else if (limit !== undefined) {
        const latestCompletedAnchor = Math.max(
          0,
          Math.min(untilTs, currentUtcDayStartTs - DAY_MS),
        );
        const visionTailStart = Math.max(0, latestCompletedAnchor - (effectiveLimit + 8) * tfMs);
        windowStart =
          sinceBound !== undefined ? Math.min(sinceBound, visionTailStart) : visionTailStart;
      } else {
        windowStart = sinceBound ?? Math.max(0, untilTs - (effectiveLimit + 8) * tfMs);
      }
      return loadDirectVisionBars(timeframe, windowStart, untilTs);
    }

    const bucketOpenForDaily = (dayTs: number): number => {
      if (timeframe === "3d") {
        return (
          Math.floor((dayTs - BINANCE_3D_EPOCH_OFFSET_MS) / THREE_DAYS_MS) * THREE_DAYS_MS +
          BINANCE_3D_EPOCH_OFFSET_MS
        );
      }
      if (timeframe === "1w") {
        return (
          Math.floor((dayTs - BINANCE_1W_EPOCH_OFFSET_MS) / WEEK_MS) * WEEK_MS +
          BINANCE_1W_EPOCH_OFFSET_MS
        );
      }
      const d = new Date(dayTs);
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    };

    if (strictSince && sinceBound !== undefined && sinceBound >= currentUtcDayStartTs) {
      return [];
    }

    const maxBars = Math.min(limit ?? 200, 72);
    const daysPerBar = timeframe === "3d" ? 3 : timeframe === "1w" ? 7 : 31;
    const defaultStart = Math.max(0, untilTs - (maxBars + 2) * daysPerBar * DAY_MS);
    const rawStart =
      strictSince && sinceBound !== undefined
        ? sinceBound
        : limit !== undefined && sinceBound !== undefined
          ? Math.min(sinceBound, defaultStart)
          : (sinceBound ?? defaultStart);
    const alignedStart = bucketOpenForDaily(rawStart);
    const dailyBars = await loadDirectVisionBars("1d", alignedStart, untilTs);
    if (dailyBars.length === 0) {
      return [];
    }
    const rollupReceiptTs = this.now();

    const grouped = new Map<number, BarRecord[]>();
    for (const bar of dailyBars) {
      const bOpen = bucketOpenForDaily(bar.tsEvent);
      let bucket = grouped.get(bOpen);
      if (!bucket) {
        bucket = [];
        grouped.set(bOpen, bucket);
      }
      bucket.push(bar);
    }

    const rolledUp: BarRecord[] = [];
    const sortedBucketKeys = Array.from(grouped.keys()).sort((a, b) => a - b);
    for (const bucketOpen of sortedBucketKeys) {
      if ((strictSince || limit === undefined) && sinceBound !== undefined && bucketOpen < sinceBound) continue;
      if (bucketOpen > untilTs) continue;
      const closeTs = barCloseTs(bucketOpen, timeframe);
      if (closeTs > rollupReceiptTs) continue;
      const group = grouped.get(bucketOpen)!;
      group.sort((a, b) => a.tsEvent - b.tsEvent);
      const expectedDays = Math.floor((closeTs - bucketOpen) / DAY_MS);
      if (group.length < expectedDays) continue;

      let high = group[0]!.high;
      let low = group[0]!.low;
      let volume = assertDecimalStr("0");
      let quoteVolume: DecimalStr | undefined;
      let takerBuyVolume: DecimalStr | undefined;
      let takerBuyQuoteVolume: DecimalStr | undefined;

      for (const b of group) {
        if (cmpDec(b.high, high) > 0) high = b.high;
        if (cmpDec(b.low, low) < 0) low = b.low;
        volume = addExchangeDecimal(volume, b.volume);
        if (b.quoteVolume !== undefined) {
          quoteVolume =
            quoteVolume === undefined
              ? b.quoteVolume
              : addExchangeDecimal(quoteVolume, b.quoteVolume);
        }
        if (b.takerBuyVolume !== undefined) {
          takerBuyVolume =
            takerBuyVolume === undefined
              ? b.takerBuyVolume
              : addExchangeDecimal(takerBuyVolume, b.takerBuyVolume);
        }
        if (b.takerBuyQuoteVolume !== undefined) {
          takerBuyQuoteVolume =
            takerBuyQuoteVolume === undefined
              ? b.takerBuyQuoteVolume
              : addExchangeDecimal(takerBuyQuoteVolume, b.takerBuyQuoteVolume);
        }
      }

      rolledUp.push(
        BarRecordSchema.parse({
          instrumentId: instrument.instrumentId,
          timeframe,
          tsEvent: bucketOpen,
          tsAvailable: rollupReceiptTs,
          open: group[0]!.open,
          high,
          low,
          close: group[group.length - 1]!.close,
          volume,
          ...(quoteVolume !== undefined ? { quoteVolume } : {}),
          ...(takerBuyVolume !== undefined ? { takerBuyVolume } : {}),
          ...(takerBuyQuoteVolume !== undefined ? { takerBuyQuoteVolume } : {}),
          isClosed: true,
        }),
      );
    }

    return rolledUp;
  }

  async fetchHistoricalDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    options: HistoricalQueryOptions = {},
  ): Promise<readonly DerivativeRecord[]> {
    if (instrument.contractType === "spot") {
      return [];
    }
    const want = new Set(kinds);
    const queryNowTs = this.now();
    const dedup = new Map<string, DerivativeRecord>();
    const putRecord = (rec: DerivativeRecord): void => {
      if (options.sinceTs !== undefined && rec.tsEvent < options.sinceTs) return;
      if (options.untilTs !== undefined && rec.tsEvent > options.untilTs) return;
      dedup.set(`${rec.kind}|${rec.granularity ?? ""}|${rec.tsEvent}`, rec);
    };
    const explicitGran = options.granularity;
    const explicitTf: Timeframe | undefined = isTimeframeValue(explicitGran)
      ? explicitGran
      : undefined;

    const rawHttpDerivTasks: Promise<void>[] = [];

    if (want.has("funding_rate")) {
      rawHttpDerivTasks.push(
        (async () => {
          const rawSymbol = toBinanceRawSymbol(instrument);
          const fetchPremiumIndex = async (): Promise<number | undefined> => {
            try {
              const prem = await this.fetchBinanceJson(
                `${BINANCE_FAPI_BASE}/fapi/v1/premiumIndex?symbol=${encodeURIComponent(rawSymbol)}`,
              );
              if (prem && typeof prem === "object") {
                const parsedNext = parseSafeInt(
                  (prem as { nextFundingTime?: unknown }).nextFundingTime,
                );
                if (parsedNext !== null) {
                  return parsedNext;
                }
              }
            } catch {
              // Non-fatal
            }
            return undefined;
          };

          interface RawFundingItem {
            readonly tsEvent: number;
            readonly value: DecimalStr;
            readonly receiptTs: number;
          }
          const fetchFundingHistoryRows = async (): Promise<readonly RawFundingItem[]> => {
            const items: RawFundingItem[] = [];
            if (options.sinceTs !== undefined) {
              const untilTs = options.untilTs ?? queryNowTs;
              let cursor = options.sinceTs;
              for (let page = 0; page < 100; page += 1) {
                const qs = new URLSearchParams({
                  symbol: rawSymbol,
                  startTime: String(cursor),
                  endTime: String(untilTs),
                  limit: "1000",
                });
                let rows: unknown;
                try {
                  rows = await this.fetchBinanceJson(
                    `${BINANCE_FAPI_BASE}/fapi/v1/fundingRate?${qs.toString()}`,
                  );
                } catch {
                  break;
                }
                const receiptTs = this.now();
                if (!Array.isArray(rows) || rows.length === 0) break;
                let maxTs = -1;
                for (const rawEntry of rows) {
                  if (!rawEntry || typeof rawEntry !== "object") continue;
                  const entry = rawEntry as { fundingTime?: unknown; fundingRate?: unknown };
                  const tsEvent = parseSafeInt(entry.fundingTime);
                  if (tsEvent === null || entry.fundingRate === undefined) continue;
                  if (tsEvent > maxTs) maxTs = tsEvent;
                  items.push({
                    tsEvent,
                    value: normalizeExchangeDecimal(entry.fundingRate),
                    receiptTs,
                  });
                }
                if (rows.length < 1000 || maxTs < 0 || maxTs >= untilTs) break;
                cursor = maxTs + 1;
              }
            } else {
              const limitVal = Math.min(options.limit ?? 1000, 1000);
              const qs = new URLSearchParams({
                symbol: rawSymbol,
                limit: String(limitVal),
              });
              if (options.untilTs !== undefined) {
                qs.set("endTime", String(options.untilTs));
              }
              try {
                const rows = await this.fetchBinanceJson(
                  `${BINANCE_FAPI_BASE}/fapi/v1/fundingRate?${qs.toString()}`,
                );
                const receiptTs = this.now();
                if (Array.isArray(rows)) {
                  for (const rawEntry of rows) {
                    if (!rawEntry || typeof rawEntry !== "object") continue;
                    const entry = rawEntry as { fundingTime?: unknown; fundingRate?: unknown };
                    const tsEvent = parseSafeInt(entry.fundingTime);
                    if (tsEvent === null || entry.fundingRate === undefined) continue;
                    items.push({
                      tsEvent,
                      value: normalizeExchangeDecimal(entry.fundingRate),
                      receiptTs,
                    });
                  }
                }
              } catch {
                // Non-fatal
              }
            }
            return items;
          };

          const [latestNextFundingTs, fundingItems] = await Promise.all([
            fetchPremiumIndex(),
            fetchFundingHistoryRows(),
          ]);
          for (const item of fundingItems) {
            putRecord(
              DerivativeRecordSchema.parse({
                instrumentId: instrument.instrumentId,
                kind: "funding_rate",
                granularity: "settlement",
                tsEvent: item.tsEvent,
                tsAvailable: item.receiptTs,
                value: item.value,
                ...(latestNextFundingTs !== undefined
                  ? { nextFundingTs: latestNextFundingTs }
                  : {}),
              }),
            );
          }
        })(),
      );
    }

    if (
      (want.has("mark_price") || want.has("index_price") || want.has("premium_index")) &&
      (explicitGran === undefined || explicitTf !== undefined)
    ) {
      rawHttpDerivTasks.push(
        (async () => {
          const rawSymbol = toBinanceRawSymbol(instrument);
          const untilTs = options.untilTs ?? queryNowTs;
          const sinceTs = options.sinceTs ?? untilTs - DAY_MS;
          const interval: Timeframe = explicitTf ?? (untilTs - sinceTs > 90 * DAY_MS ? "1h" : "5m");
          const needMark = want.has("mark_price") || want.has("premium_index");
          const needIndex = want.has("index_price") || want.has("premium_index");
          const nowDate = new Date(queryNowTs);
          const currentMonthStartTs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1);
          const intervalMs = timeframeToMs(interval);
          const alignedSince = Math.ceil(sinceTs / intervalMs) * intervalMs;
          const estimatedBars = untilTs >= sinceTs ? Math.ceil((untilTs - sinceTs) / intervalMs) : 0;
          const shouldCheckVision =
            BINANCE_VISION_DIRECT_TIMEFRAMES.has(interval) &&
            sinceTs < currentMonthStartTs &&
            sinceTs <= untilTs &&
            (estimatedBars > 900 ||
              queryNowTs - sinceTs > THIRTY_DAYS_MS ||
              untilTs - sinceTs > THIRTY_DAYS_MS);

          type SeriesEntry = { readonly val: DecimalStr; readonly receiptTs: number };
          const fetchSeries = async (
            pathStr: string,
            paramKey: "symbol" | "pair",
            visionSubdir: "markPriceKlines" | "indexPriceKlines",
          ): Promise<Map<number, SeriesEntry>> => {
            const out = new Map<number, SeriesEntry>();
            let cursor = sinceTs;

            if (shouldCheckVision) {
              const urls = this.listCompletedVisionMonthUrls(
                sinceTs,
                untilTs,
                currentMonthStartTs,
                (yyyy, mm) =>
                  `${BINANCE_VISION_BASE}/data/futures/um/monthly/${visionSubdir}/${rawSymbol}/${interval}/${rawSymbol}-${interval}-${yyyy}-${mm}.zip`,
              );
              const zipChunks = await this.fetchVisionZipBatched(urls, VISION_ZIP_CONCURRENCY);
              const receiptTs = this.now();
              let minArchiveTs = Number.MAX_SAFE_INTEGER;
              let maxArchiveTs = -1;
              for (const csvRows of zipChunks) {
                for (const cols of csvRows) {
                  if (cols.length < 5) continue;
                  const tsOpen = normalizeVisionKlineTs(cols[0]);
                  if (tsOpen === null || tsOpen < sinceTs || tsOpen > untilTs) continue;
                  if (barCloseTs(tsOpen, interval) > receiptTs) continue;
                  if (cols[4] === undefined) continue;
                  if (tsOpen < minArchiveTs) minArchiveTs = tsOpen;
                  if (tsOpen > maxArchiveTs) maxArchiveTs = tsOpen;
                  out.set(tsOpen, { val: normalizeExchangeDecimal(cols[4]), receiptTs });
                }
              }
              if (out.size > 0 && minArchiveTs <= alignedSince && maxArchiveTs >= 0) {
                cursor = maxArchiveTs + intervalMs;
              }
            }

            if (cursor <= untilTs) {
              for (let page = 0; page < 300; page += 1) {
                const qs = new URLSearchParams({
                  [paramKey]: rawSymbol,
                  interval,
                  startTime: String(cursor),
                  endTime: String(untilTs),
                  limit: "1000",
                });
                let rows: unknown;
                try {
                  rows = await this.fetchBinanceJson(`${BINANCE_FAPI_BASE}${pathStr}?${qs.toString()}`);
                } catch {
                  break;
                }
                const receiptTs = this.now();
                if (!Array.isArray(rows) || rows.length === 0) break;
                let maxTs = -1;
                for (const r of rows) {
                  if (!Array.isArray(r) || typeof r[0] !== "number") continue;
                  if (r[0] > maxTs) maxTs = r[0];
                  if (r[4] !== undefined && !out.has(r[0])) {
                    out.set(r[0], { val: normalizeExchangeDecimal(r[4]), receiptTs });
                  }
                }
                if (rows.length < 1000 || maxTs < 0 || maxTs >= untilTs) break;
                cursor = maxTs + intervalMs;
              }
            }
            return out;
          };

          const [markMap, indexMap] = await Promise.all([
            needMark
              ? fetchSeries("/fapi/v1/markPriceKlines", "symbol", "markPriceKlines")
              : Promise.resolve(new Map<number, SeriesEntry>()),
            needIndex
              ? fetchSeries("/fapi/v1/indexPriceKlines", "pair", "indexPriceKlines")
              : Promise.resolve(new Map<number, SeriesEntry>()),
          ]);

          if (want.has("mark_price")) {
            for (const [tsEvent, entry] of markMap) {
              putRecord(
                DerivativeRecordSchema.parse({
                  instrumentId: instrument.instrumentId,
                  kind: "mark_price",
                  granularity: interval,
                  tsEvent,
                  tsAvailable: entry.receiptTs,
                  value: alignPriceToTick(entry.val, instrument.priceTick),
                }),
              );
            }
          }
          if (want.has("index_price")) {
            for (const [tsEvent, entry] of indexMap) {
              putRecord(
                DerivativeRecordSchema.parse({
                  instrumentId: instrument.instrumentId,
                  kind: "index_price",
                  granularity: interval,
                  tsEvent,
                  tsAvailable: entry.receiptTs,
                  value: alignPriceToTick(entry.val, instrument.priceTick),
                }),
              );
            }
          }
          if (want.has("premium_index")) {
            for (const [tsEvent, markEntry] of markMap) {
              const idxEntry = indexMap.get(tsEvent);
              if (!idxEntry || cmpDec(idxEntry.val, assertDecimalStr("0")) <= 0) continue;
              const diff = subtractExchangeDecimal(markEntry.val, idxEntry.val);
              putRecord(
                DerivativeRecordSchema.parse({
                  instrumentId: instrument.instrumentId,
                  kind: "premium_index",
                  granularity: interval,
                  tsEvent,
                  tsAvailable: Math.max(markEntry.receiptTs, idxEntry.receiptTs),
                  value: divideExchangeDecimal(diff, idxEntry.val),
                }),
              );
            }
          }
        })(),
      );
    }

    const needVisionMetrics =
      want.has("open_interest") ||
      want.has("open_interest_value") ||
      want.has("top_long_short_position_ratio") ||
      want.has("top_long_short_account_ratio") ||
      want.has("global_long_short_ratio");
    const needStatsFromHttp =
      needVisionMetrics ||
      want.has("taker_buy_volume") ||
      want.has("taker_sell_volume");

    if (needStatsFromHttp) {
      const rawSymbol = toBinanceRawSymbol(instrument);
      const untilTs = options.untilTs ?? queryNowTs;
      const sinceTs = options.sinceTs ?? untilTs - DAY_MS;
      const liveWindowStart = queryNowTs - (THIRTY_DAYS_MS - DAY_MS);
      const recentBoundary = Math.max(sinceTs, liveWindowStart);
      const statsPeriod: Timeframe | null =
        explicitGran === undefined
          ? "5m"
          : explicitTf !== undefined
            ? toBinanceStatsPeriod(explicitTf)
            : null;
      const takerTf: Timeframe | null =
        explicitGran === undefined ? "5m" : explicitTf ?? null;

      const fetchVisionMetricsTask = async (): Promise<void> => {
        if (!(needVisionMetrics && statsPeriod === "5m" && sinceTs < liveWindowStart)) {
          return;
        }
        const archiveEnd = Math.min(untilTs, liveWindowStart);
        const startDay = Math.max(Math.floor(sinceTs / DAY_MS) * DAY_MS, MIN_VISION_METRICS_TS);
        const dayUrls: string[] = [];
        for (let dayTs = startDay; dayTs <= archiveEnd; dayTs += DAY_MS) {
          const d = new Date(dayTs);
          const dateStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
          dayUrls.push(
            `${BINANCE_VISION_BASE}/data/futures/um/daily/metrics/${rawSymbol}/${rawSymbol}-metrics-${dateStr}.zip`,
          );
        }
        for (let i = 0; i < dayUrls.length; i += VISION_METRICS_CONCURRENCY) {
          const batch = dayUrls.slice(i, i + VISION_METRICS_CONCURRENCY);
          const batchPayloads = await Promise.all(
            batch.map(async (zipUrl) => {
              const res = await this.fetchBinanceVisionZipRowsWithStatus(zipUrl);
              if (res.failed || res.rows.length === 0) return null;
              return { csvRows: res.rows, receiptTs: this.now() };
            }),
          );
          for (const payload of batchPayloads) {
            if (!payload) continue;
            for (const cols of payload.csvRows) {
              if (cols[0] === "create_time" || cols.length < 8) continue;
              const parsedMs = Date.parse(
                cols[0]!.includes("T") ? cols[0]! : `${cols[0]!.replace(" ", "T")}Z`,
              );
              if (!Number.isFinite(parsedMs) || parsedMs < sinceTs || parsedMs > untilTs) continue;
              // [create_time, symbol, sum_open_interest, sum_open_interest_value, count_toptrader_long_short_ratio, sum_toptrader_long_short_ratio, count_long_short_ratio, sum_taker_long_short_vol_ratio]
              const pushMetric = (kind: DerivativeKind, rawVal: string | undefined): void => {
                if (!want.has(kind) || !rawVal || !/^-?\d/.test(rawVal)) return;
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind,
                    granularity: "5m",
                    tsEvent: parsedMs,
                    tsAvailable: payload.receiptTs,
                    value: normalizeExchangeDecimal(rawVal),
                  }),
                );
              };
              pushMetric("open_interest", cols[2]);
              pushMetric("open_interest_value", cols[3]);
              pushMetric("top_long_short_account_ratio", cols[4]);
              pushMetric("top_long_short_position_ratio", cols[5]);
              pushMetric("global_long_short_ratio", cols[6]);
            }
          }
        }
      };

      const fetchTakerHistoryTask = async (): Promise<void> => {
        const takerSupportsStatsRest = takerTf !== null && BINANCE_STATS_PERIODS.has(takerTf);
        if (
          !(want.has("taker_buy_volume") || want.has("taker_sell_volume")) ||
          takerTf === null ||
          !(sinceTs < liveWindowStart || !takerSupportsStatsRest)
        ) {
          return;
        }
        const takerArchiveEnd = takerSupportsStatsRest ? Math.min(untilTs, liveWindowStart) : untilTs;
        const takerTfMs = timeframeToMs(takerTf);
        const nowDate = new Date(queryNowTs);
        const currentMonthStartTs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1);
        const alignedSince = Math.ceil(sinceTs / takerTfMs) * takerTfMs;
        const estimatedBars =
          takerArchiveEnd >= sinceTs ? Math.ceil((takerArchiveEnd - sinceTs) / takerTfMs) : 0;
        const shouldCheckTakerVision =
          BINANCE_VISION_DIRECT_TIMEFRAMES.has(takerTf) &&
          sinceTs < currentMonthStartTs &&
          sinceTs <= takerArchiveEnd &&
          (estimatedBars > 900 ||
            queryNowTs - sinceTs > THIRTY_DAYS_MS ||
            takerArchiveEnd - sinceTs > THIRTY_DAYS_MS);

        const recordTakerRow = (
          tsOpen: number,
          rawTotalVol: unknown,
          rawBuyVol: unknown,
          receiptTs: number,
        ): void => {
          if (
            tsOpen < sinceTs ||
            tsOpen > takerArchiveEnd ||
            barCloseTs(tsOpen, takerTf) > receiptTs
          ) {
            return;
          }
          if (rawTotalVol === undefined || rawBuyVol === undefined) return;
          const totalVol = normalizeExchangeDecimal(rawTotalVol as string | number);
          const buyVol = normalizeExchangeDecimal(rawBuyVol as string | number);
          const diff = subtractExchangeDecimal(totalVol, buyVol);
          const sellVol =
            cmpDec(diff, assertDecimalStr("0")) >= 0 ? diff : assertDecimalStr("0");
          if (want.has("taker_buy_volume")) {
            putRecord(
              DerivativeRecordSchema.parse({
                instrumentId: instrument.instrumentId,
                kind: "taker_buy_volume",
                granularity: takerTf,
                tsEvent: tsOpen,
                tsAvailable: receiptTs,
                value: buyVol,
              }),
            );
          }
          if (want.has("taker_sell_volume")) {
            putRecord(
              DerivativeRecordSchema.parse({
                instrumentId: instrument.instrumentId,
                kind: "taker_sell_volume",
                granularity: takerTf,
                tsEvent: tsOpen,
                tsAvailable: receiptTs,
                value: sellVol,
              }),
            );
          }
        };

        let cursor = sinceTs;
        if (shouldCheckTakerVision) {
          const urls = this.listCompletedVisionMonthUrls(
            sinceTs,
            takerArchiveEnd,
            currentMonthStartTs,
            (yyyy, mm) =>
              `${BINANCE_VISION_BASE}/data/futures/um/monthly/klines/${rawSymbol}/${takerTf}/${rawSymbol}-${takerTf}-${yyyy}-${mm}.zip`,
          );
          const zipChunks = await this.fetchVisionZipBatched(urls, VISION_ZIP_CONCURRENCY);
          const receiptTs = this.now();
          let minArchiveTs = Number.MAX_SAFE_INTEGER;
          let maxArchiveTs = -1;
          for (const csvRows of zipChunks) {
            for (const cols of csvRows) {
              if (cols.length < 10) continue;
              const tsOpen = normalizeVisionKlineTs(cols[0]);
              if (tsOpen === null || tsOpen < sinceTs || tsOpen > takerArchiveEnd) continue;
              if (barCloseTs(tsOpen, takerTf) > receiptTs) continue;
              if (tsOpen < minArchiveTs) minArchiveTs = tsOpen;
              if (tsOpen > maxArchiveTs) maxArchiveTs = tsOpen;
              recordTakerRow(tsOpen, cols[5], cols[9], receiptTs);
            }
          }
          if (minArchiveTs <= alignedSince && maxArchiveTs >= 0) {
            cursor = maxArchiveTs + takerTfMs;
          }
        }

        if (cursor <= takerArchiveEnd) {
          for (let page = 0; page < 300; page += 1) {
            const qs = new URLSearchParams({
              symbol: rawSymbol,
              interval: takerTf,
              startTime: String(cursor),
              endTime: String(takerArchiveEnd),
              limit: "1000",
            });
            let rows: unknown;
            try {
              rows = await this.fetchBinanceJson(
                `${BINANCE_FAPI_BASE}/fapi/v1/klines?${qs.toString()}`,
              );
            } catch {
              break;
            }
            const receiptTs = this.now();
            if (!Array.isArray(rows) || rows.length === 0) break;
            let maxTs = -1;
            for (const r of rows) {
              if (!Array.isArray(r)) continue;
              const tsOpen = parseSafeInt(r[0]);
              if (tsOpen === null) continue;
              if (tsOpen > maxTs) maxTs = tsOpen;
              recordTakerRow(tsOpen, r[5], r[9], receiptTs);
            }
            if (rows.length < 1000 || maxTs < cursor || maxTs >= takerArchiveEnd) break;
            cursor = maxTs + takerTfMs;
          }
        }
      };

      const fetchLiveRestStatsTask = async (): Promise<void> => {
        if (!(statsPeriod !== null && untilTs >= recentBoundary)) {
          return;
        }
        const period = statsPeriod;
        const periodMs = timeframeToMs(period);
        type StatsEntry = { readonly row: Record<string, unknown>; readonly receiptTs: number };
        const fetchFuturesStats = async (
          endpoint: string,
          minValidTs = 0,
        ): Promise<readonly StatsEntry[]> => {
          const effectiveStart = Math.max(recentBoundary, minValidTs);
          if (untilTs < effectiveStart) {
            return [];
          }
          const out: StatsEntry[] = [];
          let cursor = effectiveStart;
          for (let page = 0; page < 30; page += 1) {
            const qs = new URLSearchParams({
              symbol: rawSymbol,
              period,
              startTime: String(cursor),
              endTime: String(untilTs),
              limit: "500",
            });
            let data: unknown;
            try {
              data = await this.fetchBinanceJson(`${BINANCE_FAPI_BASE}${endpoint}?${qs.toString()}`);
            } catch {
              break;
            }
            const receiptTs = this.now();
            if (!Array.isArray(data) || data.length === 0) break;
            let maxTs = -1;
            for (const row of data) {
              if (!row || typeof row !== "object") continue;
              const rec = row as Record<string, unknown>;
              out.push({ row: rec, receiptTs });
              if (typeof rec.timestamp === "number" && rec.timestamp > maxTs) {
                maxTs = rec.timestamp;
              }
            }
            if (data.length < 500 || maxTs < cursor || maxTs >= untilTs) break;
            cursor = maxTs + periodMs;
          }
          return out;
        };

        await Promise.all([
          (async () => {
            if (!(want.has("open_interest") || want.has("open_interest_value"))) return;
            const entries = await fetchFuturesStats("/futures/data/openInterestHist", MIN_VISION_METRICS_TS);
            for (const { row: r, receiptTs } of entries) {
              if (typeof r.timestamp !== "number") continue;
              if (want.has("open_interest") && r.sumOpenInterest !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "open_interest",
                    granularity: period,
                    tsEvent: r.timestamp,
                    tsAvailable: receiptTs,
                    value: normalizeExchangeDecimal(r.sumOpenInterest),
                  }),
                );
              }
              if (want.has("open_interest_value") && r.sumOpenInterestValue !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "open_interest_value",
                    granularity: period,
                    tsEvent: r.timestamp,
                    tsAvailable: receiptTs,
                    value: normalizeExchangeDecimal(r.sumOpenInterestValue),
                  }),
                );
              }
            }
          })(),
          (async () => {
            if (!want.has("top_long_short_position_ratio")) return;
            const entries = await fetchFuturesStats("/futures/data/topLongShortPositionRatio", MIN_VISION_METRICS_TS);
            for (const { row: r, receiptTs } of entries) {
              if (typeof r.timestamp === "number" && r.longShortRatio !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "top_long_short_position_ratio",
                    granularity: period,
                    tsEvent: r.timestamp,
                    tsAvailable: receiptTs,
                    value: normalizeExchangeDecimal(r.longShortRatio),
                  }),
                );
              }
            }
          })(),
          (async () => {
            if (!want.has("top_long_short_account_ratio")) return;
            const entries = await fetchFuturesStats("/futures/data/topLongShortAccountRatio", MIN_VISION_METRICS_TS);
            for (const { row: r, receiptTs } of entries) {
              if (typeof r.timestamp === "number" && r.longShortRatio !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "top_long_short_account_ratio",
                    granularity: period,
                    tsEvent: r.timestamp,
                    tsAvailable: receiptTs,
                    value: normalizeExchangeDecimal(r.longShortRatio),
                  }),
                );
              }
            }
          })(),
          (async () => {
            if (!want.has("global_long_short_ratio")) return;
            const entries = await fetchFuturesStats("/futures/data/globalLongShortAccountRatio", MIN_VISION_METRICS_TS);
            for (const { row: r, receiptTs } of entries) {
              if (typeof r.timestamp === "number" && r.longShortRatio !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "global_long_short_ratio",
                    granularity: period,
                    tsEvent: r.timestamp,
                    tsAvailable: receiptTs,
                    value: normalizeExchangeDecimal(r.longShortRatio),
                  }),
                );
              }
            }
          })(),
          (async () => {
            if (!(want.has("taker_buy_volume") || want.has("taker_sell_volume"))) return;
            const entries = await fetchFuturesStats("/futures/data/takerlongshortRatio");
            for (const { row: r, receiptTs } of entries) {
              if (typeof r.timestamp !== "number") continue;
              if (want.has("taker_buy_volume") && r.buyVol !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "taker_buy_volume",
                    granularity: period,
                    tsEvent: r.timestamp,
                    tsAvailable: receiptTs,
                    value: normalizeExchangeDecimal(r.buyVol),
                  }),
                );
              }
              if (want.has("taker_sell_volume") && r.sellVol !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "taker_sell_volume",
                    granularity: period,
                    tsEvent: r.timestamp,
                    tsAvailable: receiptTs,
                    value: normalizeExchangeDecimal(r.sellVol),
                  }),
                );
              }
            }
          })(),
        ]);
      };

      rawHttpDerivTasks.push(
        fetchVisionMetricsTask(),
        fetchTakerHistoryTask(),
        fetchLiveRestStatsTask(),
      );
    }

    if (rawHttpDerivTasks.length > 0) {
      await Promise.all(rawHttpDerivTasks);
    }

    return Array.from(dedup.values()).sort(
      (a, b) =>
        a.tsEvent - b.tsEvent ||
        a.kind.localeCompare(b.kind) ||
        (a.granularity ?? "").localeCompare(b.granularity ?? ""),
    );
  }

  private getCombinedStreamMux(scope: "fapi" | "spot"): BinanceCombinedStreamMux {
    const existing = this.combinedMuxByScope.get(scope);
    if (existing) {
      return existing;
    }
    const url =
      scope === "spot" ? BINANCE_SPOT_COMBINED_WS_BASE : BINANCE_FSTREAM_COMBINED_WS_BASE;
    // The UI has one component per scope. Evidence on one shard cannot clear another's outage.
    const warnings = new Map<number, string>();
    const reportWarning = (shardId: number, detail: string): void => {
      this.health.recordComponentCheck({
        componentId: `feed:binance:combined_mux:${scope}`,
        sourceLayer: "data-foundation",
        status: "warn",
        venue: BINANCE_VENUE,
        streamKey: `binance:combined_mux:${scope}:${shardId}`,
        checkedTs: this.now(),
        message: `Binance combined stream shard ${shardId} error/disconnect: ${detail}`,
        details: { advisory: true },
      });
    };
    const clearWarning = (shardId: number): void => {
      if (!warnings.delete(shardId)) return;
      const remaining = warnings.entries().next().value;
      if (remaining) {
        reportWarning(...remaining);
        return;
      }
      this.health.recordComponentCheck({
        componentId: `feed:binance:combined_mux:${scope}`,
        sourceLayer: "data-foundation",
        status: "pass",
        venue: BINANCE_VENUE,
        streamKey: `binance:combined_mux:${scope}:${shardId}`,
        checkedTs: this.now(),
      });
    };
    const mux = new BinanceCombinedStreamMux({
      url,
      wsFactory: this.combinedStreamWsFactory,
      maxStreamsPerConnection: this.combinedStreamMaxStreams,
      controlPaceMs: this.combinedStreamControlPaceMs,
      maxConnectionLifetimeMs: this.combinedStreamMaxLifetimeMs,
      wsPingIntervalMs: this.wsPingIntervalMs,
      wsPongTimeoutMs: this.wsPongTimeoutMs,
      now: this.now,
      explicitProxyUrl: this.wsProxyUrl,
      onSocketError: ({ shardId, error }) => {
        const detail = extractWebSocketErrorMessage(error, error instanceof Error ? error.message : String(error));
        const blockedStatus = error instanceof ControlAckTimeoutError
          ? null
          : parseExchangeAccessBlockedStatus(detail) ?? parseExchangeAccessBlockedStatus(error);
        if (blockedStatus !== null) {
          const blockedErr = this.recordScopeAccessBlocked({
            scope,
            status: blockedStatus,
            detail,
            nowTs: this.now(),
          });
          const listeners = this.combinedMuxFatalListeners.get(scope);
          if (listeners) {
            for (const listener of Array.from(listeners)) {
              listener(blockedErr);
            }
          }
          return;
        }
        warnings.set(shardId, detail);
        reportWarning(shardId, detail);
      },
      onSocketActivity: clearWarning,
      onShardRemoved: clearWarning,
      onReconnect: ({ streamNames }) => {
        const listenersToRun: Array<{ readonly key: string; readonly cb: () => void }> = [];
        for (const name of streamNames) {
          const listenerKey = `${scope}:${name}`;
          this.combinedPreviewResets.get(listenerKey)?.forEach(reset => {
            try {
              reset();
            } catch {
              // Isolate single-stream reset failure
            }
          });
          this.combinedReconnectListeners.get(listenerKey)?.forEach(cb => {
            listenersToRun.push({ key: listenerKey, cb });
          });
        }
        const runSafe = (entry: { readonly key: string; readonly cb: () => void }): void => {
          if (!this.combinedReconnectListeners.get(entry.key)?.has(entry.cb)) {
            return;
          }
          try {
            entry.cb();
          } catch {
            // Isolate single-stream reconnect listener failure
          }
        };
        if (listenersToRun.length <= 2) {
          for (const entry of listenersToRun) {
            runSafe(entry);
          }
          return;
        }
        for (let i = 0; i < 2; i += 1) {
          runSafe(listenersToRun[i]!);
        }
        for (let i = 2; i < listenersToRun.length; i += 1) {
          const entry = listenersToRun[i]!;
          const delayMs = Math.floor(i / 2) * 75;
          const timer = setTimeout(() => {
            this.reconnectStaggerTimers.delete(timer);
            if (!this.closed) {
              runSafe(entry);
            }
          }, delayMs);
          timer.unref?.();
          this.reconnectStaggerTimers.add(timer);
        }
      },
    });
    this.combinedMuxByScope.set(scope, mux);
    return mux;
  }

  private processKlineEnvelope(
    parsed: unknown,
    instrument: Instrument,
    timeframe: Timeframe,
    rawSymbol: string,
    state: { currentOpenBar: BarRecord | null; lastClosedTsEvent: number; dirtyByTrade?: boolean },
    queue: MarketTickEvent[],
  ): boolean {
    if (!parsed || typeof parsed !== "object") return false;
    const envelope = parsed as { k?: unknown };
    if (!envelope.k || typeof envelope.k !== "object") return false;
    const k = envelope.k as {
      t?: unknown;
      T?: unknown;
      s?: unknown;
      i?: unknown;
      o?: unknown;
      h?: unknown;
      l?: unknown;
      c?: unknown;
      v?: unknown;
      n?: unknown;
      x?: unknown;
      q?: unknown;
      V?: unknown;
      Q?: unknown;
    };
    if (typeof k.s === "string" && k.s.toUpperCase() !== rawSymbol.toUpperCase()) {
      return false;
    }
    if (typeof k.i === "string" && k.i !== timeframe) {
      return false;
    }
    const tsOpen = parseSafeInt(k.t);
    if (tsOpen === null || tsOpen <= state.lastClosedTsEvent) {
      return false;
    }
    const tsAvailable = this.now();
    const isClosed = k.x === true;
    const tuple: readonly (number | string | undefined)[] = [
      tsOpen,
      k.o as string | number | undefined,
      k.h as string | number | undefined,
      k.l as string | number | undefined,
      k.c as string | number | undefined,
      k.v as string | number | undefined,
      k.T as number | string | undefined,
      k.q as string | number | undefined,
      k.n as number | string | undefined,
      k.V as string | number | undefined,
      k.Q as string | number | undefined,
    ];
    const candidate = normalizeOhlcvTuple(instrument, timeframe, tuple, tsAvailable, isClosed);
    let pushed = false;

    if (
      state.currentOpenBar &&
      tsOpen > state.currentOpenBar.tsEvent &&
      state.currentOpenBar.tsEvent > state.lastClosedTsEvent
    ) {
      const gapMs = tsOpen - state.currentOpenBar.tsEvent;
      if (gapMs === timeframeToMs(timeframe) && !state.dirtyByTrade) {
        const closedPrev: BarRecord = { ...state.currentOpenBar, isClosed: true, tsAvailable };
        state.lastClosedTsEvent = closedPrev.tsEvent;
        state.currentOpenBar = null;
        state.dirtyByTrade = false;
        queue.push({
          instrumentId: instrument.instrumentId,
          timeframe,
          tsEvent: closedPrev.tsEvent,
          tsAvailable,
          bar: closedPrev,
          isBarClosed: true,
        });
        pushed = true;
      } else {
        // Skipped across a gap/disconnect or mutated by trade/quote preview: drop unclosed preview instead of fabricating a close.
        state.currentOpenBar = null;
        state.dirtyByTrade = false;
      }
    }

    if (isClosed) {
      state.lastClosedTsEvent = candidate.tsEvent;
      state.currentOpenBar = null;
      state.dirtyByTrade = false;
      queue.push({
        instrumentId: instrument.instrumentId,
        timeframe,
        tsEvent: candidate.tsEvent,
        tsAvailable,
        bar: candidate,
        isBarClosed: true,
      });
      return true;
    }

    const wasDirtyByTrade = state.dirtyByTrade === true;
    state.dirtyByTrade = false;
    if (!state.currentOpenBar || !sameOhlcvBar(state.currentOpenBar, candidate)) {
      state.currentOpenBar = candidate;
      queue.push({
        instrumentId: instrument.instrumentId,
        timeframe,
        tsEvent: candidate.tsEvent,
        tsAvailable,
        bar: candidate,
        isBarClosed: false,
      });
      return true;
    }
    if (wasDirtyByTrade) {
      state.currentOpenBar = candidate;
    }
    return pushed;
  }

  async *streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
    callbacks?: BarStreamCallbacks,
  ): AsyncIterable<MarketTickEvent> {
    if (signal?.aborted || this.closed) {
      return;
    }
    const shouldUseMux =
      this.useCombinedStreams === true ||
      (this.useCombinedStreams !== false && this.klineWsFactory === undefined);
    if (shouldUseMux) {
      yield* this.streamBarsViaCombinedMux(instrument, timeframe, signal, callbacks);
      return;
    }

    yield* this.streamBarsViaNativeWs(instrument, timeframe, signal);
  }

  probeBarConnection(instrument: Instrument, timeframe: Timeframe): boolean {
    const scope = instrument.contractType === "spot" ? "spot" : "fapi";
    const mux = this.combinedMuxByScope.get(scope);
    const name = `${toBinanceRawSymbol(instrument).toLowerCase()}@kline_${timeframe}`;
    if (!mux?.probeSharedConnection(name)) return false;
    // An in-place recovery can skip the closing tick. Never finalize a pre-stall preview.
    this.combinedPreviewResets.get(`${scope}:${name}`)?.forEach(reset => reset());
    return true;
  }

  private async *streamBarsViaCombinedMux(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
    callbacks?: BarStreamCallbacks,
  ): AsyncIterable<MarketTickEvent> {
    const scope = instrument.contractType === "spot" ? "spot" : "fapi";
    this.throwIfScopeAccessBlocked(scope, `streamBars:${instrument.symbol}`);
    const rawSymbol = toBinanceRawSymbol(instrument);
    const streamName = `${rawSymbol.toLowerCase()}@kline_${timeframe}`;
    const mux = this.getCombinedStreamMux(scope);
    const queue: MarketTickEvent[] = [];
    const klineState: {
      currentOpenBar: BarRecord | null;
      lastClosedTsEvent: number;
      dirtyByTrade: boolean;
    } = {
      currentOpenBar: null,
      lastClosedTsEvent: -1,
      dirtyByTrade: false,
    };
    let wake: (() => void) | null = null;
    let fatalError: ExchangeAccessBlockedError | null = null;
    const notifyWake = (): void => {
      const fn = wake;
      wake = null;
      fn?.();
    };
    let scopeListeners = this.combinedMuxFatalListeners.get(scope);
    if (!scopeListeners) {
      scopeListeners = new Set();
      this.combinedMuxFatalListeners.set(scope, scopeListeners);
    }
    const onFatalError = (err: ExchangeAccessBlockedError): void => {
      fatalError = err;
      notifyWake();
    };
    scopeListeners.add(onFatalError);
    const key = `${scope}:${streamName}`;
    const resets = this.combinedPreviewResets.get(key) ?? new Set<() => void>();
    this.combinedPreviewResets.set(key, resets);
    let lastTradePreviewEmitTs = 0;
    let pendingTradePreviewTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingTradePreviewPending = false;
    const cancelPendingTradePreview = (): void => {
      pendingTradePreviewPending = false;
      if (pendingTradePreviewTimer !== null) {
        clearTimeout(pendingTradePreviewTimer);
        pendingTradePreviewTimer = null;
      }
    };
    const flushTradePreview = (): void => {
      if (pendingTradePreviewTimer !== null) {
        clearTimeout(pendingTradePreviewTimer);
        pendingTradePreviewTimer = null;
      }
      pendingTradePreviewPending = false;
      const latest = klineState.currentOpenBar;
      if (!latest || latest.isClosed || latest.tsEvent <= klineState.lastClosedTsEvent) {
        return;
      }
      lastTradePreviewEmitTs = this.now();
      queue.push({
        instrumentId: instrument.instrumentId,
        timeframe,
        tsEvent: latest.tsEvent,
        tsAvailable: latest.tsAvailable,
        bar: latest,
        isBarClosed: false,
      });
      notifyWake();
    };
    const resetPreview = (): void => {
      cancelPendingTradePreview();
      klineState.currentOpenBar = null;
      klineState.dirtyByTrade = false;
    };
    resets.add(resetPreview);
    const onReconnected = callbacks?.onReconnected;
    const reconnectListeners = onReconnected
      ? (this.combinedReconnectListeners.get(key) ?? new Set<() => void>())
      : null;
    if (onReconnected && reconnectListeners) {
      this.combinedReconnectListeners.set(key, reconnectListeners);
      reconnectListeners.add(onReconnected);
    }
    const unsubscribe = mux.subscribe(streamName, (data) => {
      try {
        const beforeLen = queue.length;
        if (this.processKlineEnvelope(data, instrument, timeframe, rawSymbol, klineState, queue)) {
          if (klineState.currentOpenBar === null || queue.length > beforeLen) {
            cancelPendingTradePreview();
          }
          notifyWake();
          return true;
        }
      } catch {
        // Ignore malformed frame
      }
      return false;
    });
    const unsubscribeQuote = this.enableTradeFormingBars
      ? mux.subscribe(`${rawSymbol.toLowerCase()}@${this.realtimeQuoteStream}`, (data) => {
          try {
            if (!data || typeof data !== "object") return false;
            const payload = data as Record<string, unknown>;
            if (
              typeof payload.s === "string" &&
              payload.s.toUpperCase() !== rawSymbol.toUpperCase()
            ) {
              return false;
            }
            let priceDec: DecimalStr | null = null;
            if (this.realtimeQuoteStream === "bookTicker") {
              const bid = parsePositiveTradeDecimal(payload.b);
              const ask = parsePositiveTradeDecimal(payload.a);
              if (bid !== null && ask !== null) {
                priceDec = divideExchangeDecimal(
                  addExchangeDecimal(bid, ask),
                  assertDecimalStr("2"),
                );
              }
            } else {
              if (payload.e !== undefined && payload.e !== "aggTrade") {
                return false;
              }
              priceDec = parsePositiveTradeDecimal(payload.p);
            }
            if (priceDec === null) {
              return false;
            }
            const openBar = klineState.currentOpenBar;
            if (!openBar || openBar.isClosed || openBar.tsEvent <= klineState.lastClosedTsEvent) {
              return true;
            }
            const tsAvailable = this.now();
            const eventTs = parseSafeInt(payload.T) ?? parseSafeInt(payload.E) ?? tsAvailable;
            if (eventTs < openBar.tsEvent || eventTs >= barCloseTs(openBar.tsEvent, timeframe)) {
              return true;
            }
            const nextHigh = maxDec(openBar.high, priceDec);
            const nextLow = minDec(openBar.low, priceDec);
            const nextClose = priceDec;
            if (
              nextHigh === openBar.high &&
              nextLow === openBar.low &&
              nextClose === openBar.close
            ) {
              return true;
            }
            klineState.currentOpenBar = {
              ...openBar,
              high: nextHigh,
              low: nextLow,
              close: nextClose,
              tsAvailable,
              isClosed: false,
            };
            klineState.dirtyByTrade = true;
            const throttleMs = this.tradeFormingThrottleMs;
            if (throttleMs <= 0 || tsAvailable - lastTradePreviewEmitTs >= throttleMs) {
              flushTradePreview();
            } else {
              pendingTradePreviewPending = true;
              if (pendingTradePreviewTimer === null) {
                pendingTradePreviewTimer = setTimeout(() => {
                  pendingTradePreviewTimer = null;
                  if (pendingTradePreviewPending && !signal?.aborted && !this.closed) {
                    flushTradePreview();
                  }
                }, throttleMs - (tsAvailable - lastTradePreviewEmitTs));
                pendingTradePreviewTimer.unref?.();
              }
            }
            return true;
          } catch {
            return false;
          }
        })
      : null;
    signal?.addEventListener("abort", notifyWake, { once: true });
    this.closeController.signal.addEventListener("abort", notifyWake, { once: true });

    try {
      while (!signal?.aborted && !this.closed) {
        if (fatalError !== null) {
          throw fatalError;
        }
        while (queue.length > 0) {
          const next = queue.shift()!;
          yield next;
          if (signal?.aborted || this.closed) return;
        }
        if (fatalError !== null) {
          throw fatalError;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      cancelPendingTradePreview();
      unsubscribeQuote?.();
      unsubscribe();
      scopeListeners.delete(onFatalError);
      resets.delete(resetPreview);
      if (resets.size === 0) this.combinedPreviewResets.delete(key);
      if (onReconnected && reconnectListeners) {
        reconnectListeners.delete(onReconnected);
        if (reconnectListeners.size === 0) this.combinedReconnectListeners.delete(key);
      }
      signal?.removeEventListener("abort", notifyWake);
      this.closeController.signal.removeEventListener("abort", notifyWake);
    }
  }

  private async *streamBarsViaNativeWs(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
  ): AsyncIterable<MarketTickEvent> {
    const scope = instrument.contractType === "spot" ? "spot" : "fapi";
    this.throwIfScopeAccessBlocked(scope, `streamBars:${instrument.symbol}`);
    const rawSymbol = toBinanceRawSymbol(instrument);
    const baseWs =
      instrument.contractType === "spot" ? BINANCE_SPOT_WS_BASE : BINANCE_FSTREAM_WS_BASE;
    const url = `${baseWs}/${rawSymbol.toLowerCase()}@kline_${timeframe}`;
    const factory =
      this.klineWsFactory ??
      ((wsUrl: string) =>
        createProxiedWebSocket(wsUrl, {
          explicitProxy: this.wsProxyUrl,
        }) as unknown as WebSocketLike);
    const socket = factory(url);
    const queue: MarketTickEvent[] = [];
    let wake: (() => void) | null = null;
    let currentOpenBar: BarRecord | null = null;
    let lastClosedTsEvent = -1;

    const notifyWake = (): void => {
      const fn = wake;
      wake = null;
      fn?.();
    };

    const onMessage = (event: unknown): void => {
      try {
        const msgEvent = event as { data?: unknown };
        const parsed = parseWsMessageJson(msgEvent?.data);
        if (!parsed || typeof parsed !== "object") return;
        const envelope = parsed as { k?: unknown };
        if (!envelope.k || typeof envelope.k !== "object") return;
        const k = envelope.k as {
          t?: unknown;
          T?: unknown;
          s?: unknown;
          i?: unknown;
          o?: unknown;
          h?: unknown;
          l?: unknown;
          c?: unknown;
          v?: unknown;
          n?: unknown;
          x?: unknown;
          q?: unknown;
          V?: unknown;
          Q?: unknown;
        };
        if (typeof k.s === "string" && k.s.toUpperCase() !== rawSymbol.toUpperCase()) {
          return;
        }
        if (typeof k.i === "string" && k.i !== timeframe) {
          return;
        }
        const tsOpen = parseSafeInt(k.t);
        if (tsOpen === null || tsOpen <= lastClosedTsEvent) {
          return;
        }
        const tsAvailable = this.now();
        const isClosed = k.x === true;
        const tuple: readonly (number | string | undefined)[] = [
          tsOpen,
          k.o as string | number | undefined,
          k.h as string | number | undefined,
          k.l as string | number | undefined,
          k.c as string | number | undefined,
          k.v as string | number | undefined,
          k.T as number | string | undefined,
          k.q as string | number | undefined,
          k.n as number | string | undefined,
          k.V as string | number | undefined,
          k.Q as string | number | undefined,
        ];
        const candidate = normalizeOhlcvTuple(instrument, timeframe, tuple, tsAvailable, isClosed);

        if (
          currentOpenBar &&
          tsOpen > currentOpenBar.tsEvent &&
          currentOpenBar.tsEvent > lastClosedTsEvent
        ) {
          const closedPrev: BarRecord = { ...currentOpenBar, isClosed: true, tsAvailable };
          lastClosedTsEvent = closedPrev.tsEvent;
          currentOpenBar = null;
          queue.push({
            instrumentId: instrument.instrumentId,
            timeframe,
            tsEvent: closedPrev.tsEvent,
            tsAvailable,
            bar: closedPrev,
            isBarClosed: true,
          });
        }

        if (isClosed) {
          lastClosedTsEvent = candidate.tsEvent;
          currentOpenBar = null;
          queue.push({
            instrumentId: instrument.instrumentId,
            timeframe,
            tsEvent: candidate.tsEvent,
            tsAvailable,
            bar: candidate,
            isBarClosed: true,
          });
          notifyWake();
          return;
        }

        if (!currentOpenBar || !sameOhlcvBar(currentOpenBar, candidate)) {
          currentOpenBar = candidate;
          queue.push({
            instrumentId: instrument.instrumentId,
            timeframe,
            tsEvent: candidate.tsEvent,
            tsAvailable,
            bar: candidate,
            isBarClosed: false,
          });
          notifyWake();
        } else if (queue.length > 0) {
          notifyWake();
        }
      } catch {
        // Ignore malformed frame
      }
    };

    const session = bindManagedNativeWebSocket({
      socket,
      activeSockets: this.activeKlineSockets,
      signal,
      isFeedClosed: () => this.closed,
      label: "Binance kline",
      onMessage,
      onSignalOrStateChange: () => notifyWake(),
      wsPingIntervalMs: this.wsPingIntervalMs,
      wsPongTimeoutMs: this.wsPongTimeoutMs,
    });

    try {
      while (!signal?.aborted && !this.closed) {
        while (queue.length > 0) {
          const next = queue.shift()!;
          yield next;
          if (signal?.aborted || this.closed) return;
        }
        const err = session.getError();
        if (err) {
          const blockedStatus = parseExchangeAccessBlockedStatus(err);
          if (blockedStatus !== null) {
            throw this.recordScopeAccessBlocked({
              scope,
              status: blockedStatus,
              detail: err instanceof Error ? err.message : String(err),
              nowTs: this.now(),
            });
          }
          throw err;
        }
        if (session.isClosed()) {
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      session.dispose();
    }
  }

  protected openMarkPriceWebSocket(url: string): WebSocketLike {
    if (this.markPriceWsFactory) {
      return this.markPriceWsFactory(url);
    }
    return createProxiedWebSocket(url, {
      explicitProxy: this.wsProxyUrl,
    }) as unknown as WebSocketLike;
  }

  async *streamDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord> {
    if (instrument.contractType === "spot" || signal?.aborted || this.closed) {
      return;
    }
    this.throwIfScopeAccessBlocked("fapi", `streamDerivatives:${instrument.symbol}`);
    const want = new Set(kinds);
    const streamController = new AbortController();
    const streamSignal = streamController.signal;
    const queue: DerivativeRecord[] = [];
    let wake: (() => void) | null = null;
    let drainWake: (() => void) | null = null;
    let streamError: unknown = null;
    const notifyWake = (): void => {
      const fn = wake;
      wake = null;
      fn?.();
    };
    const notifyDrain = (): void => {
      const fn = drainWake;
      drainWake = null;
      fn?.();
    };
    const waitForDrain = async (): Promise<void> => {
      while (queue.length > 0 && !streamSignal.aborted) {
        await new Promise<void>((resolve) => {
          drainWake = resolve;
        });
      }
    };
    const pushItem = (rec: DerivativeRecord): void => {
      if (streamSignal.aborted) return;
      queue.push(rec);
      notifyWake();
    };
    let lastObservedNextFundingTs: number | undefined;
    let lastSettledFundingTs = 0;
    let fundingRolloverPending = false;
    let fundingWake: (() => void) | null = null;
    const notifyFundingWake = (): void => {
      const fn = fundingWake;
      fundingWake = null;
      fn?.();
    };

    const emitMarkPriceUpdate = (params: {
      readonly markRaw: string | number | undefined;
      readonly indexRaw: string | number | undefined;
      readonly fundingRaw: string | number | undefined;
      readonly nextFundingTs: number | undefined;
      readonly tsEvent: number;
      readonly tsAvailable: number;
    }): void => {
      const { markRaw, indexRaw, fundingRaw, nextFundingTs, tsEvent, tsAvailable } = params;
      let markDec: DecimalStr | null = null;
      let indexDec: DecimalStr | null = null;

      const hasValue = (raw: string | number | undefined): raw is string | number =>
        raw !== undefined && raw !== null && (typeof raw !== "string" || raw.trim().length > 0);

      if (hasValue(markRaw)) {
        markDec = normalizeExchangeDecimal(markRaw);
        if (want.has("mark_price")) {
          pushItem(
            DerivativeRecordSchema.parse({
              instrumentId: instrument.instrumentId,
              kind: "mark_price",
              tsEvent,
              tsAvailable,
              value: markDec,
            }),
          );
        }
      }
      if (hasValue(indexRaw)) {
        indexDec = normalizeExchangeDecimal(indexRaw);
        if (want.has("index_price")) {
          pushItem(
            DerivativeRecordSchema.parse({
              instrumentId: instrument.instrumentId,
              kind: "index_price",
              tsEvent,
              tsAvailable,
              value: indexDec,
            }),
          );
        }
      }
      if (
        want.has("premium_index") &&
        markDec !== null &&
        indexDec !== null &&
        cmpDec(indexDec, assertDecimalStr("0")) > 0
      ) {
        const diff = subtractExchangeDecimal(markDec, indexDec);
        pushItem(
          DerivativeRecordSchema.parse({
            instrumentId: instrument.instrumentId,
            kind: "premium_index",
            tsEvent,
            tsAvailable,
            value: divideExchangeDecimal(diff, indexDec),
          }),
        );
      }
      if (want.has("funding_rate") && hasValue(fundingRaw)) {
        if (nextFundingTs !== undefined) {
          if (
            lastObservedNextFundingTs !== undefined &&
            nextFundingTs > lastObservedNextFundingTs
          ) {
            fundingRolloverPending = true;
            notifyFundingWake();
          }
          if (
            lastObservedNextFundingTs === undefined ||
            nextFundingTs > lastObservedNextFundingTs
          ) {
            lastObservedNextFundingTs = nextFundingTs;
          }
        }
        pushItem(
          DerivativeRecordSchema.parse({
            instrumentId: instrument.instrumentId,
            kind: "funding_rate",
            granularity: "predicted",
            tsEvent,
            tsAvailable,
            value: normalizeExchangeDecimal(fundingRaw),
            ...(nextFundingTs !== undefined ? { nextFundingTs } : {}),
          }),
        );
      }
    };

    const tasks: Promise<void>[] = [];
    const needWsMarkLoop =
      want.has("mark_price") ||
      want.has("index_price") ||
      want.has("premium_index") ||
      want.has("funding_rate");
    if (needWsMarkLoop) {
      tasks.push(
        (async () => {
          const rawSymbol = toBinanceRawSymbol(instrument);
          const streamName = `${rawSymbol.toLowerCase()}@markPrice@1s`;
          const handleMarkPricePayload = (rawParsed: unknown): boolean => {
            if (streamSignal.aborted || this.closed) return false;
            try {
              if (!rawParsed || typeof rawParsed !== "object") return false;
              const outer = rawParsed as { e?: unknown; data?: unknown };
              const payload =
                outer.e === undefined && outer.data && typeof outer.data === "object"
                  ? (outer.data as Record<string, unknown>)
                  : (rawParsed as Record<string, unknown>);
              if (
                payload.e !== undefined &&
                payload.e !== "markPriceUpdate" &&
                payload.e !== "markPrice"
              ) {
                return false;
              }
              if (
                typeof payload.s === "string" &&
                payload.s.toUpperCase() !== rawSymbol.toUpperCase()
              ) {
                return false;
              }
              const tsAvailable = this.now();
              const tsEvent = parseSafeInt(payload.E) ?? tsAvailable;
              emitMarkPriceUpdate({
                markRaw: payload.p as string | number | undefined,
                indexRaw: payload.i as string | number | undefined,
                fundingRaw: payload.r as string | number | undefined,
                nextFundingTs: parseSafeInt(payload.T) ?? undefined,
                tsEvent,
                tsAvailable,
              });
              return true;
            } catch {
              return false;
            }
          };

          const shouldUseMuxForMarkPrice =
            this.useCombinedStreams === true ||
            (this.useCombinedStreams !== false && this.markPriceWsFactory === undefined);

          if (shouldUseMuxForMarkPrice) {
            const mux = this.getCombinedStreamMux("fapi");
            let done = false;
            let resolveDone: (() => void) | null = null;
            const finish = (): void => {
              if (done) return;
              done = true;
              const fn = resolveDone;
              resolveDone = null;
              fn?.();
            };

            let scopeListeners = this.combinedMuxFatalListeners.get("fapi");
            if (!scopeListeners) {
              scopeListeners = new Set();
              this.combinedMuxFatalListeners.set("fapi", scopeListeners);
            }
            const onFatalError = (err: ExchangeAccessBlockedError): void => {
              if (!streamSignal.aborted && !this.closed) {
                streamError = err;
                streamController.abort();
                notifyWake();
                notifyDrain();
              }
              finish();
            };
            scopeListeners.add(onFatalError);

            const unsubscribe = mux.subscribe(streamName, (data) => handleMarkPricePayload(data));
            streamSignal.addEventListener("abort", finish, { once: true });
            this.closeController.signal.addEventListener("abort", finish, { once: true });

            try {
              if (!done && !streamSignal.aborted && !this.closed) {
                await new Promise<void>((resolve) => {
                  resolveDone = resolve;
                });
              }
            } finally {
              unsubscribe();
              scopeListeners.delete(onFatalError);
              streamSignal.removeEventListener("abort", finish);
              this.closeController.signal.removeEventListener("abort", finish);
            }
            return;
          }

          const url = `${BINANCE_FSTREAM_WS_BASE}/${streamName}`;
          const socket = this.openMarkPriceWebSocket(url);

          let done = false;
          let resolveDone: (() => void) | null = null;
          const finish = (): void => {
            if (done) return;
            done = true;
            const fn = resolveDone;
            resolveDone = null;
            fn?.();
          };

          const onMessage = (event: unknown): void => {
            if (streamSignal.aborted || this.closed) return;
            try {
              const msgEvent = event as { data?: unknown };
              const parsed = parseWsMessageJson(msgEvent?.data);
              handleMarkPricePayload(parsed);
            } catch {
              // Ignore malformed frame
            }
          };

          const session = bindManagedNativeWebSocket({
            socket,
            activeSockets: this.activeMarkPriceSockets,
            signal: streamSignal,
            isFeedClosed: () => this.closed,
            label: "Binance markPrice",
            onMessage,
            wsPingIntervalMs: this.wsPingIntervalMs,
            wsPongTimeoutMs: this.wsPongTimeoutMs,
            onSignalOrStateChange: (fatalError) => {
              if (fatalError && !streamSignal.aborted && !this.closed) {
                const blockedStatus = parseExchangeAccessBlockedStatus(fatalError);
                streamError =
                  blockedStatus !== null
                    ? this.recordScopeAccessBlocked({
                        scope: "fapi",
                        status: blockedStatus,
                        detail:
                          fatalError instanceof Error ? fatalError.message : String(fatalError),
                        nowTs: this.now(),
                      })
                    : fatalError;
                streamController.abort();
                notifyWake();
                notifyDrain();
              }
              finish();
            },
          });

          try {
            if (!done && !session.isClosed() && !streamSignal.aborted) {
              await new Promise<void>((resolve) => {
                resolveDone = resolve;
              });
            }
          } finally {
            session.dispose();
          }
        })(),
      );
    }

    if (want.has("open_interest")) {
      tasks.push(
        (async () => {
          const rawSymbol = toBinanceRawSymbol(instrument);
          while (!streamSignal.aborted) {
            if (this.accessBlockedByScope.fapi !== null) {
              streamError = this.toAccessBlockedError("fapi", this.accessBlockedByScope.fapi);
              streamController.abort();
              notifyWake();
              notifyDrain();
              break;
            }
            const pollStartTs = this.now();
            if (pollStartTs >= this.rateLimitedUntilByScope.fapi) {
              try {
                const oiRes = (await this.fetchBinanceJson(
                  `${BINANCE_FAPI_BASE}/fapi/v1/openInterest?symbol=${encodeURIComponent(rawSymbol)}`,
                  streamSignal,
                  { isBatch: false },
                )) as { openInterest?: string; time?: number };
                const oiReceiptTs = this.now();
                const tsEvent = typeof oiRes.time === "number" ? oiRes.time : oiReceiptTs;
                if (oiRes.openInterest !== undefined) {
                  pushItem(
                    DerivativeRecordSchema.parse({
                      instrumentId: instrument.instrumentId,
                      kind: "open_interest",
                      tsEvent,
                      tsAvailable: oiReceiptTs,
                      value: normalizeExchangeDecimal(oiRes.openInterest),
                    }),
                  );
                  await waitForDrain();
                }
                if (this.derivPollWarnedInstruments.delete(instrument.instrumentId)) {
                  this.health.recordComponentCheck({
                    componentId: `feed:binance:deriv_poll:${instrument.instrumentId}`,
                    sourceLayer: "data-foundation",
                    status: "pass",
                    venue: BINANCE_VENUE,
                    instrumentId: instrument.instrumentId,
                    streamKey: `deriv:${instrument.instrumentId}`,
                    checkedTs: this.now(),
                  });
                }
              } catch (err) {
                if (streamSignal.aborted || this.closed) {
                  break;
                }
                if (err instanceof ExchangeAccessBlockedError) {
                  streamError = err;
                  streamController.abort();
                  notifyWake();
                  notifyDrain();
                  break;
                }
                this.derivPollWarnedInstruments.add(instrument.instrumentId);
                const detail = err instanceof Error ? err.message : String(err);
                this.health.recordComponentCheck({
                  componentId: `feed:binance:deriv_poll:${instrument.instrumentId}`,
                  sourceLayer: "data-foundation",
                  status: "warn",
                  venue: BINANCE_VENUE,
                  instrumentId: instrument.instrumentId,
                  streamKey: `deriv:${instrument.instrumentId}`,
                  checkedTs: this.now(),
                  message: `Binance derivative REST poll failed: ${detail}`,
                  details: { advisory: true, auxiliaryDerivativePoll: true },
                });
              }
            }
            if (streamSignal.aborted) break;
            await sleepWithAbort(this.derivPollIntervalMs, streamSignal);
          }
        })(),
      );
    }

    const periodicKinds = (
      [
        "open_interest_value",
        "top_long_short_position_ratio",
        "top_long_short_account_ratio",
        "global_long_short_ratio",
      ] as const
    ).filter((k) => want.has(k));

    if (periodicKinds.length > 0) {
      tasks.push(
        runPeriodicDerivPoller({
          instrumentId: instrument.instrumentId,
          venue: BINANCE_VENUE,
          componentId: `feed:binance:deriv_periodic_poll:${instrument.instrumentId}`,
          errorPrefix: "Binance",
          periodicKinds,
          signal: streamSignal,
          now: this.now,
          health: this.health,
          bucketMs: this.periodicDerivBucketMs,
          settleDelayMs: this.periodicDerivSettleDelayMs,
          canPoll: (pollStartTs) =>
            this.accessBlockedByScope.fapi === null &&
            pollStartTs >= this.rateLimitedUntilByScope.fapi,
          fetchRecent: (sinceTs, untilTs) =>
            this.fetchHistoricalDerivatives(instrument, periodicKinds, { sinceTs, untilTs }),
          onItem: pushItem,
          onBatchComplete: () => waitForDrain(),
        }),
      );
    }

    if (want.has("funding_rate")) {
      tasks.push(
        (async () => {
          const onStreamAbort = () => notifyFundingWake();
          streamSignal.addEventListener("abort", onStreamAbort, { once: true });
          try {
            while (!streamSignal.aborted) {
              // Wait first for a nextFundingTs rollover or the periodic settlement interval;
              // never issue an immediate REST fetch at t=0ms on stream startup.
              if (!fundingRolloverPending) {
                await new Promise<void>((resolve) => {
                  let settled = false;
                  const finish = () => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    if (fundingWake === finish) {
                      fundingWake = null;
                    }
                    resolve();
                  };
                  const timer = setTimeout(finish, this.fundingSettlementPollIntervalMs);
                  timer.unref?.();
                  fundingWake = finish;
                });
              }
              if (streamSignal.aborted || this.closed) break;

              if (fundingRolloverPending) {
                fundingRolloverPending = false;
                if (this.fundingSettlementDelayMs > 0) {
                  await this.sleepFn(this.fundingSettlementDelayMs, streamSignal);
                }
                if (streamSignal.aborted || this.closed) break;
              }

              if (this.accessBlockedByScope.fapi !== null) {
                continue;
              }
              const nowTs = this.now();
              if (nowTs < this.rateLimitedUntilByScope.fapi) {
                continue;
              }
              try {
                const rows = await this.fetchHistoricalDerivatives(instrument, ["funding_rate"], {
                  sinceTs:
                    lastSettledFundingTs > 0 ? lastSettledFundingTs + 1 : nowTs - 24 * 3_600_000,
                  untilTs: nowTs,
                  limit: 5,
                });
                const settledRows = rows
                  .filter(
                    (r) =>
                      r.kind === "funding_rate" &&
                      r.granularity === "settlement" &&
                      r.tsEvent > lastSettledFundingTs,
                  )
                  .sort((a, b) => a.tsEvent - b.tsEvent);
                for (const rec of settledRows) {
                  lastSettledFundingTs = rec.tsEvent;
                  pushItem(rec);
                }
                if (settledRows.length > 0) {
                  await waitForDrain();
                }
              } catch {
                // Non-fatal: settled funding poller retries on next rollover or interval
              }
            }
          } finally {
            streamSignal.removeEventListener("abort", onStreamAbort);
          }
        })(),
      );
    }

    if (tasks.length === 0) {
      return;
    }

    const onAbort = () => {
      streamController.abort();
      notifyFundingWake();
      notifyWake();
      notifyDrain();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      while (!signal?.aborted) {
        while (queue.length > 0) {
          const next = queue.shift()!;
          yield next;
          if (signal?.aborted) return;
        }
        notifyDrain();
        if (streamError) {
          throw streamError;
        }
        if (streamSignal.aborted) {
          break;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      if (streamError && !signal?.aborted) {
        throw streamError;
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      streamController.abort();
      notifyDrain();
      await Promise.allSettled(tasks);
    }
  }

  async fetchMarketTickerSnapshots(
    venue: string,
    signal?: AbortSignal,
  ): Promise<readonly MarketTickerSnapshot[]> {
    if (venue !== BINANCE_VENUE || signal?.aborted || this.closed) {
      return [];
    }
    this.throwIfScopeAccessBlocked("fapi", "fetchMarketTickerSnapshots");
    const [tickersRaw, premiumRaw] = await Promise.all([
      this.fetchBinanceJson(`${BINANCE_FAPI_BASE}/fapi/v1/ticker/24hr`, signal, {
        isBatch: false,
      }),
      this.fetchBinanceJson(`${BINANCE_FAPI_BASE}/fapi/v1/premiumIndex`, signal, {
        isBatch: false,
      }).catch((err: unknown) => {
        if (err instanceof ExchangeAccessBlockedError || err instanceof RateLimitCooldownError) {
          throw err;
        }
        return [];
      }),
    ]);
    if (!Array.isArray(tickersRaw)) {
      return [];
    }
    const tsAvailable = this.now();
    const premiumBySymbol = new Map<string, Record<string, unknown>>();
    if (Array.isArray(premiumRaw)) {
      for (const item of premiumRaw) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (typeof row.symbol === "string") {
          premiumBySymbol.set(row.symbol.toUpperCase(), row);
        }
      }
    }

    const out: MarketTickerSnapshot[] = [];
    for (const item of tickersRaw) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      if (typeof row.symbol !== "string") continue;
      const rawSymbol = row.symbol.toUpperCase();
      const mapped = parseBinancePerpRawSymbol(rawSymbol);
      if (!mapped) continue;
      const lastPrice = safeNonNegTickerDecimal(row.lastPrice);
      const quoteVolume24h = safeNonNegTickerDecimal(row.quoteVolume);
      const priceChangePct24h =
        safeSignedTickerDecimal(row.priceChangePercent) ?? assertDecimalStr("0");
      if (lastPrice === undefined || quoteVolume24h === undefined) continue;
      const baseVolume24h = safeNonNegTickerDecimal(row.volume);
      const premium = premiumBySymbol.get(rawSymbol);
      const markPrice = premium ? safeNonNegTickerDecimal(premium.markPrice) : undefined;
      const indexPrice = premium ? safeNonNegTickerDecimal(premium.indexPrice) : undefined;
      const fundingRate = premium ? safeSignedTickerDecimal(premium.lastFundingRate) : undefined;
      const nextFundingTs = premium
        ? (parseSafeInt(premium.nextFundingTime) ?? undefined)
        : undefined;
      const closeTs = parseSafeInt(row.closeTime);
      const premiumTs = premium ? parseSafeInt(premium.time) : null;
      const tsEvent = closeTs ?? premiumTs ?? tsAvailable;
      out.push(
        MarketTickerSnapshotSchema.parse({
          instrumentId: mapped.instrumentId,
          venue: BINANCE_VENUE,
          symbol: mapped.symbol,
          contractType: "perpetual",
          lastPrice,
          ...(markPrice !== undefined ? { markPrice } : {}),
          ...(indexPrice !== undefined ? { indexPrice } : {}),
          ...(fundingRate !== undefined ? { fundingRate } : {}),
          ...(nextFundingTs !== undefined ? { nextFundingTs } : {}),
          priceChangePct24h,
          quoteVolume24h,
          ...(baseVolume24h !== undefined ? { baseVolume24h } : {}),
          tsEvent,
          tsAvailable,
        }),
      );
    }
    return out.sort((a, b) => a.instrumentId.localeCompare(b.instrumentId));
  }

  async *streamMarketTickers(
    venue: string,
    signal?: AbortSignal,
  ): AsyncIterable<readonly MarketTickerSnapshot[]> {
    if (venue !== BINANCE_VENUE || signal?.aborted || this.closed) {
      return;
    }
    this.throwIfScopeAccessBlocked("fapi", "streamMarketTickers");
    const url = `${BINANCE_FSTREAM_COMBINED_WS_BASE}?streams=!ticker@arr/!markPrice@arr@1s`;
    const factory =
      this.tickerWsFactory ??
      ((wsUrl: string) =>
        createProxiedWebSocket(wsUrl, {
          explicitProxy: this.wsProxyUrl,
        }) as unknown as WebSocketLike);
    const socket = factory(url);

    interface MutableTickerState {
      instrumentId: string;
      symbol: string;
      lastPrice?: DecimalStr;
      markPrice?: DecimalStr;
      indexPrice?: DecimalStr;
      fundingRate?: DecimalStr;
      nextFundingTs?: number;
      priceChangePct24h?: DecimalStr;
      quoteVolume24h?: DecimalStr;
      baseVolume24h?: DecimalStr;
      tsEvent: number;
      tsAvailable: number;
    }

    const mergedByRawSymbol = new Map<string, MutableTickerState>();
    let pendingBatch: readonly MarketTickerSnapshot[] | null = null;
    let rotatedByLifetime = false;
    let wake: (() => void) | null = null;
    const notifyWake = (): void => {
      const fn = wake;
      wake = null;
      fn?.();
    };

    const buildSnapshotBatch = (): readonly MarketTickerSnapshot[] => {
      const list: MarketTickerSnapshot[] = [];
      for (const state of mergedByRawSymbol.values()) {
        if (
          state.lastPrice === undefined ||
          state.quoteVolume24h === undefined ||
          state.priceChangePct24h === undefined
        ) {
          continue;
        }
        list.push(
          MarketTickerSnapshotSchema.parse({
            instrumentId: state.instrumentId,
            venue: BINANCE_VENUE,
            symbol: state.symbol,
            contractType: "perpetual",
            lastPrice: state.lastPrice,
            ...(state.markPrice !== undefined ? { markPrice: state.markPrice } : {}),
            ...(state.indexPrice !== undefined ? { indexPrice: state.indexPrice } : {}),
            ...(state.fundingRate !== undefined ? { fundingRate: state.fundingRate } : {}),
            ...(state.nextFundingTs !== undefined ? { nextFundingTs: state.nextFundingTs } : {}),
            priceChangePct24h: state.priceChangePct24h,
            quoteVolume24h: state.quoteVolume24h,
            ...(state.baseVolume24h !== undefined ? { baseVolume24h: state.baseVolume24h } : {}),
            tsEvent: state.tsEvent,
            tsAvailable: state.tsAvailable,
          }),
        );
      }
      return list.sort((a, b) => a.instrumentId.localeCompare(b.instrumentId));
    };

    const onMessage = (event: unknown): void => {
      try {
        const msgEvent = event as { data?: unknown };
        const parsed = parseWsMessageJson(msgEvent?.data);
        if (!parsed) return;
        let streamName = "";
        let payload: unknown = parsed;
        if (!Array.isArray(parsed) && typeof parsed === "object") {
          const outer = parsed as { stream?: unknown; data?: unknown };
          if (typeof outer.stream === "string") {
            streamName = outer.stream;
          }
          if (Array.isArray(outer.data)) {
            payload = outer.data;
          } else {
            return;
          }
        }
        if (!Array.isArray(payload)) {
          return;
        }
        const tsAvailable = this.now();
        let touched = false;
        for (const entry of payload) {
          if (!entry || typeof entry !== "object") continue;
          const row = entry as Record<string, unknown>;
          if (typeof row.s !== "string") continue;
          const rawSymbol = row.s.toUpperCase();
          const mapped = parseBinancePerpRawSymbol(rawSymbol);
          if (!mapped) continue;
          const eventType = typeof row.e === "string" ? row.e : "";
          const isMark =
            eventType === "markPriceUpdate" ||
            eventType === "markPrice" ||
            (eventType.length === 0 && streamName.includes("markPrice"));
          const isTicker =
            eventType === "24hrTicker" ||
            (eventType.length === 0 && streamName.includes("ticker"));
          if (!isMark && !isTicker) continue;

          const existing = mergedByRawSymbol.get(rawSymbol) ?? {
            instrumentId: mapped.instrumentId,
            symbol: mapped.symbol,
            tsEvent: tsAvailable,
            tsAvailable,
          };
          const rowEventTs = parseSafeInt(row.E) ?? tsAvailable;
          existing.tsEvent = rowEventTs;
          existing.tsAvailable = tsAvailable;

          if (isTicker) {
            const lastPrice = safeNonNegTickerDecimal(row.c);
            const priceChangePct24h = safeSignedTickerDecimal(row.P);
            const quoteVolume24h = safeNonNegTickerDecimal(row.q);
            const baseVolume24h = safeNonNegTickerDecimal(row.v);
            if (lastPrice !== undefined) existing.lastPrice = lastPrice;
            if (priceChangePct24h !== undefined) existing.priceChangePct24h = priceChangePct24h;
            if (quoteVolume24h !== undefined) existing.quoteVolume24h = quoteVolume24h;
            if (baseVolume24h !== undefined) existing.baseVolume24h = baseVolume24h;
            mergedByRawSymbol.set(rawSymbol, existing);
            touched = true;
          } else if (isMark) {
            const markPrice = safeNonNegTickerDecimal(row.p);
            const indexPrice = safeNonNegTickerDecimal(row.i);
            const fundingRate = safeSignedTickerDecimal(row.r);
            const nextFundingTs = parseSafeInt(row.T);
            if (markPrice !== undefined) existing.markPrice = markPrice;
            if (indexPrice !== undefined) existing.indexPrice = indexPrice;
            if (fundingRate !== undefined) existing.fundingRate = fundingRate;
            if (nextFundingTs !== null) existing.nextFundingTs = nextFundingTs;
            mergedByRawSymbol.set(rawSymbol, existing);
            touched = true;
          }
        }
        if (touched) {
          const batch = buildSnapshotBatch();
          if (batch.length > 0) {
            pendingBatch = batch;
            notifyWake();
          }
        }
      } catch {
        // Ignore malformed broadcast frames
      }
    };

    const session = bindManagedNativeWebSocket({
      socket,
      activeSockets: this.activeTickerSockets,
      signal,
      isFeedClosed: () => this.closed,
      label: "Binance Futures Market Tickers",
      onMessage,
      wsPingIntervalMs: this.wsPingIntervalMs,
      wsPongTimeoutMs: this.wsPongTimeoutMs,
      onSignalOrStateChange: () => {
        notifyWake();
      },
    });

    const lifetimeTimer = setTimeout(() => {
      rotatedByLifetime = true;
      notifyWake();
    }, this.tickerWsMaxLifetimeMs);
    lifetimeTimer.unref?.();

    try {
      while (!signal?.aborted && !this.closed) {
        if (pendingBatch !== null) {
          const batch = pendingBatch;
          pendingBatch = null;
          this.health.recordComponentCheck({
            componentId: "feed:binance:market_tickers_ws",
            sourceLayer: "data-foundation",
            status: "pass",
            venue: BINANCE_VENUE,
            streamKey: "binance:market_tickers_ws",
            checkedTs: this.now(),
          });
          yield batch;
          continue;
        }
        if (rotatedByLifetime) {
          return;
        }
        const err = session.getError();
        if (err) {
          this.health.recordComponentCheck({
            componentId: "feed:binance:market_tickers_ws",
            sourceLayer: "data-foundation",
            status: "warn",
            venue: BINANCE_VENUE,
            streamKey: "binance:market_tickers_ws",
            checkedTs: this.now(),
            message: err instanceof Error ? err.message : String(err),
            details: { advisory: true },
          });
          throw err;
        }
        if (session.isClosed()) {
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      clearTimeout(lifetimeTimer);
      session.dispose();
    }
  }

  async discoverInstruments(venue: string): Promise<readonly Instrument[]> {
    if (venue !== BINANCE_VENUE) {
      return [];
    }
    const byId = new Map<string, Instrument>();

    const loadContractKind = async (kind: "perpetual" | "spot"): Promise<number> => {
      const url =
        kind === "perpetual"
          ? `${BINANCE_FAPI_BASE}/fapi/v1/exchangeInfo`
          : `${BINANCE_SPOT_BASE}/api/v3/exchangeInfo`;
      const payload = (await this.fetchBinanceJson(url)) as { symbols?: unknown };
      if (!payload || typeof payload !== "object" || !Array.isArray(payload.symbols)) {
        return 0;
      }
      let added = 0;

      for (const entry of payload.symbols) {
        if (!entry || typeof entry !== "object") continue;
        const s = entry as {
          contractType?: unknown;
          status?: unknown;
          baseAsset?: unknown;
          quoteAsset?: unknown;
          isSpotTradingAllowed?: unknown;
          pricePrecision?: unknown;
          quantityPrecision?: unknown;
          filters?: unknown;
        };
        const matchesKind =
          kind === "perpetual"
            ? s.contractType === "PERPETUAL" &&
              (s.quoteAsset === "USDT" || s.quoteAsset === "USDC") &&
              s.status === "TRADING"
            : s.quoteAsset === "USDT" &&
              s.status === "TRADING" &&
              s.isSpotTradingAllowed !== false;
        if (!matchesKind || typeof s.baseAsset !== "string" || s.baseAsset.length === 0) {
          continue;
        }
        const quote = s.quoteAsset === "USDC" ? "USDC" : "USDT";
        const base = s.baseAsset.toUpperCase();
        const suffix = kind === "perpetual" ? "PERP" : "SPOT";
        const instrumentId = `BINANCE:${base}-${quote}-${suffix}`;
        const symbol = kind === "perpetual" ? `${base}/${quote}:${quote}` : `${base}/${quote}`;

        let rawTickSize: unknown;
        let rawStepSize: unknown;
        if (Array.isArray(s.filters)) {
          for (const rawFilter of s.filters) {
            if (!rawFilter || typeof rawFilter !== "object") continue;
            const f = rawFilter as {
              filterType?: unknown;
              tickSize?: unknown;
              stepSize?: unknown;
            };
            if (f.filterType === "PRICE_FILTER" && rawTickSize === undefined) {
              rawTickSize = f.tickSize;
            } else if (f.filterType === "LOT_SIZE" && rawStepSize === undefined) {
              rawStepSize = f.stepSize;
            }
          }
        }

        const priceTick = positiveDecimalStepFromFilter(rawTickSize);
        const qtyStep = positiveDecimalStepFromFilter(rawStepSize);
        if (priceTick === null || qtyStep === null) {
          continue;
        }
        byId.set(instrumentId, {
          instrumentId,
          venue: BINANCE_VENUE,
          symbol,
          baseAsset: base,
          quoteAsset: quote,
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

    const perpCount = await loadContractKind("perpetual").catch(() => 0);
    const spotCount = await loadContractKind("spot").catch(() => 0);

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
    this.closed = true;
    this.closeController.abort();
    for (const timer of this.reconnectStaggerTimers) {
      clearTimeout(timer);
    }
    this.reconnectStaggerTimers.clear();
    for (const socket of this.activeKlineSockets) {
      try {
        socket.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
    this.activeKlineSockets.clear();
    for (const socket of this.activeMarkPriceSockets) {
      try {
        socket.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
    this.activeMarkPriceSockets.clear();
    for (const socket of this.activeTickerSockets) {
      try {
        socket.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
    this.activeTickerSockets.clear();
    for (const mux of this.combinedMuxByScope.values()) {
      mux.close();
    }
    this.combinedMuxByScope.clear();
  }
}

export interface FixtureFeedPayload {
  readonly bars?: readonly BarRecord[];
  readonly derivatives?: readonly DerivativeRecord[];
  readonly ticks?: readonly MarketTickEvent[];
  readonly marketTickers?: readonly MarketTickerSnapshot[];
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
  private readonly liveTickerListeners = new Set<(snapshots: readonly MarketTickerSnapshot[]) => void>();
  private readonly fixtureMarketTickers: MarketTickerSnapshot[] = [];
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
    if (payload.marketTickers && payload.marketTickers.length > 0) {
      for (const snap of payload.marketTickers) {
        this.fixtureMarketTickers.push(MarketTickerSnapshotSchema.parse(snap));
      }
    } else {
      const latestByInst = new Map<string, BarRecord>();
      const quoteVolByInst = new Map<string, DecimalStr>();
      for (const bar of this.historicalBars) {
        if (!bar.instrumentId.includes("-PERP")) continue;
        const prev = latestByInst.get(bar.instrumentId);
        if (!prev || bar.tsEvent >= prev.tsEvent) {
          latestByInst.set(bar.instrumentId, bar);
        }
        const barQuote = bar.quoteVolume ?? mulDec(bar.volume, bar.close);
        const curVol = quoteVolByInst.get(bar.instrumentId) ?? assertDecimalStr("0");
        quoteVolByInst.set(bar.instrumentId, addExchangeDecimal(curVol, barQuote));
      }
      for (const [instrumentId, bar] of latestByInst.entries()) {
        const colonIdx = instrumentId.indexOf(":");
        const venue = colonIdx > 0 ? instrumentId.slice(0, colonIdx).toLowerCase() : "binance";
        const baseQuote = colonIdx > 0 ? instrumentId.slice(colonIdx + 1) : instrumentId;
        const parts = baseQuote.split("-");
        const symbol = parts.length >= 2 ? `${parts[0]}/${parts[1]}:${parts[1]}` : baseQuote;
        this.fixtureMarketTickers.push(
          MarketTickerSnapshotSchema.parse({
            instrumentId,
            venue,
            symbol,
            contractType: "perpetual",
            lastPrice: bar.close,
            markPrice: bar.close,
            priceChangePct24h: assertDecimalStr("0"),
            quoteVolume24h: quoteVolByInst.get(instrumentId) ?? assertDecimalStr("0"),
            tsEvent: bar.tsEvent,
            tsAvailable: bar.tsAvailable,
          }),
        );
      }
    }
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
    _callbacks?: BarStreamCallbacks,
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

  pushMarketTickers(snapshots: readonly MarketTickerSnapshot[]): void {
    const parsed = snapshots.map((s) => MarketTickerSnapshotSchema.parse(s));
    for (const listener of this.liveTickerListeners) {
      listener(parsed);
    }
  }

  async fetchMarketTickerSnapshots(venue: string): Promise<readonly MarketTickerSnapshot[]> {
    return this.fixtureMarketTickers.filter((s) => s.venue === venue);
  }

  async *streamMarketTickers(
    venue: string,
    signal?: AbortSignal,
  ): AsyncIterable<readonly MarketTickerSnapshot[]> {
    const initial = this.fixtureMarketTickers.filter((s) => s.venue === venue);
    if (initial.length > 0 && !signal?.aborted) {
      yield initial;
    }
    yield* this.createAsyncPushStream(
      this.liveTickerListeners,
      (batch) => batch.some((s) => s.venue === venue),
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
