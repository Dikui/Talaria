import ccxt from "ccxt";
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
  divDec,
  mulDec,
  subDec,
} from "@talaria/types";
import { OKX_EXCHANGE_MARKETS, OKX_VENUE } from "./catalog.js";
import { OkxIndexTickers, type OkxIndexTicker } from "./okx-index-tickers.js";
import {
  DEFAULT_BATCH_REST_TIMEOUT_MS,
  DEFAULT_UPSTREAM_REST_TIMEOUT_MS,
  buildCcxtProxyOptions,
  createProxiedFetch,
  createProxiedWebSocket,
  resolveUpstreamProxyUrl,
  isRestResetOrTimeout,
  runWithRequestTimeout,
} from "./proxy-support.js";
import {
  alignBarOpenFloor,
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
  multiplyExchangeDecimal,
  normalizeExchangeDecimal,
  subtractExchangeDecimal,
  timeframeToMs,
} from "./decimal-normalize.js";
import type {
  CcxtRestLike,
  CcxtWsLike,
  HistoricalBarsFetchResult,
  HistoricalQueryOptions,
  MarketFeed,
  RawFundingRateEntry,
  RawOhlcvTuple,
  WebSocketLike,
} from "./market-feed.js";
import {
  PERIODIC_DERIV_BUCKET_MS,
  PERIODIC_DERIV_SETTLE_DELAY_MS,
  isStaleStreamAbort,
  raceWithAbort,
  runPeriodicDerivPoller,
  sleepWithAbort,
} from "./feed-microstructure-helpers.js";
import {
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  RateLimitCooldownError,
  UnsupportedDerivativeChannelError,
  parseRateLimitErrorInfo,
  parseRetryAfterUntilTs,
  type HeadersLike,
} from "./health-probes.js";
import { extractZipTextEntries, parseCsvRows } from "./zip-csv.js";

const OKX_API_BASE = "https://www.okx.com";
const DEFAULT_DERIV_POLL_INTERVAL_MS = 60_000;
const DEFAULT_MARKET_TICKER_POLL_INTERVAL_MS = 30_000;
const FIVE_DAYS_MS = 5 * 86_400_000;
const SIXTY_DAYS_MS = 60 * 86_400_000;
const EIGHTY_FIVE_DAYS_MS = 85 * 86_400_000;
const THIRTY_DAYS_MS = 30 * 86_400_000;
export const DEFAULT_OKX_ARCHIVE_TIMEOUT_MS = 30_000;
const OKX_ARCHIVE_ZIP_CONCURRENCY = 4;
const OKX_ZIP_CACHE_LIMIT = 12;
const OKX_RUBIK_CONCURRENCY = 2;
const OKX_BATCH_TRANSIENT_RETRY_DELAY_MS = 200;

function isTransientOkxBatchError(err: unknown): boolean {
  if (err instanceof RateLimitCooldownError) {
    return false;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/OKX HTTP 4\d\d|OKX API error/i.test(message)) {
    return false;
  }
  if (/OKX HTTP 5\d\d|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|fetch failed|timed out/i.test(message)) {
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

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) {
        return;
      }
      results[idx] = await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
  return results;
}

export type OkxFetchLike = (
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

interface OkxWsClient extends CcxtWsLike {
  getUrl?(channel: string, access: string): string;
  watchTicker?(symbol: string, params: { channel: "index-tickers" }): Promise<OkxIndexTicker>;
  unWatchTicker?(symbol: string, params: { channel: "index-tickers" }): Promise<unknown>;
}

export interface CcxtOkxFeedOptions {
  readonly restClient?: CcxtRestLike;
  readonly wsClient?: OkxWsClient;
  readonly indexWsFactory?: (url: string) => WebSocketLike;
  readonly fetchFn?: OkxFetchLike;
  readonly now?: () => number;
  readonly derivPollIntervalMs?: number;
  readonly marketTickerPollIntervalMs?: number;
  readonly periodicDerivBucketMs?: number;
  readonly periodicDerivSettleDelayMs?: number;
  readonly proxyUrl?: string | null;
  /** WebSocket-only override. Omit to share the REST proxy. */
  readonly wsProxyUrl?: string;
  /** Retry public polling reads once on socket reset or timeout. */
  readonly retryRestPoll?: boolean;
  readonly restTimeoutMs?: number;
  readonly batchRestTimeoutMs?: number;
  readonly archiveTimeoutMs?: number;
  readonly wsKeepAliveMs?: number;
  readonly wsMaxPingPongMisses?: number;
  readonly enableTradeFormingBars?: boolean;
  readonly tradeFormingThrottleMs?: number;
  readonly health?: HealthReporter;
  readonly okxOverloadThreshold?: number;
  readonly okxRateLimitBackoffMs?: number;
}

const OKX_BAR_PARAM_MAP: Readonly<Record<Timeframe, string>> = {
  "1m": "1m",
  "3m": "3m",
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "1h": "1H",
  "2h": "2H",
  "4h": "4H",
  "6h": "6Hutc",
  "8h": "4H", // OKX has no native 8H candle; 4H fallback when REST raw is used
  "12h": "12Hutc",
  "1d": "1Dutc",
  "3d": "3Dutc",
  "1w": "1Wutc",
  "1M": "1Mutc",
};

const OKX_RUBIK_CONTRACT_PERIODS: Readonly<
  Record<string, { readonly apiPeriod: string; readonly lookbackDays: number }>
> = {
  "5m": { apiPeriod: "5m", lookbackDays: 5 },
  "15m": { apiPeriod: "15m", lookbackDays: 15 },
  "30m": { apiPeriod: "30m", lookbackDays: 30 },
  "1h": { apiPeriod: "1H", lookbackDays: 60 },
  "2h": { apiPeriod: "2H", lookbackDays: 120 },
  "4h": { apiPeriod: "4H", lookbackDays: 240 },
  "6h": { apiPeriod: "6H", lookbackDays: 360 },
  "12h": { apiPeriod: "12H", lookbackDays: 720 },
  "1d": { apiPeriod: "1D", lookbackDays: 1_440 },
};

const OKX_RUBIK_GLOBAL_LS_PERIODS: Readonly<
  Record<string, { readonly apiPeriod: string; readonly lookbackDays: number }>
> = {
  "5m": { apiPeriod: "5m", lookbackDays: 5 },
  "1h": { apiPeriod: "1H", lookbackDays: 60 },
  "1d": { apiPeriod: "1D", lookbackDays: 1_440 },
};

function okxPeriodToCanonicalGranularity(apiPeriod: string): string {
  switch (apiPeriod) {
    case "1H":
      return "1h";
    case "2H":
      return "2h";
    case "4H":
      return "4h";
    case "6H":
      return "6h";
    case "12H":
      return "12h";
    case "1D":
      return "1d";
    default:
      return apiPeriod;
  }
}

function toOkxInstId(instrument: Instrument): string {
  if (instrument.contractType === "perpetual") {
    return `${instrument.baseAsset}-${instrument.quoteAsset}-SWAP`;
  }
  return `${instrument.baseAsset}-${instrument.quoteAsset}`;
}

function parseOkxSwapInstId(instId: string): {
  readonly instrumentId: string;
  readonly symbol: string;
} | null {
  const normalized = instId.trim().toUpperCase();
  const parts = normalized.split("-");
  if (parts.length !== 3 || parts[2] !== "SWAP") {
    return null;
  }
  const base = parts[0]!;
  const quote = parts[1]!;
  if (!base || (quote !== "USDT" && quote !== "USDC")) {
    return null;
  }
  return {
    instrumentId: `OKX:${base}-${quote}-PERP`,
    symbol: `${base}/${quote}:${quote}`,
  };
}

function safeOkxNonNegDecimal(raw: unknown): DecimalStr | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string" && raw.trim().length === 0) return undefined;
  try {
    const val = normalizeExchangeDecimal(raw);
    return cmpDec(val, assertDecimalStr("0")) >= 0 ? val : undefined;
  } catch {
    return undefined;
  }
}

function toOkxUnderlying(instrument: Instrument): string {
  return `${instrument.baseAsset}-${instrument.quoteAsset}`;
}

function toOkxRubikPeriod(timeframe?: Timeframe): string {
  switch (timeframe) {
    case "1h":
    case "2h":
    case "4h":
    case "6h":
    case "8h":
    case "12h":
      return "1H";
    case "1d":
    case "3d":
    case "1w":
    case "1M":
      return "1D";
    default:
      return "5m";
  }
}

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

function scaleFromDecimalStr(step: DecimalStr): number {
  const dotIdx = step.indexOf(".");
  return dotIdx === -1 ? 0 : step.length - dotIdx - 1;
}

type OkxOhlcvRowFormat = "raw" | "ccxt";

function normalizeOkxOhlcvRow(
  instrument: Instrument,
  timeframe: Timeframe,
  tuple: readonly (number | string | undefined)[],
  tsAvailable: number,
  isClosed: boolean,
  rowFormat: OkxOhlcvRowFormat,
): BarRecord {
  const tsOpen = parseSafeInt(tuple[0]);
  if (tsOpen === null) {
    throw new TypeError(`Invalid OKX OHLCV timestamp: ${String(tuple[0])}`);
  }
  const o = tuple[1];
  const h = tuple[2];
  const l = tuple[3];
  const c = tuple[4];
  const rawVol = tuple[5];
  const rawVolCcy = tuple[6];
  const rawVolCcyQuote = tuple[7];

  let baseVolume: DecimalStr;
  let quoteVolume: DecimalStr | undefined;

  if (rowFormat === "ccxt") {
    // CCXT unified fetchOHLCV / watchOHLCV already converts SWAP volume to base currency.
    baseVolume = alignQtyToStep(rawVol, instrument.qtyStep);
  } else if (instrument.contractType === "spot") {
    // Raw OKX SPOT candles: [5]=vol (base), [6]=volCcy (quote), [7]=volCcyQuote (quote).
    baseVolume = alignQtyToStep(rawVol, instrument.qtyStep);
    const rawQuote =
      rawVolCcyQuote !== undefined && rawVolCcyQuote !== "" && rawVolCcyQuote !== null
        ? rawVolCcyQuote
        : rawVolCcy;
    if (rawQuote !== undefined && rawQuote !== "" && rawQuote !== null) {
      quoteVolume = normalizeExchangeDecimal(rawQuote);
    }
  } else {
    // Raw OKX SWAP candles: [5]=vol (contracts * contractSize), [6]=volCcy (base), [7]=volCcyQuote (quote).
    if (rawVolCcy !== undefined && rawVolCcy !== "" && rawVolCcy !== null) {
      baseVolume = alignQtyToStep(rawVolCcy, instrument.qtyStep);
    } else if (instrument.contractSize) {
      baseVolume = alignQtyToStep(
        multiplyExchangeDecimal(rawVol, instrument.contractSize),
        instrument.qtyStep,
      );
    } else {
      baseVolume = alignQtyToStep(rawVol, instrument.qtyStep);
    }
    if (rawVolCcyQuote !== undefined && rawVolCcyQuote !== "" && rawVolCcyQuote !== null) {
      quoteVolume = normalizeExchangeDecimal(rawVolCcyQuote);
    }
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
    volume: baseVolume,
    ...(quoteVolume !== undefined ? { quoteVolume } : {}),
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
 * OKX V5 feed adapter (`CcxtOkxFeed`).
 * - Normalizes SWAP contract counts (`ctVal` / `contractSize`) into base coin quantity and USDT value at ingestion.
 * - Uses OKX V5 REST + Rubik stats (3-tier 1D/1H/5m stitching) + official module=2/3 ZIP archives.
 */
export class CcxtOkxFeed implements MarketFeed {
  private restClient: CcxtRestLike | null;
  private wsClient: OkxWsClient | null;
  private readonly indexTickers?: OkxIndexTickers;
  private readonly injectedIndexReaders = new Map<string, number>();
  private readonly injectedRestOnly: boolean;
  private readonly injectedWsClient: boolean;
  private readonly hasCustomFetchFn: boolean;
  private readonly fetchFn: OkxFetchLike;
  private readonly now: () => number;
  private readonly derivPollIntervalMs: number;
  private readonly marketTickerPollIntervalMs: number;
  private readonly periodicDerivBucketMs: number;
  private readonly periodicDerivSettleDelayMs: number;
  private readonly zipRowCache = new Map<string, readonly (readonly string[])[]>();
  private readonly inFlightZipFetches = new Map<
    string,
    Promise<{ readonly rows: readonly (readonly string[])[]; readonly failed: boolean }>
  >();
  private readonly wsProxyUrl: string | undefined;
  private readonly explicitProxyUrl: string | null | undefined;
  private readonly retryRestPoll: boolean;
  private readonly restTimeoutMs: number;
  private readonly batchRestTimeoutMs: number;
  private readonly archiveTimeoutMs: number;
  private readonly wsKeepAliveMs: number;
  private readonly wsMaxPingPongMisses: number;
  private readonly enableTradeFormingBars: boolean;
  private readonly tradeFormingThrottleMs: number;
  private readonly closeController = new AbortController();
  private readonly health: HealthReporter;
  private readonly okxOverloadThreshold: number;
  private readonly okxRateLimitBackoffMs: number;
  private okxRateLimitedUntilTs = 0;
  private consecutive50001Count = 0;
  private okxRateLimitAnomalyActive = false;
  private okxRestWarnOrFail = false;
  private readonly derivPollWarnedInstruments = new Set<string>();
  private closed = false;

  constructor(options: CcxtOkxFeedOptions = {}) {
    this.restClient = options.restClient ?? null;
    this.wsClient = options.wsClient ?? null;
    this.injectedRestOnly = Boolean(options.restClient && !options.fetchFn);
    this.injectedWsClient = Boolean(options.wsClient);
    this.hasCustomFetchFn = Boolean(options.fetchFn);
    this.explicitProxyUrl = options.proxyUrl;
    this.wsProxyUrl = options.wsProxyUrl;
    this.retryRestPoll = options.retryRestPoll ?? false;
    this.restTimeoutMs = options.restTimeoutMs ?? DEFAULT_UPSTREAM_REST_TIMEOUT_MS;
    this.batchRestTimeoutMs =
      options.batchRestTimeoutMs ?? options.restTimeoutMs ?? DEFAULT_BATCH_REST_TIMEOUT_MS;
    this.archiveTimeoutMs = options.archiveTimeoutMs ?? DEFAULT_OKX_ARCHIVE_TIMEOUT_MS;
    this.wsKeepAliveMs = Math.max(1_000, options.wsKeepAliveMs ?? 5_000);
    this.wsMaxPingPongMisses = Math.max(1, options.wsMaxPingPongMisses ?? 2);
    if (options.indexWsFactory || options.wsClient?.getUrl || (!options.wsClient && !this.hasCustomFetchFn)) {
      this.indexTickers = new OkxIndexTickers(() => {
        const url = options.wsClient?.getUrl?.("index-tickers", "public") ?? "wss://ws.okx.com:8443/ws/v5/public";
        return options.indexWsFactory?.(url) ?? createProxiedWebSocket(url, {
          explicitProxy: this.wsProxyUrl ?? this.explicitProxyUrl,
        });
      }, this.wsKeepAliveMs, this.wsMaxPingPongMisses);
    }
    this.enableTradeFormingBars = options.enableTradeFormingBars ?? true;
    this.tradeFormingThrottleMs = Math.max(0, options.tradeFormingThrottleMs ?? 50);
    this.health = options.health ?? NOOP_HEALTH_REPORTER;
    this.okxOverloadThreshold = Math.max(1, options.okxOverloadThreshold ?? 2);
    this.okxRateLimitBackoffMs = Math.max(
      1,
      options.okxRateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS,
    );
    this.fetchFn =
      options.fetchFn ??
      (createProxiedFetch({ explicitProxy: this.explicitProxyUrl }) as unknown as OkxFetchLike);
    this.now = options.now ?? (() => Date.now());
    this.derivPollIntervalMs = options.derivPollIntervalMs ?? DEFAULT_DERIV_POLL_INTERVAL_MS;
    this.marketTickerPollIntervalMs = Math.max(
      1,
      options.marketTickerPollIntervalMs ?? DEFAULT_MARKET_TICKER_POLL_INTERVAL_MS,
    );
    this.periodicDerivBucketMs = Math.max(
      1,
      options.periodicDerivBucketMs ?? PERIODIC_DERIV_BUCKET_MS,
    );
    this.periodicDerivSettleDelayMs = Math.max(
      0,
      options.periodicDerivSettleDelayMs ?? PERIODIC_DERIV_SETTLE_DELAY_MS,
    );
  }

  private resolveCcxtProxyOptions(targetUrl = OKX_API_BASE): Record<string, unknown> {
    return buildCcxtProxyOptions(
      resolveUpstreamProxyUrl({ explicitProxy: this.explicitProxyUrl }),
      { targetUrl },
    );
  }

  private getRest(): CcxtRestLike {
    if (!this.restClient) {
      this.restClient = new ccxt.okx({
        enableRateLimit: true,
        timeout: this.restTimeoutMs,
        ...this.resolveCcxtProxyOptions(OKX_API_BASE),
      }) as unknown as CcxtRestLike;
    }
    return this.restClient;
  }

  private getWs(): OkxWsClient {
    if (!this.wsClient) {
      // CCXT Pro also loads markets over HTTPS. Override only the socket's agent.
      const targetUrl = "wss://ws.okx.com:8443/ws/v5/public";
      const wsOptions = this.wsProxyUrl
        ? buildCcxtProxyOptions(this.wsProxyUrl, { targetUrl })
        : undefined;
      this.wsClient = new ccxt.pro.okx({
        enableRateLimit: true,
        timeout: this.restTimeoutMs,
        streaming: {
          keepAlive: this.wsKeepAliveMs,
          maxPingPongMisses: this.wsMaxPingPongMisses,
        },
        ...this.resolveCcxtProxyOptions(wsOptions ? OKX_API_BASE : targetUrl),
        ...(wsOptions ? { options: { ws: { options: { agent: wsOptions.agent } } } } : {}),
      }) as unknown as OkxWsClient;
    }
    return this.wsClient;
  }

  private subscribeIndex(ws: OkxWsClient, underlying: string, pair: string, signal: AbortSignal) {
    if (this.indexTickers) return this.indexTickers.subscribe(underlying, signal);
    // Compatibility for injected clients exposing just the unified ticker API.
    const watch = ws.watchTicker?.bind(ws);
    if (!watch) return undefined;
    const params = { channel: "index-tickers" } as const;
    this.injectedIndexReaders.set(pair, (this.injectedIndexReaders.get(pair) ?? 0) + 1);
    signal.addEventListener("abort", () => {
      const remaining = (this.injectedIndexReaders.get(pair) ?? 1) - 1;
      if (remaining > 0) {
        this.injectedIndexReaders.set(pair, remaining);
      } else {
        this.injectedIndexReaders.delete(pair);
        void ws.unWatchTicker?.(pair, params).catch(() => {});
      }
    }, { once: true });
    return () => watch(pair, params);
  }

  private async resetWsClient(stalledWs: CcxtWsLike): Promise<void> {
    await stalledWs.close?.().catch(() => {});
    if (!this.injectedWsClient && this.wsClient === stalledWs) {
      this.wsClient = null;
    }
  }

  private throwIfOkxRateLimited(contextLabel: string): void {
    if (this.okxRateLimitedUntilTs > 0 && this.now() < this.okxRateLimitedUntilTs) {
      throw new RateLimitCooldownError({
        venue: OKX_VENUE,
        scope: "rest",
        code: "RATE_LIMIT_EXCEEDED",
        status: 429,
        retryUntilTs: this.okxRateLimitedUntilTs,
        message: `OKX rate-limited until ${new Date(this.okxRateLimitedUntilTs).toISOString()} (${this.okxRateLimitedUntilTs}) for ${contextLabel}`,
      });
    }
  }

  private resolveOkxRateLimitIfClear(): void {
    this.consecutive50001Count = 0;
    if (!this.okxRateLimitAnomalyActive && !this.okxRestWarnOrFail) {
      return;
    }
    const nowTs = this.now();
    if (this.okxRateLimitedUntilTs > 0 && nowTs < this.okxRateLimitedUntilTs) {
      return;
    }
    this.okxRateLimitedUntilTs = 0;
    if (this.okxRateLimitAnomalyActive) {
      this.okxRateLimitAnomalyActive = false;
      this.health.resolveAnomaly({
        code: "RATE_LIMIT_EXCEEDED",
        venue: OKX_VENUE,
        streamKey: "okx:rest",
        ts: nowTs,
        reason: "clean_response",
      });
    }
    if (this.okxRestWarnOrFail) {
      this.okxRestWarnOrFail = false;
      this.health.recordComponentCheck({
        componentId: "feed:okx:rest",
        sourceLayer: "data-foundation",
        status: "pass",
        venue: OKX_VENUE,
        streamKey: "okx:rest",
        checkedTs: nowTs,
      });
    }
  }

  private handleOkxCcxtRateLimitError(err: unknown): never {
    if (err instanceof RateLimitCooldownError) {
      throw err;
    }
    const nowTs = this.now();
    const info = parseRateLimitErrorInfo(err, nowTs, this.okxRateLimitBackoffMs);
    if (info !== null) {
      const untilTs = Math.max(this.okxRateLimitedUntilTs, info.retryUntilTs);
      this.okxRateLimitedUntilTs = untilTs;
      this.okxRateLimitAnomalyActive = true;
      this.okxRestWarnOrFail = true;
      const errMsg = err instanceof Error ? err.message : String(err);
      this.health.reportAnomaly({
        code: "RATE_LIMIT_EXCEEDED",
        category: "rate_limit",
        severity: "error",
        sourceLayer: "data-foundation",
        venue: OKX_VENUE,
        streamKey: "okx:rest",
        ts: nowTs,
        message: `OKX CCXT rate limit: ${errMsg}`,
        metadata: {
          componentId: "feed:okx:rest",
          status: info.status,
          retryUntilTs: untilTs,
        },
      });
      this.health.recordComponentCheck({
        componentId: "feed:okx:rest",
        sourceLayer: "data-foundation",
        status: "warn",
        venue: OKX_VENUE,
        streamKey: "okx:rest",
        checkedTs: nowTs,
        message: `OKX rate limit (${info.status})`,
        details: { status: info.status, retryUntilTs: untilTs },
      });
      throw new RateLimitCooldownError({
        venue: OKX_VENUE,
        scope: "rest",
        code: "RATE_LIMIT_EXCEEDED",
        status: info.status,
        retryUntilTs: untilTs,
        message: errMsg,
      });
    }
    throw err;
  }

  private async fetchOkxJson(
    pathWithQuery: string,
    signal?: AbortSignal,
    options?: { readonly isBatch?: boolean },
  ): Promise<unknown> {
    const isBatch = options?.isBatch ?? true;
    const effectiveTimeoutMs = isBatch ? this.batchRestTimeoutMs : this.restTimeoutMs;
    const maxAttempts = (isBatch || this.retryRestPoll) && effectiveTimeoutMs >= 1_000 ? 2 : 1;
    const effectiveAbortSignal = signal
      ? AbortSignal.any([signal, this.closeController.signal])
      : this.closeController.signal;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      this.throwIfOkxRateLimited(pathWithQuery);
      try {
        return await runWithRequestTimeout(effectiveTimeoutMs, signal, async (effectiveSignal) => {
          const res = await this.fetchFn(`${OKX_API_BASE}${pathWithQuery}`, {
            signal: effectiveSignal,
          });
          if (!res.ok) {
            if (res.status === 429) {
              const nowTs = this.now();
              const untilTs = parseRetryAfterUntilTs(res.headers, nowTs, this.okxRateLimitBackoffMs);
              this.okxRateLimitedUntilTs = Math.max(this.okxRateLimitedUntilTs, untilTs);
              this.okxRateLimitAnomalyActive = true;
              this.okxRestWarnOrFail = true;
              this.health.reportAnomaly({
                code: "RATE_LIMIT_EXCEEDED",
                category: "rate_limit",
                severity: "error",
                sourceLayer: "data-foundation",
                venue: OKX_VENUE,
                streamKey: "okx:rest",
                ts: nowTs,
                message: `OKX HTTP 429 rate limit exceeded for ${pathWithQuery}`,
                metadata: {
                  componentId: "feed:okx:rest",
                  status: 429,
                  path: pathWithQuery,
                  retryUntilTs: this.okxRateLimitedUntilTs,
                },
              });
              this.health.recordComponentCheck({
                componentId: "feed:okx:rest",
                sourceLayer: "data-foundation",
                status: "warn",
                venue: OKX_VENUE,
                streamKey: "okx:rest",
                checkedTs: nowTs,
                message: `OKX HTTP 429 rate limit`,
                details: { status: 429, retryUntilTs: this.okxRateLimitedUntilTs },
              });
            }
            throw new Error(`OKX HTTP ${res.status} for ${pathWithQuery}`);
          }
          const body = (await res.json()) as { code?: string; msg?: string; data?: unknown };
          if (body && typeof body === "object" && body.code !== undefined && body.code !== "0") {
            if (body.code === "50011") {
              const nowTs = this.now();
              const untilTs = parseRetryAfterUntilTs(res.headers, nowTs, this.okxRateLimitBackoffMs);
              this.okxRateLimitedUntilTs = Math.max(this.okxRateLimitedUntilTs, untilTs);
              this.okxRateLimitAnomalyActive = true;
              this.okxRestWarnOrFail = true;
              this.health.reportAnomaly({
                code: "RATE_LIMIT_EXCEEDED",
                category: "rate_limit",
                severity: "error",
                sourceLayer: "data-foundation",
                venue: OKX_VENUE,
                streamKey: "okx:rest",
                ts: nowTs,
                message: `OKX rate limit (50011): ${body.msg ?? "Too many requests"} (${pathWithQuery})`,
                metadata: {
                  componentId: "feed:okx:rest",
                  okxCode: "50011",
                  path: pathWithQuery,
                  retryUntilTs: this.okxRateLimitedUntilTs,
                },
              });
              this.health.recordComponentCheck({
                componentId: "feed:okx:rest",
                sourceLayer: "data-foundation",
                status: "warn",
                venue: OKX_VENUE,
                streamKey: "okx:rest",
                checkedTs: nowTs,
                message: `OKX rate limit 50011`,
                details: { okxCode: "50011", retryUntilTs: this.okxRateLimitedUntilTs },
              });
            } else if (body.code === "50001") {
              const nowTs = this.now();
              this.consecutive50001Count += 1;
              this.okxRestWarnOrFail = true;
              if (this.consecutive50001Count >= this.okxOverloadThreshold) {
                const untilTs = nowTs + this.okxRateLimitBackoffMs;
                this.okxRateLimitedUntilTs = Math.max(this.okxRateLimitedUntilTs, untilTs);
                this.okxRateLimitAnomalyActive = true;
                this.health.reportAnomaly({
                  code: "RATE_LIMIT_EXCEEDED",
                  category: "rate_limit",
                  severity: "error",
                  sourceLayer: "data-foundation",
                  venue: OKX_VENUE,
                  streamKey: "okx:rest",
                  ts: nowTs,
                  message: `OKX repeated service overload (50001 x${this.consecutive50001Count}): ${body.msg ?? "Service temporarily unavailable"}`,
                  metadata: {
                    componentId: "feed:okx:rest",
                    okxCode: "50001",
                    consecutiveFailures: this.consecutive50001Count,
                    path: pathWithQuery,
                    retryUntilTs: this.okxRateLimitedUntilTs,
                  },
                });
              }
              this.health.recordComponentCheck({
                componentId: "feed:okx:rest",
                sourceLayer: "data-foundation",
                status: "warn",
                venue: OKX_VENUE,
                streamKey: "okx:rest",
                checkedTs: nowTs,
                message: `OKX service overload 50001 (${this.consecutive50001Count}/${this.okxOverloadThreshold})`,
                details: { okxCode: "50001", consecutiveFailures: this.consecutive50001Count },
              });
            }
            throw new Error(`OKX API error ${body.code}: ${body.msg ?? "unknown"} (${pathWithQuery})`);
          }

          this.resolveOkxRateLimitIfClear();
          return body?.data ?? body;
        });
      } catch (err) {
        if (
          attempt + 1 < maxAttempts &&
          !signal?.aborted &&
          !this.closed &&
          (isRestResetOrTimeout(err) || (isBatch && isTransientOkxBatchError(err)))
        ) {
          await sleepWithAbort(OKX_BATCH_TRANSIENT_RETRY_DELAY_MS, effectiveAbortSignal);
          continue;
        }
        throw err;
      }
    }
    throw new Error(`OKX request failed for ${pathWithQuery}`);
  }

  private async fetchOkxArchiveZipRows(
    url: string,
  ): Promise<{ readonly rows: readonly (readonly string[])[]; readonly failed: boolean }> {
    const cached = this.zipRowCache.get(url);
    if (cached !== undefined) {
      this.zipRowCache.delete(url);
      this.zipRowCache.set(url, cached);
      return { rows: cached, failed: false };
    }
    const existing = this.inFlightZipFetches.get(url);
    if (existing) {
      return existing;
    }
    const task = (async (): Promise<{
      readonly rows: readonly (readonly string[])[];
      readonly failed: boolean;
    }> => {
      try {
        const zipFetch = await runWithRequestTimeout(
          this.archiveTimeoutMs,
          this.closeController.signal,
          async (effectiveSignal) => {
            const zipRes = await this.fetchFn(url, { signal: effectiveSignal });
            if (!zipRes.ok) {
              return { buf: null as Buffer | null, status: zipRes.status };
            }
            return { buf: Buffer.from(await zipRes.arrayBuffer()), status: zipRes.status };
          },
        );
        if (!zipFetch.buf) {
          return { rows: [], failed: true };
        }
        const parsedRows: (readonly string[])[] = [];
        for (const entry of extractZipTextEntries(zipFetch.buf)) {
          parsedRows.push(...parseCsvRows(entry.text));
        }
        if (this.zipRowCache.size >= OKX_ZIP_CACHE_LIMIT) {
          const oldestKey = this.zipRowCache.keys().next().value;
          if (oldestKey !== undefined) {
            this.zipRowCache.delete(oldestKey);
          }
        }
        this.zipRowCache.set(url, parsedRows);
        return { rows: parsedRows, failed: false };
      } catch {
        return { rows: [], failed: true };
      }
    })().finally(() => {
      if (this.inFlightZipFetches.get(url) === task) {
        this.inFlightZipFetches.delete(url);
      }
    });
    this.inFlightZipFetches.set(url, task);
    return task;
  }

  private async fetchArchiveRows(
    moduleCode: "2" | "3",
    instType: "SWAP" | "SPOT",
    instId: string,
    sinceTs: number,
    untilTs: number,
    dateAggrType: "daily" | "monthly" = "monthly",
  ): Promise<{ readonly rows: readonly (readonly string[])[]; readonly failed: boolean }> {
    try {
      const qs = new URLSearchParams({
        module: moduleCode,
        instType,
        instIdList: instId,
        begin: String(sinceTs),
        end: String(untilTs),
        dateAggrType,
      });
      const data = await this.fetchOkxJson(`/api/v5/public/market-data-history?${qs.toString()}`);
      if (!Array.isArray(data)) {
        return { rows: [], failed: false };
      }
      const urls: string[] = [];
      for (const item of data) {
        if (!item || typeof item !== "object") continue;
        const details = (item as { details?: unknown }).details;
        if (!Array.isArray(details)) continue;
        for (const d of details) {
          const groupDetails = (d as { groupDetails?: unknown })?.groupDetails;
          if (!Array.isArray(groupDetails)) continue;
          for (const g of groupDetails) {
            const url = (g as { url?: unknown })?.url;
            if (typeof url !== "string" || !url.startsWith("http")) continue;
            urls.push(url);
          }
        }
      }
      const results = await runWithConcurrency(
        urls,
        OKX_ARCHIVE_ZIP_CONCURRENCY,
        (url) => this.fetchOkxArchiveZipRows(url),
      );
      const rows: (readonly string[])[] = [];
      let anyZipFailed = false;
      for (const res of results) {
        if (res.failed) {
          anyZipFailed = true;
          continue;
        }
        rows.push(...res.rows);
      }
      return { rows, failed: anyZipFailed };
    } catch {
      return { rows: [], failed: true };
    }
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
    if (this.injectedRestOnly && this.restClient) {
      const rawBars = await this.restClient.fetchOHLCV(
        instrument.symbol,
        timeframe,
        options.sinceTs,
        options.limit,
      );
      const fetchTs = this.now();
      const closedBars: BarRecord[] = [];
      for (const tuple of rawBars) {
        const tsOpen = parseSafeInt(tuple[0]);
        if (tsOpen === null) continue;
        if (options.untilTs !== undefined && tsOpen > options.untilTs) continue;
        if (barCloseTs(tsOpen, timeframe) > fetchTs) continue;
        closedBars.push(
          normalizeOkxOhlcvRow(instrument, timeframe, tuple, fetchTs, true, "ccxt"),
        );
      }
      closedBars.sort((a, b) => a.tsEvent - b.tsEvent);
      const untilTs = options.untilTs ?? fetchTs;
      const coveredEndTs = computeEligibleClosedEndTs(untilTs, fetchTs, timeframe);
      const hitLimit = options.limit !== undefined && rawBars.length >= options.limit;
      let coveredRanges: readonly BarCoverageInterval[];
      if (!hitLimit && options.sinceTs !== undefined && options.sinceTs < coveredEndTs) {
        coveredRanges = [{ startTs: options.sinceTs, endTs: coveredEndTs }];
      } else if (hitLimit && closedBars.length > 0 && options.sinceTs !== undefined) {
        coveredRanges = [
          {
            startTs: options.sinceTs,
            endTs: barCloseTs(closedBars[closedBars.length - 1]!.tsEvent, timeframe),
          },
        ];
      } else {
        coveredRanges = deriveCoverageFromBars(closedBars);
      }
      return { bars: closedBars, coveredRanges, degraded: false };
    }

    if (timeframe === "8h") {
      const eightHourMs = timeframeToMs("8h");
      const alignedSince =
        options.sinceTs !== undefined
          ? Math.floor(options.sinceTs / eightHourMs) * eightHourMs
          : undefined;
      const limit4h = options.limit !== undefined ? options.limit * 2 + 2 : undefined;
      const res4h = await this.fetchHistoricalBarsWithMeta(instrument, "4h", {
        ...(alignedSince !== undefined ? { sinceTs: alignedSince } : {}),
        ...(options.untilTs !== undefined ? { untilTs: options.untilTs } : {}),
        ...(limit4h !== undefined ? { limit: limit4h } : {}),
      });
      const fetchTs = this.now();
      const buckets = new Map<number, BarRecord[]>();
      for (const bar of res4h.bars) {
        if (!bar.isClosed) continue;
        const bucketTs = Math.floor(bar.tsEvent / eightHourMs) * eightHourMs;
        let list = buckets.get(bucketTs);
        if (!list) {
          list = [];
          buckets.set(bucketTs, list);
        }
        list.push(bar);
      }
      const out: BarRecord[] = [];
      const fourHourMs = timeframeToMs("4h");
      for (const [bucketTs, list] of buckets) {
        if (barCloseTs(bucketTs, "8h") > fetchTs) continue;
        if (options.sinceTs !== undefined && bucketTs < options.sinceTs) continue;
        if (options.untilTs !== undefined && bucketTs > options.untilTs) continue;
        list.sort((a, b) => a.tsEvent - b.tsEvent);
        const unique = list.filter(
          (item, idx, arr) => idx === 0 || item.tsEvent !== arr[idx - 1]!.tsEvent,
        );
        if (unique.length !== 2) continue;
        const b0 = unique[0]!;
        const b1 = unique[1]!;
        if (b1.tsEvent !== b0.tsEvent + fourHourMs) continue;
        const quoteVol =
          b0.quoteVolume !== undefined && b1.quoteVolume !== undefined
            ? addExchangeDecimal(b0.quoteVolume, b1.quoteVolume)
            : undefined;
        out.push(
          BarRecordSchema.parse({
            instrumentId: instrument.instrumentId,
            timeframe: "8h",
            tsEvent: bucketTs,
            tsAvailable: fetchTs,
            open: b0.open,
            high: cmpDec(b0.high, b1.high) >= 0 ? b0.high : b1.high,
            low: cmpDec(b0.low, b1.low) <= 0 ? b0.low : b1.low,
            close: b1.close,
            volume: addExchangeDecimal(b0.volume, b1.volume),
            ...(quoteVol !== undefined ? { quoteVolume: quoteVol } : {}),
            isClosed: true,
          }),
        );
      }
      out.sort((a, b) => a.tsEvent - b.tsEvent);
      const result =
        options.limit !== undefined && out.length > options.limit
          ? out.slice(out.length - options.limit)
          : out;
      if (res4h.degraded) {
        return {
          bars: result,
          coveredRanges: deriveCoverageFromBars(result),
          degraded: true,
        };
      }
      const untilBound = options.untilTs ?? fetchTs;
      const coveredEndTs = computeEligibleClosedEndTs(untilBound, fetchTs, "8h");
      const hitLimit = options.limit !== undefined && out.length >= options.limit;
      let coveredRanges: readonly BarCoverageInterval[];
      if (!hitLimit && options.sinceTs !== undefined && options.sinceTs < coveredEndTs) {
        coveredRanges = [{ startTs: options.sinceTs, endTs: coveredEndTs }];
      } else if (result.length > 0 && result[0]!.tsEvent < coveredEndTs) {
        coveredRanges = [{ startTs: result[0]!.tsEvent, endTs: coveredEndTs }];
      } else {
        coveredRanges = deriveCoverageFromBars(result);
      }
      return { bars: result, coveredRanges, degraded: false };
    }

    const initialFetchTs = this.now();
    const instId = toOkxInstId(instrument);
    const okxBar = OKX_BAR_PARAM_MAP[timeframe] ?? "1m";
    const initialUntilBound = options.untilTs ?? initialFetchTs;
    const sinceBound = options.sinceTs;
    const maxPages = options.limit ? Math.max(1, Math.ceil(options.limit / 100) + 1) : 200;

    const byTs = new Map<number, BarRecord>();

    // For 1m ranges extending older than 30 days ago, ingest OKX official module=2 archives first
    let minArchiveTs = Number.MAX_SAFE_INTEGER;
    let maxArchiveTs = -1;
    let archiveDegraded = false;
    if (
      timeframe === "1m" &&
      !(options.limit !== undefined && options.limit <= 1000) &&
      sinceBound !== undefined &&
      (initialUntilBound - sinceBound > THIRTY_DAYS_MS ||
        initialFetchTs - sinceBound > THIRTY_DAYS_MS)
    ) {
      const archiveUntil = Math.min(initialUntilBound, initialFetchTs - 86_400_000);
      if (archiveUntil >= sinceBound) {
        const archiveRes = await this.fetchArchiveRows(
          "2",
          instrument.contractType === "perpetual" ? "SWAP" : "SPOT",
          instId,
          sinceBound,
          archiveUntil,
          "monthly",
        );
        archiveDegraded = archiveRes.failed;
        const archiveReceiptTs = this.now();
        for (const cols of archiveRes.rows) {
          const tsOpen = parseSafeInt(cols[0]);
          if (tsOpen === null) continue;
          if (tsOpen < sinceBound || tsOpen > initialUntilBound) continue;
          if (barCloseTs(tsOpen, timeframe) > archiveReceiptTs) continue;
          if (tsOpen < minArchiveTs) minArchiveTs = tsOpen;
          if (tsOpen > maxArchiveTs) maxArchiveTs = tsOpen;
          byTs.set(
            tsOpen,
            normalizeOkxOhlcvRow(
              instrument,
              timeframe,
              [tsOpen, cols[1], cols[2], cols[3], cols[4], cols[5], cols[6], cols[7], cols[8]],
              archiveReceiptTs,
              true,
              "raw",
            ),
          );
        }
      }
    }

    const oneMinMs = timeframeToMs("1m");
    const archiveFullyCovered =
      byTs.size > 0 &&
      sinceBound !== undefined &&
      minArchiveTs <= sinceBound &&
      maxArchiveTs >= initialUntilBound - oneMinMs;
    const restSinceBound =
      byTs.size > 0 && sinceBound !== undefined && minArchiveTs <= sinceBound
        ? maxArchiveTs + oneMinMs
        : sinceBound;

    let degraded = archiveDegraded;
    if (!archiveFullyCovered) {
      let cursorAfter: number | undefined = initialUntilBound + timeframeToMs(timeframe);
      let completedNormally = false;
      for (let page = 0; page < maxPages; page += 1) {
        const endpoint = page === 0 && options.untilTs === undefined
          ? "/api/v5/market/candles"
          : "/api/v5/market/history-candles";
        const qs = new URLSearchParams({
          instId,
          bar: okxBar,
          limit: "100",
        });
        if (cursorAfter !== undefined && !(page === 0 && options.untilTs === undefined)) {
          qs.set("after", String(cursorAfter));
        }
        let rows: unknown;
        try {
          rows = await this.fetchOkxJson(`${endpoint}?${qs.toString()}`);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          if (page === 0 && byTs.size === 0) {
            this.okxRestWarnOrFail = true;
            this.health.recordComponentCheck({
              componentId: "feed:okx:rest",
              sourceLayer: "data-foundation",
              status: "fail",
              venue: OKX_VENUE,
              instrumentId: instrument.instrumentId,
              streamKey: `${instrument.instrumentId}:${timeframe}`,
              checkedTs: this.now(),
              message: `Failed to fetch OKX candles for ${instId}: ${detail}`,
            });
            throw new Error(`Failed to fetch OKX candles for ${instId}: ${detail}`, {
              cause: err,
            });
          }
          degraded = true;
          completedNormally = true;
          break;
        }
        const pageReceiptTs = this.now();
        if (!Array.isArray(rows) || rows.length === 0) {
          completedNormally = true;
          break;
        }

        let oldestTsInPage = Number.MAX_SAFE_INTEGER;
        let addedInPage = 0;
        for (const rawRow of rows) {
          if (!Array.isArray(rawRow)) continue;
          const tsOpen = parseSafeInt(rawRow[0]);
          if (tsOpen === null) continue;
          if (tsOpen < oldestTsInPage) oldestTsInPage = tsOpen;
          if (options.untilTs !== undefined && tsOpen > options.untilTs) continue;
          if (restSinceBound !== undefined && tsOpen < restSinceBound) continue;
          const confirmFlag = rawRow[8];
          if (confirmFlag === "0" || barCloseTs(tsOpen, timeframe) > pageReceiptTs) continue;
          if (!byTs.has(tsOpen)) {
            byTs.set(
              tsOpen,
              normalizeOkxOhlcvRow(instrument, timeframe, rawRow, pageReceiptTs, true, "raw"),
            );
            addedInPage += 1;
          }
        }

        if (oldestTsInPage === Number.MAX_SAFE_INTEGER) {
          completedNormally = true;
          break;
        }
        if (restSinceBound !== undefined && oldestTsInPage <= restSinceBound) {
          completedNormally = true;
          break;
        }
        if (options.limit !== undefined && byTs.size >= options.limit) {
          completedNormally = true;
          break;
        }
        if (addedInPage === 0 && cursorAfter !== undefined && oldestTsInPage >= cursorAfter) {
          completedNormally = true;
          break;
        }
        cursorAfter = oldestTsInPage;
      }
      if (!completedNormally) {
        degraded = true;
      }
    }

    const sorted = Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
    const result =
      options.limit !== undefined && sorted.length > options.limit
        ? sorted.slice(sorted.length - options.limit)
        : sorted;

    if (degraded) {
      return {
        bars: result,
        coveredRanges: deriveCoverageFromBars(result),
        degraded: true,
      };
    }

    const finalFetchTs = this.now();
    const untilBound = options.untilTs ?? finalFetchTs;
    const coveredEndTs = computeEligibleClosedEndTs(untilBound, finalFetchTs, timeframe);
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
    } else if (result.length > 0 && result[0]!.tsEvent < coveredEndTs) {
      const startTs =
        sinceBound !== undefined &&
        result[0]!.tsEvent <= alignBarOpenFloor(sinceBound, timeframe)
          ? sinceBound
          : result[0]!.tsEvent;
      coveredRanges =
        startTs < coveredEndTs
          ? [{ startTs, endTs: coveredEndTs }]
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

  private async fetchPaginatedCandlesForSeries(
    endpoint: string,
    instId: string,
    bar: string,
    sinceTs: number | undefined,
    untilTs: number | undefined,
    maxPages = 500,
  ): Promise<Map<number, DecimalStr>> {
    const out = new Map<number, DecimalStr>();
    let afterCursor: number | undefined = untilTs !== undefined ? untilTs + 60_000 : undefined;

    for (let page = 0; page < maxPages; page += 1) {
      const qs = new URLSearchParams({ instId, bar, limit: "100" });
      if (afterCursor !== undefined) {
        qs.set("after", String(afterCursor));
      }
      let rows: unknown;
      try {
        rows = await this.fetchOkxJson(`${endpoint}?${qs.toString()}`);
      } catch {
        break;
      }
      if (!Array.isArray(rows) || rows.length === 0) break;

      let oldest = Number.MAX_SAFE_INTEGER;
      for (const r of rows) {
        if (!Array.isArray(r)) continue;
        const ts = parseSafeInt(r[0]);
        if (ts === null) continue;
        if (ts < oldest) oldest = ts;
        if (untilTs !== undefined && ts > untilTs) continue;
        if (sinceTs !== undefined && ts < sinceTs) continue;
        const closeVal = r[4];
        if (closeVal !== undefined) {
          out.set(ts, normalizeExchangeDecimal(closeVal));
        }
      }

      if (oldest === Number.MAX_SAFE_INTEGER) break;
      if (sinceTs !== undefined && oldest <= sinceTs) break;
      if (afterCursor !== undefined && oldest >= afterCursor) break;
      afterCursor = oldest;
    }
    return out;
  }

  async fetchHistoricalDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    options: HistoricalQueryOptions = {},
  ): Promise<readonly DerivativeRecord[]> {
    if (instrument.contractType === "spot") {
      return [];
    }

    const fetchTs = this.now();
    if (this.injectedRestOnly && this.restClient) {
      const records: DerivativeRecord[] = [];
      const want = new Set(kinds);
      if (want.has("funding_rate") && this.restClient.fetchFundingRateHistory) {
        const hist = await this.restClient.fetchFundingRateHistory(
          instrument.symbol,
          options.sinceTs,
          options.limit,
        );
        for (const item of hist) {
          if (item.fundingRate === undefined || typeof item.timestamp !== "number") continue;
          if (options.untilTs !== undefined && item.timestamp > options.untilTs) continue;
          records.push(
            DerivativeRecordSchema.parse({
              instrumentId: instrument.instrumentId,
              kind: "funding_rate",
              granularity: "settlement",
              tsEvent: item.timestamp,
              tsAvailable: fetchTs,
              value: normalizeExchangeDecimal(item.fundingRate),
              ...(item.nextFundingTimestamp !== undefined
                ? { nextFundingTs: item.nextFundingTimestamp }
                : {}),
            }),
          );
        }
      }
      if ((want.has("mark_price") || want.has("index_price")) && this.restClient.fetchFundingRate) {
        const latest = await this.restClient.fetchFundingRate(instrument.symbol);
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
      records.sort((a, b) => a.tsEvent - b.tsEvent || a.kind.localeCompare(b.kind));
      return records;
    }

    const want = new Set(kinds);
    const instId = toOkxInstId(instrument);
    const uly = toOkxUnderlying(instrument);
    const untilTs = options.untilTs ?? fetchTs;
    const sinceTs = options.sinceTs ?? untilTs - FIVE_DAYS_MS;
    const dedup = new Map<string, DerivativeRecord>();
    const explicitGran = options.granularity;
    const explicitTf: Timeframe | undefined =
      explicitGran !== undefined && (TIMEFRAMES as readonly string[]).includes(explicitGran)
        ? (explicitGran as Timeframe)
        : undefined;

    const putRecord = (rec: DerivativeRecord): void => {
      if (rec.tsEvent < sinceTs || rec.tsEvent > untilTs) return;
      dedup.set(`${rec.kind}|${rec.granularity ?? ""}|${rec.tsEvent}`, rec);
    };

    const derivGroupTasks: Array<() => Promise<void>> = [];

    // #1 Funding rate (REST history up to 90d + module=3 bulk ZIP beyond 85d + current funding interval)
    if (want.has("funding_rate")) {
      derivGroupTasks.push(async () => {
        let fundingIntervalHours = instrument.fundingIntervalHours ?? 8;
        let latestNextFundingTs: number | undefined;
        try {
          const curData = await this.fetchOkxJson(`/api/v5/public/funding-rate?instId=${encodeURIComponent(instId)}`);
          if (Array.isArray(curData) && curData[0] && typeof curData[0] === "object") {
            const item = curData[0] as {
              fundingRate?: string;
              fundingTime?: string;
              nextFundingTime?: string;
            };
            const ft = parseSafeInt(item.fundingTime);
            const nft = parseSafeInt(item.nextFundingTime);
            if (ft !== null && nft !== null && nft > ft) {
              const diffHours = Math.round((nft - ft) / 3_600_000);
              if (diffHours > 0) fundingIntervalHours = diffHours;
            }
            latestNextFundingTs = nft ?? ft ?? undefined;
            if (item.fundingRate !== undefined && ft !== null) {
              putRecord(
                DerivativeRecordSchema.parse({
                  instrumentId: instrument.instrumentId,
                  kind: "funding_rate",
                  granularity: "settlement",
                  tsEvent: ft,
                  tsAvailable: fetchTs,
                  value: normalizeExchangeDecimal(item.fundingRate),
                  ...(latestNextFundingTs !== undefined ? { nextFundingTs: latestNextFundingTs } : {}),
                  fundingIntervalHours,
                }),
              );
            }
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          this.health.recordComponentCheck({
            componentId: `feed:okx:funding_rate:${instId}`,
            sourceLayer: "data-foundation",
            status: "warn",
            venue: OKX_VENUE,
            instrumentId: instrument.instrumentId,
            checkedTs: this.now(),
            message: `OKX current funding-rate fetch failed for ${instId}: ${detail}`,
          });
        }

        const fundingSubTasks: Promise<void>[] = [];
        if (fetchTs - sinceTs > EIGHTY_FIVE_DAYS_MS) {
          fundingSubTasks.push(
            (async () => {
              const zipRes = await this.fetchArchiveRows(
                "3",
                "SWAP",
                instId,
                sinceTs,
                untilTs,
                "monthly",
              );
              for (const cols of zipRes.rows) {
                // CSV header or data: instrument_name, funding_rate, realized_rate, funding_time
                const tsEvent = parseSafeInt(cols[cols.length - 1]);
                const rateRaw = cols[1];
                if (tsEvent === null || !rateRaw || !/^-?\d/.test(rateRaw)) continue;
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "funding_rate",
                    granularity: "settlement",
                    tsEvent,
                    tsAvailable: fetchTs,
                    value: normalizeExchangeDecimal(rateRaw),
                    fundingIntervalHours,
                  }),
                );
              }
            })(),
          );
        }

        if (untilTs >= fetchTs - 90 * 86_400_000) {
          fundingSubTasks.push(
            (async () => {
              let afterTs: number | undefined = untilTs + 1;
              for (let page = 0; page < 30; page += 1) {
                const qs = new URLSearchParams({ instId, limit: "100" });
                if (afterTs !== undefined) qs.set("after", String(afterTs));
                let rows: unknown;
                try {
                  rows = await this.fetchOkxJson(`/api/v5/public/funding-rate-history?${qs.toString()}`);
                } catch {
                  break;
                }
                if (!Array.isArray(rows) || rows.length === 0) break;
                let oldest = Number.MAX_SAFE_INTEGER;
                for (const raw of rows) {
                  if (!raw || typeof raw !== "object") continue;
                  const entry = raw as { fundingRate?: string; fundingTime?: string };
                  const tsEvent = parseSafeInt(entry.fundingTime);
                  if (tsEvent === null || entry.fundingRate === undefined) continue;
                  if (tsEvent < oldest) oldest = tsEvent;
                  putRecord(
                    DerivativeRecordSchema.parse({
                      instrumentId: instrument.instrumentId,
                      kind: "funding_rate",
                      granularity: "settlement",
                      tsEvent,
                      tsAvailable: fetchTs,
                      value: normalizeExchangeDecimal(entry.fundingRate),
                      fundingIntervalHours,
                    }),
                  );
                }
                if (oldest === Number.MAX_SAFE_INTEGER || oldest <= sinceTs) break;
                if (afterTs !== undefined && oldest >= afterTs) break;
                afterTs = oldest;
              }
            })(),
          );
        }
        await Promise.all(fundingSubTasks);
      });
    }

    // #2 Mark Price, #3 Index Price, #4 Premium Index (Basis)
    const needMark = want.has("mark_price") || want.has("premium_index");
    const needIndex = want.has("index_price") || want.has("premium_index");
    const spanMs = Math.max(0, untilTs - sinceTs);
    const candleTf: Timeframe | null =
      explicitGran === undefined
        ? spanMs > 90 * 86_400_000
          ? "1h"
          : "5m"
        : explicitTf !== undefined && explicitTf !== "8h"
          ? explicitTf
          : null;
    const candleBar = candleTf !== null ? OKX_BAR_PARAM_MAP[candleTf] : null;

    if ((needMark || needIndex) && candleTf !== null && candleBar !== null) {
      derivGroupTasks.push(async () => {
        const [markMap, indexMap] = await Promise.all([
          needMark
            ? this.fetchPaginatedCandlesForSeries(
                "/api/v5/market/history-mark-price-candles",
                instId,
                candleBar,
                sinceTs,
                untilTs,
              )
            : Promise.resolve(new Map<number, DecimalStr>()),
          needIndex
            ? this.fetchPaginatedCandlesForSeries(
                "/api/v5/market/history-index-candles",
                uly,
                candleBar,
                sinceTs,
                untilTs,
              )
            : Promise.resolve(new Map<number, DecimalStr>()),
        ]);

        if (want.has("mark_price")) {
          for (const [tsEvent, val] of markMap) {
            putRecord(
              DerivativeRecordSchema.parse({
                instrumentId: instrument.instrumentId,
                kind: "mark_price",
                granularity: candleTf,
                tsEvent,
                tsAvailable: fetchTs,
                value: alignPriceToTick(val, instrument.priceTick),
              }),
            );
          }
        }
        if (want.has("index_price")) {
          for (const [tsEvent, val] of indexMap) {
            putRecord(
              DerivativeRecordSchema.parse({
                instrumentId: instrument.instrumentId,
                kind: "index_price",
                granularity: candleTf,
                tsEvent,
                tsAvailable: fetchTs,
                value: alignPriceToTick(val, instrument.priceTick),
              }),
            );
          }
        }
        if (want.has("premium_index")) {
          for (const [tsEvent, markVal] of markMap) {
            const indexVal = indexMap.get(tsEvent);
            if (!indexVal || cmpDec(indexVal, assertDecimalStr("0")) <= 0) continue;
            const diff = subtractExchangeDecimal(markVal, indexVal);
            const premium = divideExchangeDecimal(diff, indexVal);
            putRecord(
              DerivativeRecordSchema.parse({
                instrumentId: instrument.instrumentId,
                kind: "premium_index",
                granularity: candleTf,
                tsEvent,
                tsAvailable: fetchTs,
                value: premium,
              }),
            );
          }
        }
      });
    }

    // #5 Taker buy/sell, #6 Open Interest (coin + USD), #7 Long/Short ratios
    const needOi = want.has("open_interest") || want.has("open_interest_value");
    const needTaker = want.has("taker_buy_volume") || want.has("taker_sell_volume");
    const ratioEndpoints: Array<{
      readonly kind: DerivativeKind;
      readonly path: string;
    }> = [
      {
        kind: "top_long_short_position_ratio",
        path: "/api/v5/rubik/stat/contracts/long-short-position-ratio-contract-top-trader",
      },
      {
        kind: "top_long_short_account_ratio",
        path: "/api/v5/rubik/stat/contracts/long-short-account-ratio-contract-top-trader",
      },
      {
        kind: "global_long_short_ratio",
        path: "/api/v5/rubik/stat/contracts/long-short-account-ratio",
      },
    ];

    const rubikTasks: Array<() => Promise<void>> = [];
    if (explicitGran !== undefined) {
      const contractRule = OKX_RUBIK_CONTRACT_PERIODS[explicitGran];
      if (contractRule && untilTs >= fetchTs - contractRule.lookbackDays * 86_400_000) {
        if (needOi) {
          rubikTasks.push(async () => {
            const oiRows = await this.fetchPaginatedRubikRows(
              `/api/v5/rubik/stat/contracts/open-interest-history?instId=${encodeURIComponent(instId)}`,
              contractRule.apiPeriod,
              sinceTs,
              untilTs,
            );
            for (const row of oiRows) {
              const tsEvent = parseSafeInt(row[0]);
              if (tsEvent === null) continue;
              if (want.has("open_interest") && row[2] !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "open_interest",
                    granularity: explicitGran,
                    tsEvent,
                    tsAvailable: fetchTs,
                    value: normalizeExchangeDecimal(row[2]),
                  }),
                );
              }
              if (want.has("open_interest_value") && row[3] !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "open_interest_value",
                    granularity: explicitGran,
                    tsEvent,
                    tsAvailable: fetchTs,
                    value: normalizeExchangeDecimal(row[3]),
                  }),
                );
              }
            }
          });
        }

        for (const spec of ratioEndpoints) {
          if (!want.has(spec.kind)) continue;
          if (spec.kind === "global_long_short_ratio") {
            const globalRule = OKX_RUBIK_GLOBAL_LS_PERIODS[explicitGran];
            if (!globalRule || untilTs < fetchTs - globalRule.lookbackDays * 86_400_000) {
              continue;
            }
          }
          const paramKey =
            spec.kind === "global_long_short_ratio"
              ? `ccy=${encodeURIComponent(instrument.baseAsset)}`
              : `instId=${encodeURIComponent(instId)}`;
          rubikTasks.push(async () => {
            const ratioRows = await this.fetchPaginatedRubikRows(
              `${spec.path}?${paramKey}`,
              contractRule.apiPeriod,
              sinceTs,
              untilTs,
            );
            for (const row of ratioRows) {
              const tsEvent = parseSafeInt(row[0]);
              if (tsEvent === null || row[1] === undefined) continue;
              putRecord(
                DerivativeRecordSchema.parse({
                  instrumentId: instrument.instrumentId,
                  kind: spec.kind,
                  granularity: explicitGran,
                  tsEvent,
                  tsAvailable: fetchTs,
                  value: normalizeExchangeDecimal(row[1]),
                }),
              );
            }
          });
        }

        if (needTaker) {
          rubikTasks.push(async () => {
            const takerRows = await this.fetchPaginatedRubikRows(
              `/api/v5/rubik/stat/taker-volume-contract?instId=${encodeURIComponent(instId)}&unit=1`,
              contractRule.apiPeriod,
              sinceTs,
              untilTs,
            );
            for (const row of takerRows) {
              const tsEvent = parseSafeInt(row[0]);
              if (tsEvent === null) continue;
              if (want.has("taker_sell_volume") && row[1] !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "taker_sell_volume",
                    granularity: explicitGran,
                    tsEvent,
                    tsAvailable: fetchTs,
                    value: normalizeExchangeDecimal(row[1]),
                  }),
                );
              }
              if (want.has("taker_buy_volume") && row[2] !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "taker_buy_volume",
                    granularity: explicitGran,
                    tsEvent,
                    tsAvailable: fetchTs,
                    value: normalizeExchangeDecimal(row[2]),
                  }),
                );
              }
            }
          });
        }
      }
    } else {
      // Legacy un-scoped stitching (1D/1H/5m for OI & L/S, 5m only for taker volume)
      const statPeriods: string[] = [];
      if (sinceTs < fetchTs - SIXTY_DAYS_MS && untilTs >= fetchTs - 1_460 * 86_400_000) {
        statPeriods.push("1D");
      }
      if (sinceTs < fetchTs - FIVE_DAYS_MS && untilTs >= fetchTs - SIXTY_DAYS_MS) {
        statPeriods.push("1H");
      }
      if (untilTs >= fetchTs - FIVE_DAYS_MS) {
        statPeriods.push("5m");
      }

      for (const period of statPeriods) {
        const canonicalGran = okxPeriodToCanonicalGranularity(period);
        if (needOi) {
          rubikTasks.push(async () => {
            const oiRows = await this.fetchPaginatedRubikRows(
              `/api/v5/rubik/stat/contracts/open-interest-history?instId=${encodeURIComponent(instId)}`,
              period,
              sinceTs,
              untilTs,
            );
            for (const row of oiRows) {
              const tsEvent = parseSafeInt(row[0]);
              if (tsEvent === null) continue;
              // [ts, oiContracts, oiCoin, oiUsd]
              if (want.has("open_interest") && row[2] !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "open_interest",
                    granularity: canonicalGran,
                    tsEvent,
                    tsAvailable: fetchTs,
                    value: normalizeExchangeDecimal(row[2]),
                  }),
                );
              }
              if (want.has("open_interest_value") && row[3] !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "open_interest_value",
                    granularity: canonicalGran,
                    tsEvent,
                    tsAvailable: fetchTs,
                    value: normalizeExchangeDecimal(row[3]),
                  }),
                );
              }
            }
          });
        }

        for (const spec of ratioEndpoints) {
          if (!want.has(spec.kind)) continue;
          const paramKey =
            spec.kind === "global_long_short_ratio"
              ? `ccy=${encodeURIComponent(instrument.baseAsset)}`
              : `instId=${encodeURIComponent(instId)}`;
          rubikTasks.push(async () => {
            const ratioRows = await this.fetchPaginatedRubikRows(
              `${spec.path}?${paramKey}`,
              period,
              sinceTs,
              untilTs,
            );
            for (const row of ratioRows) {
              const tsEvent = parseSafeInt(row[0]);
              if (tsEvent === null || row[1] === undefined) continue;
              putRecord(
                DerivativeRecordSchema.parse({
                  instrumentId: instrument.instrumentId,
                  kind: spec.kind,
                  granularity: canonicalGran,
                  tsEvent,
                  tsAvailable: fetchTs,
                  value: normalizeExchangeDecimal(row[1]),
                }),
              );
            }
          });
        }
      }

      if (needTaker && untilTs >= fetchTs - FIVE_DAYS_MS) {
        rubikTasks.push(async () => {
          const takerRows = await this.fetchPaginatedRubikRows(
            `/api/v5/rubik/stat/taker-volume-contract?instId=${encodeURIComponent(instId)}&unit=1`,
            "5m",
            sinceTs,
            untilTs,
          );
          for (const row of takerRows) {
            const tsEvent = parseSafeInt(row[0]);
            if (tsEvent === null) continue;
            // [ts, sellVol, buyVol]
            if (want.has("taker_sell_volume") && row[1] !== undefined) {
              putRecord(
                DerivativeRecordSchema.parse({
                  instrumentId: instrument.instrumentId,
                  kind: "taker_sell_volume",
                  granularity: "5m",
                  tsEvent,
                  tsAvailable: fetchTs,
                  value: normalizeExchangeDecimal(row[1]),
                }),
              );
            }
            if (want.has("taker_buy_volume") && row[2] !== undefined) {
              putRecord(
                DerivativeRecordSchema.parse({
                  instrumentId: instrument.instrumentId,
                  kind: "taker_buy_volume",
                  granularity: "5m",
                  tsEvent,
                  tsAvailable: fetchTs,
                  value: normalizeExchangeDecimal(row[2]),
                }),
              );
            }
          }
        });
      }
    }

    if (rubikTasks.length > 0) {
      derivGroupTasks.push(async () => {
        await runWithConcurrency(rubikTasks, OKX_RUBIK_CONCURRENCY, (fn) => fn());
      });
    }

    if (derivGroupTasks.length > 0) {
      await Promise.all(derivGroupTasks.map((fn) => fn()));
    }

    return Array.from(dedup.values()).sort(
      (a, b) =>
        a.tsEvent - b.tsEvent ||
        a.kind.localeCompare(b.kind) ||
        (a.granularity ?? "").localeCompare(b.granularity ?? ""),
    );
  }

  private async fetchPaginatedRubikRows(
    basePathWithParam: string,
    period: string,
    sinceTs: number,
    untilTs: number,
    maxPages = 16,
  ): Promise<readonly (readonly unknown[])[]> {
    const collected: (readonly unknown[])[] = [];
    let endCursor = untilTs + 1;
    const beginParam = Math.max(0, sinceTs - 1);

    for (let page = 0; page < maxPages; page += 1) {
      const qs = new URLSearchParams({
        period,
        limit: "100",
        begin: String(beginParam),
        end: String(endCursor),
      });
      const sep = basePathWithParam.includes("?") ? "&" : "?";
      let rows: unknown;
      try {
        rows = await this.fetchOkxJson(`${basePathWithParam}${sep}${qs.toString()}`);
      } catch {
        break;
      }
      if (!Array.isArray(rows) || rows.length === 0) {
        break;
      }
      let oldestTs = Number.MAX_SAFE_INTEGER;
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        collected.push(row);
        const ts = parseSafeInt(row[0]);
        if (ts !== null && ts < oldestTs) {
          oldestTs = ts;
        }
      }
      if (
        rows.length < 100 ||
        oldestTs === Number.MAX_SAFE_INTEGER ||
        oldestTs <= sinceTs ||
        oldestTs >= endCursor
      ) {
        break;
      }
      endCursor = oldestTs;
    }

    return collected;
  }

  async *streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
    _callbacks?: import("./market-feed.js").BarStreamCallbacks,
  ): AsyncIterable<MarketTickEvent> {
    const ws = this.getWs();
    const barState: {
      currentOpenBar: BarRecord | null;
      nativeOpenBar: BarRecord | null;
      lastClosedTsEvent: number;
      dirtyByTrade: boolean;
    } = {
      currentOpenBar: null,
      nativeOpenBar: null,
      lastClosedTsEvent: -1,
      dirtyByTrade: false,
    };

    if (!this.enableTradeFormingBars || typeof ws.watchTrades !== "function") {
      while (!signal?.aborted) {
        const raced = await raceWithAbort(ws.watchOHLCV(instrument.symbol, timeframe), signal);
        if (raced.aborted) {
          if (isStaleStreamAbort(signal)) {
            await this.resetWsClient(ws);
          }
          break;
        }
        const batch = raced.value;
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
            barState.currentOpenBar &&
            tsOpen > barState.currentOpenBar.tsEvent &&
            barState.currentOpenBar.tsEvent > barState.lastClosedTsEvent
          ) {
            const finalizedPrev = sorted.find((row) => row[0] === barState.currentOpenBar?.tsEvent);
            const closedPrev = finalizedPrev
              ? normalizeOkxOhlcvRow(instrument, timeframe, finalizedPrev, tsAvailable, true, "ccxt")
              : { ...barState.currentOpenBar, isClosed: true, tsAvailable };
            barState.lastClosedTsEvent = closedPrev.tsEvent;
            barState.currentOpenBar = null;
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
            if (tsOpen > barState.lastClosedTsEvent) {
              const closedBar = normalizeOkxOhlcvRow(
                instrument,
                timeframe,
                tuple,
                tsAvailable,
                true,
                "ccxt",
              );
              barState.lastClosedTsEvent = closedBar.tsEvent;
              barState.currentOpenBar = null;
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

          if (tsOpen <= barState.lastClosedTsEvent) {
            continue;
          }
          const candidate = normalizeOkxOhlcvRow(
            instrument,
            timeframe,
            tuple,
            tsAvailable,
            false,
            "ccxt",
          );
          if (!barState.currentOpenBar || !sameOhlcvBar(barState.currentOpenBar, candidate)) {
            barState.currentOpenBar = candidate;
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
      return;
    }

    const streamController = new AbortController();
    const streamSignal = streamController.signal;
    const forwardAbort = (): void => {
      streamController.abort(signal?.reason);
    };
    if (signal?.aborted) {
      return;
    }
    signal?.addEventListener("abort", forwardAbort, { once: true });

    const queue: MarketTickEvent[] = [];
    let wake: (() => void) | null = null;
    let streamError: unknown = null;
    let ohlcvDone = false;
    let lastTradePreviewEmitTs = 0;
    let pendingTradeTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingTradePreview = false;
    const zeroDec = assertDecimalStr("0");
    const throttleMs = this.tradeFormingThrottleMs;

    const notifyWake = (): void => {
      const fn = wake;
      wake = null;
      fn?.();
    };
    const cancelPendingTradePreview = (): void => {
      pendingTradePreview = false;
      if (pendingTradeTimer !== null) {
        clearTimeout(pendingTradeTimer);
        pendingTradeTimer = null;
      }
    };
    const flushTradePreview = (): void => {
      if (pendingTradeTimer !== null) {
        clearTimeout(pendingTradeTimer);
        pendingTradeTimer = null;
      }
      pendingTradePreview = false;
      if (
        !barState.currentOpenBar ||
        barState.currentOpenBar.isClosed ||
        barState.currentOpenBar.tsEvent <= barState.lastClosedTsEvent
      ) {
        return;
      }
      lastTradePreviewEmitTs = this.now();
      queue.push({
        instrumentId: instrument.instrumentId,
        timeframe,
        tsEvent: barState.currentOpenBar.tsEvent,
        tsAvailable: barState.currentOpenBar.tsAvailable,
        bar: barState.currentOpenBar,
        isBarClosed: false,
      });
      notifyWake();
    };

    const ohlcvTask = (async () => {
      try {
        while (!streamSignal.aborted) {
          const raced = await raceWithAbort(ws.watchOHLCV(instrument.symbol, timeframe), streamSignal);
          if (raced.aborted) {
            if (isStaleStreamAbort(signal)) {
              await this.resetWsClient(ws);
            }
            break;
          }
          const batch = raced.value;
          if (streamSignal.aborted || batch.length === 0) {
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
              barState.currentOpenBar &&
              tsOpen > barState.currentOpenBar.tsEvent &&
              barState.currentOpenBar.tsEvent > barState.lastClosedTsEvent
            ) {
              cancelPendingTradePreview();
              const finalizedPrev = sorted.find((row) => row[0] === barState.currentOpenBar?.tsEvent);
              if (finalizedPrev) {
                const closedPrev = normalizeOkxOhlcvRow(
                  instrument,
                  timeframe,
                  finalizedPrev,
                  tsAvailable,
                  true,
                  "ccxt",
                );
                barState.lastClosedTsEvent = closedPrev.tsEvent;
                barState.currentOpenBar = null;
                barState.nativeOpenBar = null;
                barState.dirtyByTrade = false;
                queue.push({
                  instrumentId: instrument.instrumentId,
                  timeframe,
                  tsEvent: closedPrev.tsEvent,
                  tsAvailable,
                  bar: closedPrev,
                  isBarClosed: true,
                });
                notifyWake();
              } else if (!barState.dirtyByTrade && barState.nativeOpenBar) {
                const closedPrev: BarRecord = {
                  ...barState.nativeOpenBar,
                  isClosed: true,
                  tsAvailable,
                };
                barState.lastClosedTsEvent = closedPrev.tsEvent;
                barState.currentOpenBar = null;
                barState.nativeOpenBar = null;
                barState.dirtyByTrade = false;
                queue.push({
                  instrumentId: instrument.instrumentId,
                  timeframe,
                  tsEvent: closedPrev.tsEvent,
                  tsAvailable,
                  bar: closedPrev,
                  isBarClosed: true,
                });
                notifyWake();
              } else {
                // Trade-mutated preview missed its finalized OHLCV row: drop preview so gap heal fetches authoritative closed bar.
                barState.currentOpenBar = null;
                barState.nativeOpenBar = null;
                barState.dirtyByTrade = false;
              }
            }

            if (!isLastInBatch) {
              if (tsOpen > barState.lastClosedTsEvent) {
                cancelPendingTradePreview();
                const closedBar = normalizeOkxOhlcvRow(
                  instrument,
                  timeframe,
                  tuple,
                  tsAvailable,
                  true,
                  "ccxt",
                );
                barState.lastClosedTsEvent = closedBar.tsEvent;
                barState.currentOpenBar = null;
                barState.nativeOpenBar = null;
                barState.dirtyByTrade = false;
                queue.push({
                  instrumentId: instrument.instrumentId,
                  timeframe,
                  tsEvent: closedBar.tsEvent,
                  tsAvailable,
                  bar: closedBar,
                  isBarClosed: true,
                });
                notifyWake();
              }
              continue;
            }

            if (tsOpen <= barState.lastClosedTsEvent) {
              continue;
            }
            const candidate = normalizeOkxOhlcvRow(
              instrument,
              timeframe,
              tuple,
              tsAvailable,
              false,
              "ccxt",
            );
            const wasDirtyByTrade = barState.dirtyByTrade;
            barState.nativeOpenBar = candidate;
            barState.dirtyByTrade = false;
            if (!barState.currentOpenBar || !sameOhlcvBar(barState.currentOpenBar, candidate)) {
              cancelPendingTradePreview();
              barState.currentOpenBar = candidate;
              queue.push({
                instrumentId: instrument.instrumentId,
                timeframe,
                tsEvent: candidate.tsEvent,
                tsAvailable,
                bar: candidate,
                isBarClosed: false,
              });
              notifyWake();
            } else if (wasDirtyByTrade) {
              cancelPendingTradePreview();
              barState.currentOpenBar = candidate;
            }
          }
        }
      } catch (err) {
        if (!streamSignal.aborted) {
          streamError = err;
        }
      } finally {
        ohlcvDone = true;
        cancelPendingTradePreview();
        streamController.abort();
        notifyWake();
      }
    })();

    const watchTradesFn = ws.watchTrades.bind(ws);
    const tradesTask = (async () => {
      while (!streamSignal.aborted) {
        try {
          const raced = await raceWithAbort(watchTradesFn(instrument.symbol), streamSignal);
          if (raced.aborted) {
            break;
          }
          const trades = raced.value;
          if (!Array.isArray(trades) || trades.length === 0) {
            continue;
          }
          const openBar = barState.currentOpenBar;
          if (!openBar || openBar.isClosed || openBar.tsEvent <= barState.lastClosedTsEvent) {
            continue;
          }
          const closeTs = barCloseTs(openBar.tsEvent, timeframe);
          const tsAvailable = this.now();
          let nextHigh: DecimalStr = openBar.high;
          let nextLow: DecimalStr = openBar.low;
          let nextClose: DecimalStr = openBar.close;
          let changed = false;
          for (const trade of trades) {
            if (!trade || trade.price === undefined || trade.price === null) continue;
            if (typeof trade.price === "string" && trade.price.trim().length === 0) continue;
            const tradeTs = typeof trade.timestamp === "number" ? trade.timestamp : tsAvailable;
            if (tradeTs < openBar.tsEvent || tradeTs >= closeTs) continue;
            let priceDec: DecimalStr;
            try {
              priceDec = normalizeExchangeDecimal(trade.price);
            } catch {
              continue;
            }
            if (cmpDec(priceDec, zeroDec) <= 0) continue;
            nextHigh = maxDec(nextHigh, priceDec);
            nextLow = minDec(nextLow, priceDec);
            nextClose = priceDec;
            changed = true;
          }
          if (
            changed &&
            (nextHigh !== openBar.high || nextLow !== openBar.low || nextClose !== openBar.close)
          ) {
            barState.currentOpenBar = {
              ...openBar,
              high: nextHigh,
              low: nextLow,
              close: nextClose,
              tsAvailable,
              isClosed: false,
            };
            barState.dirtyByTrade = true;
            if (throttleMs <= 0 || tsAvailable - lastTradePreviewEmitTs >= throttleMs) {
              flushTradePreview();
            } else {
              pendingTradePreview = true;
              if (pendingTradeTimer === null) {
                pendingTradeTimer = setTimeout(() => {
                  pendingTradeTimer = null;
                  if (pendingTradePreview && !streamSignal.aborted) {
                    flushTradePreview();
                  }
                }, throttleMs - (tsAvailable - lastTradePreviewEmitTs));
                pendingTradeTimer.unref?.();
              }
            }
          }
        } catch {
          if (streamSignal.aborted) {
            break;
          }
          await sleepWithAbort(1_000, streamSignal);
        }
      }
    })();

    try {
      while (!streamSignal.aborted || queue.length > 0) {
        while (queue.length > 0) {
          const next = queue.shift()!;
          yield next;
          if (signal?.aborted) return;
        }
        if (streamError !== null) {
          throw streamError;
        }
        if (ohlcvDone || streamSignal.aborted) {
          break;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      if (streamError !== null) {
        throw streamError;
      }
    } finally {
      cancelPendingTradePreview();
      streamController.abort();
      signal?.removeEventListener("abort", forwardAbort);
      await Promise.allSettled([ohlcvTask, tradesTask]);
    }
  }

  async *streamDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord> {
    if (this.closed || instrument.contractType === "spot" || signal?.aborted) {
      return;
    }
    const want = new Set(kinds);
    const ws = this.getWs();
    const instId = toOkxInstId(instrument);

    const streamController = new AbortController();
    const streamSignal = streamController.signal;
    const queue: DerivativeRecord[] = [];
    let wake: (() => void) | null = null;
    // All concurrent producers must resume when the same batch has been consumed.
    let drain: PromiseWithResolvers<void> | null = null;
    let streamError: unknown = null;
    const notifyWake = (): void => {
      const fn = wake;
      wake = null;
      fn?.();
    };
    const notifyDrain = (): void => {
      drain?.resolve();
      drain = null;
    };
    const waitForDrain = async (): Promise<void> => {
      while (queue.length > 0 && !streamSignal.aborted) {
        drain ??= Promise.withResolvers<void>();
        await drain.promise;
      }
    };
    const pushItem = (rec: DerivativeRecord): void => {
      if (streamSignal.aborted) return;
      queue.push(rec);
      notifyWake();
    };

    const tasks: Promise<void>[] = [];
    const canWatch = !this.hasCustomFetchFn || this.injectedWsClient;
    const pair = `${instrument.baseAsset}/${instrument.quoteAsset}`;
    const underlying = toOkxUnderlying(instrument);
    const watchIndex = want.has("index_price") && (canWatch || this.indexTickers)
      ? this.subscribeIndex(ws, underlying, pair, streamSignal)
      : undefined;
    const onWsFailure = (err: unknown): void => {
      if (streamSignal.aborted) return;
      streamError = err;
      streamController.abort();
      notifyWake();
      notifyDrain();
    };

    // OKX publishes idxPx under the underlying pair, not the perpetual's mark-price.
    if (watchIndex) {
      tasks.push(
        (async () => {
          while (!streamSignal.aborted) {
            this.throwIfOkxRateLimited(`index-tickers:${underlying}`);
            const raced = await raceWithAbort(
              watchIndex(),
              streamSignal,
            ).catch((err) => this.handleOkxCcxtRateLimitError(err));
            if (raced.aborted || streamSignal.aborted) break;
            const ticker = raced.value;
            const tsEvent = parseSafeInt(ticker.info?.ts ?? ticker.timestamp);
            const value = safeOkxNonNegDecimal(ticker.info?.idxPx ?? ticker.indexPrice);
            if (
              (ticker.info?.instId !== undefined && ticker.info.instId !== underlying) ||
              (ticker.symbol !== undefined && ticker.symbol !== pair) ||
              tsEvent === null || tsEvent === 0 || value === undefined || value === "0"
            ) {
              throw new Error(`Invalid OKX index-tickers update for ${underlying}`);
            }
            this.resolveOkxRateLimitIfClear();
            pushItem(DerivativeRecordSchema.parse({
              instrumentId: instrument.instrumentId,
              kind: "index_price",
              tsEvent,
              tsAvailable: this.now(),
              value,
            }));
            await waitForDrain();
          }
        })().catch((error: unknown) => {
          if (error instanceof ccxt.BadSymbol) {
            error = new UnsupportedDerivativeChannelError(error.message);
          }
          if (error instanceof UnsupportedDerivativeChannelError && tasks.length > 1) {
            // Direct mode reads several derivative kinds in one iterator.
            this.health.recordComponentCheck({
              componentId: `feed:okx:index_price:${instrument.instrumentId}`,
              sourceLayer: "data-foundation",
              status: "warn",
              venue: OKX_VENUE,
              instrumentId: instrument.instrumentId,
              checkedTs: this.now(),
              message: error.message,
              details: { advisory: true },
            });
            return;
          }
          onWsFailure(error);
        }),
      );
    }

    const needWsMarkLoop =
      want.has("mark_price") ||
      (want.has("index_price") && !watchIndex) ||
      want.has("premium_index") ||
      want.has("funding_rate");
    const shouldRunWsMarkLoop =
      needWsMarkLoop &&
      canWatch &&
      Boolean(ws.watchMarkPrice || ws.watchFundingRate);

    // Mark / Index / Funding WS loop
    if (shouldRunWsMarkLoop) {
      tasks.push(
        (async () => {
          try {
            while (!streamSignal.aborted) {
              this.throwIfOkxRateLimited(`watchMarkPrice:${instrument.symbol}`);
              let update: RawFundingRateEntry;
              try {
                const raced = await raceWithAbort(
                  ws.watchMarkPrice
                    ? ws.watchMarkPrice(instrument.symbol)
                    : ws.watchFundingRate!(instrument.symbol),
                  streamSignal,
                );
                if (raced.aborted) break;
                update = raced.value;
                this.resolveOkxRateLimitIfClear();
              } catch (err) {
                this.handleOkxCcxtRateLimitError(err);
              }
              if (streamSignal.aborted) break;
              const tsAvailable = this.now();
              const tsEvent = typeof update.timestamp === "number" ? update.timestamp : tsAvailable;
              let markDec: DecimalStr | null = null;
              let indexDec: DecimalStr | null = null;

              if (update.markPrice !== undefined) {
                markDec = alignPriceToTick(update.markPrice, instrument.priceTick);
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
              if (update.indexPrice !== undefined) {
                indexDec = alignPriceToTick(update.indexPrice, instrument.priceTick);
                if (want.has("index_price") && !watchIndex) {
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
              if (want.has("funding_rate") && update.fundingRate !== undefined) {
                pushItem(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "funding_rate",
                    granularity: "predicted",
                    tsEvent,
                    tsAvailable,
                    value: normalizeExchangeDecimal(update.fundingRate),
                    ...(update.nextFundingTimestamp !== undefined
                      ? { nextFundingTs: update.nextFundingTimestamp }
                      : {}),
                    ...(instrument.fundingIntervalHours !== undefined
                      ? { fundingIntervalHours: instrument.fundingIntervalHours }
                      : {}),
                  }),
                );
              }
              await waitForDrain();
            }
          } catch (err) {
            onWsFailure(err);
          }
        })(),
      );
    }

    // Periodic OI + Funding + Ratio poller (unless pure mock WS without fetchFn)
    const shouldPollRest = !this.injectedRestOnly && (!this.injectedWsClient || this.hasCustomFetchFn);
    if (shouldPollRest) {
      const needRealtimeRestPoll =
        want.has("open_interest") || want.has("open_interest_value") || want.has("funding_rate");
      if (needRealtimeRestPoll) {
        tasks.push(
          (async () => {
            while (!streamSignal.aborted) {
              if (!(this.okxRateLimitedUntilTs > 0 && this.now() < this.okxRateLimitedUntilTs)) {
                try {
                  if (want.has("open_interest") || want.has("open_interest_value")) {
                    const oiData = await this.fetchOkxJson(
                      `/api/v5/public/open-interest?instType=SWAP&instId=${encodeURIComponent(instId)}`,
                      streamSignal,
                    );
                    const tsAvailable = this.now();
                    if (Array.isArray(oiData) && oiData[0] && typeof oiData[0] === "object") {
                      const row = oiData[0] as {
                        oiCcy?: string;
                        oiUsd?: string;
                        ts?: string;
                      };
                      const tsEvent = parseSafeInt(row.ts) ?? tsAvailable;
                      if (want.has("open_interest") && row.oiCcy !== undefined) {
                        pushItem(
                          DerivativeRecordSchema.parse({
                            instrumentId: instrument.instrumentId,
                            kind: "open_interest",
                            tsEvent,
                            tsAvailable,
                            value: normalizeExchangeDecimal(row.oiCcy),
                          }),
                        );
                      }
                      if (want.has("open_interest_value") && row.oiUsd !== undefined) {
                        pushItem(
                          DerivativeRecordSchema.parse({
                            instrumentId: instrument.instrumentId,
                            kind: "open_interest_value",
                            tsEvent,
                            tsAvailable,
                            value: normalizeExchangeDecimal(row.oiUsd),
                          }),
                        );
                      }
                    }
                  }

                  if (want.has("funding_rate")) {
                    const frData = await this.fetchOkxJson(
                      `/api/v5/public/funding-rate?instId=${encodeURIComponent(instId)}`,
                      streamSignal,
                    );
                    const tsAvailable = this.now();
                    if (Array.isArray(frData) && frData[0] && typeof frData[0] === "object") {
                      const row = frData[0] as {
                        fundingRate?: string;
                        fundingTime?: string;
                        nextFundingTime?: string;
                        ts?: string;
                      };
                      const rawTs = parseSafeInt(row.ts);
                      const tsEvent =
                        rawTs !== null && rawTs <= tsAvailable ? rawTs : tsAvailable;
                      const fundingTimeTs = parseSafeInt(row.fundingTime);
                      const nextFundingTimeTs = parseSafeInt(row.nextFundingTime);
                      const nextFundingTs = fundingTimeTs ?? undefined;
                      const fundingIntervalHours =
                        fundingTimeTs !== null &&
                        nextFundingTimeTs !== null &&
                        nextFundingTimeTs > fundingTimeTs
                          ? Math.max(1, Math.round((nextFundingTimeTs - fundingTimeTs) / 3_600_000))
                          : (instrument.fundingIntervalHours ?? 8);
                      if (row.fundingRate !== undefined) {
                        pushItem(
                          DerivativeRecordSchema.parse({
                            instrumentId: instrument.instrumentId,
                            kind: "funding_rate",
                            granularity: "predicted",
                            tsEvent,
                            tsAvailable,
                            value: normalizeExchangeDecimal(row.fundingRate),
                            ...(nextFundingTs !== undefined ? { nextFundingTs } : {}),
                            fundingIntervalHours,
                          }),
                        );
                      }
                    }
                  }

                  await waitForDrain();
                  if (this.derivPollWarnedInstruments.delete(instrument.instrumentId)) {
                    this.health.recordComponentCheck({
                      componentId: `feed:okx:deriv_poll:${instrument.instrumentId}`,
                      sourceLayer: "data-foundation",
                      status: "pass",
                      venue: OKX_VENUE,
                      instrumentId: instrument.instrumentId,
                      streamKey: `deriv:${instrument.instrumentId}`,
                      checkedTs: this.now(),
                    });
                  }
                } catch (err) {
                  if (streamSignal.aborted || this.closed) {
                    break;
                  }
                  this.derivPollWarnedInstruments.add(instrument.instrumentId);
                  const detail = err instanceof Error ? err.message : String(err);
                  this.health.recordComponentCheck({
                    componentId: `feed:okx:deriv_poll:${instrument.instrumentId}`,
                    sourceLayer: "data-foundation",
                    status: "warn",
                    venue: OKX_VENUE,
                    instrumentId: instrument.instrumentId,
                    streamKey: `deriv:${instrument.instrumentId}`,
                    checkedTs: this.now(),
                    message: `OKX derivative REST poll failed: ${detail}`,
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
          "top_long_short_position_ratio",
          "top_long_short_account_ratio",
          "global_long_short_ratio",
          "taker_buy_volume",
          "taker_sell_volume",
        ] as const
      ).filter((k) => want.has(k));

      if (periodicKinds.length > 0) {
        tasks.push(
          runPeriodicDerivPoller({
            instrumentId: instrument.instrumentId,
            venue: OKX_VENUE,
            componentId: `feed:okx:deriv_periodic_poll:${instrument.instrumentId}`,
            errorPrefix: "OKX",
            periodicKinds,
            signal: streamSignal,
            now: this.now,
            health: this.health,
            bucketMs: this.periodicDerivBucketMs,
            settleDelayMs: this.periodicDerivSettleDelayMs,
            fetchRecent: (sinceTs, untilTs) =>
              this.fetchHistoricalDerivatives(instrument, periodicKinds, { sinceTs, untilTs }),
            onItem: pushItem,
            onBatchComplete: () => waitForDrain(),
          }),
        );
      }
    }

    if (tasks.length === 0) {
      return;
    }

    const onAbort = () => {
      streamController.abort();
      notifyWake();
      notifyDrain();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    this.closeController.signal.addEventListener("abort", onAbort, { once: true });

    try {
      while (!this.closed && !signal?.aborted) {
        while (queue.length > 0) {
          const next = queue.shift()!;
          yield next;
          if (this.closed || signal?.aborted) return;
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
      this.closeController.signal.removeEventListener("abort", onAbort);
      streamController.abort();
      notifyDrain();
      await Promise.allSettled(tasks);
    }
  }

  async discoverInstruments(venue: string): Promise<readonly Instrument[]> {
    if (venue !== OKX_VENUE) {
      return [];
    }

    const byId = new Map<string, Instrument>();
    const parseOkxInstruments = async (instType: "SWAP" | "SPOT"): Promise<number> => {
      const data = await this.fetchOkxJson(`/api/v5/public/instruments?instType=${instType}`);
      if (!Array.isArray(data)) return 0;
      let count = 0;
      for (const raw of data) {
        if (!raw || typeof raw !== "object") continue;
        const m = raw as {
          instType?: string;
          instId?: string;
          baseCcy?: string;
          quoteCcy?: string;
          settleCcy?: string;
          ctVal?: string;
          tickSz?: string;
          lotSz?: string;
          state?: string;
        };
        if (m.state !== "live" || typeof m.instId !== "string") continue;
        const base =
          instType === "SWAP"
            ? m.instId.split("-")[0]?.toUpperCase()
            : m.baseCcy?.toUpperCase();
        const quote =
          instType === "SWAP"
            ? (m.settleCcy ?? m.instId.split("-")[1])?.toUpperCase()
            : m.quoteCcy?.toUpperCase();
        const allowedQuote =
          instType === "SWAP" ? quote === "USDT" || quote === "USDC" : quote === "USDT";
        if (!base || !quote || !allowedQuote) continue;

        if (!m.tickSz || !m.lotSz) continue;
        if (instType === "SWAP" && !m.ctVal) continue;
        let priceTick: DecimalStr;
        let rawLot: DecimalStr;
        let contractSize: DecimalStr | undefined;
        try {
          priceTick = normalizeExchangeDecimal(m.tickSz);
          rawLot = normalizeExchangeDecimal(m.lotSz);
          contractSize = instType === "SWAP" ? normalizeExchangeDecimal(m.ctVal) : undefined;
          if (
            cmpDec(priceTick, assertDecimalStr("0")) <= 0 ||
            cmpDec(rawLot, assertDecimalStr("0")) <= 0 ||
            (instType === "SWAP" &&
              (contractSize === undefined || cmpDec(contractSize, assertDecimalStr("0")) <= 0))
          ) {
            continue;
          }
        } catch {
          continue;
        }
        const qtyStep =
          contractSize !== undefined
            ? multiplyExchangeDecimal(rawLot, contractSize)
            : rawLot;

        const suffix = instType === "SWAP" ? "PERP" : "SPOT";
        const instrumentId = `OKX:${base}-${quote}-${suffix}`;
        const symbol = instType === "SWAP" ? `${base}/${quote}:${quote}` : `${base}/${quote}`;

        byId.set(instrumentId, {
          instrumentId,
          venue: OKX_VENUE,
          symbol,
          baseAsset: base,
          quoteAsset: quote,
          contractType: instType === "SWAP" ? "perpetual" : "spot",
          priceTick,
          qtyStep,
          priceScale: scaleFromDecimalStr(priceTick),
          qtyScale: scaleFromDecimalStr(qtyStep),
          ...(contractSize !== undefined ? { contractSize } : {}),
          ...(instType === "SWAP" ? { fundingIntervalHours: 8 } : {}),
          active: true,
        });
        count += 1;
      }
      return count;
    };

    const swapCount = await parseOkxInstruments("SWAP").catch((err) => {
      const detail = err instanceof Error ? err.message : String(err);
      this.health.recordComponentCheck({
        componentId: "feed:okx:instruments",
        sourceLayer: "data-foundation",
        status: "warn",
        venue: OKX_VENUE,
        checkedTs: this.now(),
        message: `OKX SWAP instrument discovery failed, falling back to static catalog: ${detail}`,
      });
      return 0;
    });
    const spotCount = await parseOkxInstruments("SPOT").catch((err) => {
      const detail = err instanceof Error ? err.message : String(err);
      this.health.recordComponentCheck({
        componentId: "feed:okx:instruments",
        sourceLayer: "data-foundation",
        status: "warn",
        venue: OKX_VENUE,
        checkedTs: this.now(),
        message: `OKX SPOT instrument discovery failed, falling back to static catalog: ${detail}`,
      });
      return 0;
    });

    if (swapCount === 0) {
      for (const inst of OKX_EXCHANGE_MARKETS) {
        if (inst.contractType === "perpetual") byId.set(inst.instrumentId, inst);
      }
    }
    if (spotCount === 0) {
      for (const inst of OKX_EXCHANGE_MARKETS) {
        if (inst.contractType === "spot") byId.set(inst.instrumentId, inst);
      }
    }

    return Array.from(byId.values()).sort((a, b) => a.instrumentId.localeCompare(b.instrumentId));
  }

  async fetchMarketTickerSnapshots(
    venue: string,
    signal?: AbortSignal,
  ): Promise<readonly MarketTickerSnapshot[]> {
    if (venue !== OKX_VENUE || signal?.aborted || this.closed) {
      return [];
    }
    const tickersData = await this.fetchOkxJson(
      "/api/v5/market/tickers?instType=SWAP",
      signal,
      { isBatch: false },
    );
    if (!Array.isArray(tickersData)) {
      return [];
    }
    const [oiData, markData] = await Promise.all([
      this.fetchOkxJson("/api/v5/public/open-interest?instType=SWAP", signal, {
        isBatch: false,
      }).catch((err: unknown) => {
        if (err instanceof RateLimitCooldownError) {
          throw err;
        }
        return [];
      }),
      this.fetchOkxJson("/api/v5/public/mark-price?instType=SWAP", signal, {
        isBatch: false,
      }).catch((err: unknown) => {
        if (err instanceof RateLimitCooldownError) {
          throw err;
        }
        return [];
      }),
    ]);

    const tsAvailable = this.now();
    const oiByInstId = new Map<string, { openInterest?: DecimalStr; openInterestValue?: DecimalStr }>();
    if (Array.isArray(oiData)) {
      for (const item of oiData) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (typeof row.instId !== "string") continue;
        const openInterest = safeOkxNonNegDecimal(row.oiCcy);
        const openInterestValue = safeOkxNonNegDecimal(row.oiUsd);
        oiByInstId.set(row.instId.toUpperCase(), {
          ...(openInterest !== undefined ? { openInterest } : {}),
          ...(openInterestValue !== undefined ? { openInterestValue } : {}),
        });
      }
    }

    const markByInstId = new Map<string, DecimalStr>();
    if (Array.isArray(markData)) {
      for (const item of markData) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (typeof row.instId !== "string") continue;
        const markPrice = safeOkxNonNegDecimal(row.markPx);
        if (markPrice !== undefined) {
          markByInstId.set(row.instId.toUpperCase(), markPrice);
        }
      }
    }

    const zero = assertDecimalStr("0");
    const hundred = assertDecimalStr("100");
    const out: MarketTickerSnapshot[] = [];
    for (const item of tickersData) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      if (typeof row.instId !== "string") continue;
      const rawInstId = row.instId.toUpperCase();
      const mapped = parseOkxSwapInstId(rawInstId);
      if (!mapped) continue;
      const lastPrice = safeOkxNonNegDecimal(row.last);
      if (lastPrice === undefined) continue;
      const open24h = safeOkxNonNegDecimal(row.open24h);
      const priceChangePct24h =
        open24h !== undefined && cmpDec(open24h, zero) > 0
          ? mulDec(divDec(subDec(lastPrice, open24h), open24h), hundred)
          : zero;
      const volCcy24h = safeOkxNonNegDecimal(row.volCcy24h) ?? zero;
      const quoteVolume24h = mulDec(volCcy24h, lastPrice);
      const markPrice = markByInstId.get(rawInstId);
      const oi = oiByInstId.get(rawInstId);
      const tsEvent = parseSafeInt(row.ts) ?? tsAvailable;

      out.push(
        MarketTickerSnapshotSchema.parse({
          instrumentId: mapped.instrumentId,
          venue: OKX_VENUE,
          symbol: mapped.symbol,
          contractType: "perpetual",
          lastPrice,
          ...(markPrice !== undefined ? { markPrice } : {}),
          priceChangePct24h,
          quoteVolume24h,
          baseVolume24h: volCcy24h,
          ...(oi?.openInterest !== undefined ? { openInterest: oi.openInterest } : {}),
          ...(oi?.openInterestValue !== undefined ? { openInterestValue: oi.openInterestValue } : {}),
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
    if (venue !== OKX_VENUE || signal?.aborted || this.closed) {
      return;
    }
    while (!signal?.aborted && !this.closed) {
      let sleepMs = this.marketTickerPollIntervalMs;
      try {
        const batch = await this.fetchMarketTickerSnapshots(venue, signal);
        if (batch.length > 0 && !signal?.aborted && !this.closed) {
          this.health.recordComponentCheck({
            componentId: "feed:okx:market_tickers_poll",
            sourceLayer: "data-foundation",
            status: "pass",
            venue: OKX_VENUE,
            checkedTs: this.now(),
          });
          yield batch;
        }
      } catch (err) {
        if (signal?.aborted || this.closed) {
          return;
        }
        const detail = err instanceof Error ? err.message : String(err);
        this.health.recordComponentCheck({
          componentId: "feed:okx:market_tickers_poll",
          sourceLayer: "data-foundation",
          status: "warn",
          venue: OKX_VENUE,
          checkedTs: this.now(),
          message: `OKX market ticker batch poll failed: ${detail}`,
          details: { advisory: true },
        });
        if (err instanceof RateLimitCooldownError) {
          sleepMs = Math.max(this.marketTickerPollIntervalMs, err.retryUntilTs - this.now());
        }
      }
      if (signal?.aborted || this.closed) {
        return;
      }
      await sleepWithAbort(sleepMs, signal);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.closeController.abort();
    this.indexTickers?.close();
    await this.wsClient?.close?.();
    await this.restClient?.close?.();
  }
}

export function normalizeOkxBarForTest(
  instrument: Instrument,
  timeframe: Timeframe,
  tuple: readonly (number | string | undefined)[],
  tsAvailable: number,
  isClosed: boolean,
  rowFormat?: OkxOhlcvRowFormat,
): BarRecord {
  const resolvedFormat = rowFormat ?? (tuple.length > 6 ? "raw" : "ccxt");
  return normalizeOkxOhlcvRow(instrument, timeframe, tuple, tsAvailable, isClosed, resolvedFormat);
}

export { toOkxInstId, toOkxRubikPeriod };
