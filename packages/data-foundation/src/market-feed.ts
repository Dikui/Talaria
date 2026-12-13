import { readFileSync } from "node:fs";
import ccxt from "ccxt";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  LiquidationRecordSchema,
  OrderBookSummaryRecordSchema,
  TIMEFRAMES,
  assertDecimalStr,
  cmpDec,
  NOOP_HEALTH_REPORTER,
  type BarRecord,
  type DecimalStr,
  type DerivativeKind,
  type DerivativeRecord,
  type HealthReporter,
  type Instrument,
  type LiquidationRecord,
  type MarketTickEvent,
  type OrderBookSummaryRecord,
  type Timeframe,
} from "@talaria/types";
import { BINANCE_EXCHANGE_MARKETS, BINANCE_VENUE } from "./catalog.js";
import {
  DEFAULT_UPSTREAM_REST_TIMEOUT_MS,
  buildCcxtProxyOptions,
  createProxiedFetch,
  createProxiedWebSocket,
  resolveUpstreamProxyUrl,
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
  BoundedDedupSet,
  PERIODIC_DERIV_BUCKET_MS,
  PERIODIC_DERIV_SETTLE_DELAY_MS,
  isStaleStreamAbort,
  normalizeRawLiquidationEntry,
  raceWithAbort,
  runPeriodicDerivPoller,
  sleepWithAbort,
  streamOrderBookSummariesWithFallback,
  streamWatchLiquidations,
} from "./feed-microstructure-helpers.js";
import { OrderBookIntegrityTracker } from "./data-integrity.js";
import { extractOrderBookSummaryWithReason } from "./orderbook-summary.js";
import {
  DEFAULT_CLOCK_SKEW_INTERVAL_MS,
  MIN_RATE_LIMIT_BACKOFF_MS,
  RateLimitCooldownError,
  listActiveHealthAnomalies,
  parseBinanceUsedWeightHeaders,
  parseRateLimitErrorInfo,
  parseRetryAfterUntilTs,
  reportClockSkewCheck,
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
}

export interface HistoricalBarsFetchResult {
  readonly bars: readonly BarRecord[];
  readonly coveredRanges?: readonly BarCoverageInterval[];
  readonly degraded?: boolean;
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
  ): AsyncIterable<MarketTickEvent>;
  streamDerivatives?(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord>;
  fetchRecentLiquidations?(
    instrument: Instrument,
    options?: HistoricalQueryOptions & { readonly signal?: AbortSignal },
  ): Promise<readonly LiquidationRecord[]>;
  fetchOrderBookSummary?(
    instrument: Instrument,
    signal?: AbortSignal,
  ): Promise<OrderBookSummaryRecord | null>;
  streamLiquidations?(
    instrument: Instrument,
    signal?: AbortSignal,
    options?: { readonly onConnected?: () => void },
  ): AsyncIterable<LiquidationRecord>;
  streamOrderBookSummaries?(
    instrument: Instrument,
    signal?: AbortSignal,
  ): AsyncIterable<OrderBookSummaryRecord>;
  discoverInstruments?(venue: string): Promise<readonly Instrument[]>;
  checkClockSkew?(signal?: AbortSignal): Promise<void>;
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

export interface RawLiquidationEntry {
  readonly id?: string;
  readonly timestamp?: number;
  readonly side?: string;
  readonly posSide?: string;
  readonly price?: number | string;
  readonly amount?: number | string;
  readonly qty?: number | string;
  readonly contracts?: number | string;
  readonly notional?: number | string;
  readonly info?: unknown;
}

export interface RawOrderBookSnapshot {
  readonly bids?: readonly (readonly [unknown, unknown])[];
  readonly asks?: readonly (readonly [unknown, unknown])[];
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
  watchFundingRate?(symbol: string): Promise<RawFundingRateEntry>;
  watchOrderBook?(symbol: string, limit?: number): Promise<RawOrderBookSnapshot>;
  watchLiquidations?(symbol: string): Promise<readonly RawLiquidationEntry[]>;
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
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
  removeEventListener?(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
  close(code?: number, reason?: string): void;
}

export interface CcxtBinanceUsdmFeedOptions {
  readonly restClient?: CcxtRestLike;
  readonly wsClient?: CcxtWsLike;
  readonly spotRestClient?: CcxtRestLike;
  readonly spotWsClient?: CcxtWsLike;
  readonly fetchFn?: BinanceFetchLike;
  readonly forceOrderWsFactory?: (url: string) => WebSocketLike;
  readonly klineWsFactory?: (url: string) => WebSocketLike;
  readonly markPriceWsFactory?: (url: string) => WebSocketLike;
  readonly now?: () => number;
  readonly derivPollIntervalMs?: number;
  readonly periodicDerivBucketMs?: number;
  readonly periodicDerivSettleDelayMs?: number;
  readonly orderBookSampleIntervalMs?: number;
  readonly proxyUrl?: string | null;
  readonly restTimeoutMs?: number;
  readonly health?: HealthReporter;
  readonly fapiWeightLimit1m?: number;
  readonly spotWeightLimit1m?: number;
  readonly weightWarnThresholdPct?: number;
  readonly clockSkewCheckIntervalMs?: number;
}

const BINANCE_FAPI_BASE = "https://fapi.binance.com";
const BINANCE_SPOT_BASE = "https://api.binance.com";
const BINANCE_SPOT_VISION_API_BASE = "https://data-api.binance.vision";
const BINANCE_FSTREAM_WS_BASE = "wss://fstream.binance.com/market/ws";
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
const VISION_ZIP_CONCURRENCY = 4;
const VISION_METRICS_CONCURRENCY = 8;
const DEFAULT_POLL_MS = 60_000;
const DEFAULT_ORDERBOOK_SAMPLE_INTERVAL_MS = 1_000;
const DEFAULT_FAPI_WEIGHT_LIMIT_1M = 2_400;
const DEFAULT_SPOT_WEIGHT_LIMIT_1M = 6_000;
const DEFAULT_WEIGHT_WARN_THRESHOLD_PCT = 80;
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
  private readonly injectedWsClient: boolean;
  private readonly injectedSpotWsClient: boolean;
  private readonly injectedWsOnly: boolean;
  private readonly hasInjectedClients: boolean;
  private readonly hasCustomFetchFn: boolean;
  private readonly fetchFn: BinanceFetchLike;
  private readonly forceOrderWsFactory: ((url: string) => WebSocketLike) | undefined;
  private readonly klineWsFactory: ((url: string) => WebSocketLike) | undefined;
  private readonly markPriceWsFactory: ((url: string) => WebSocketLike) | undefined;
  private readonly activeForceOrderSockets = new Set<WebSocketLike>();
  private readonly activeKlineSockets = new Set<WebSocketLike>();
  private readonly activeMarkPriceSockets = new Set<WebSocketLike>();
  private closed = false;
  private readonly now: () => number;
  private readonly derivPollIntervalMs: number;
  private readonly periodicDerivBucketMs: number;
  private readonly periodicDerivSettleDelayMs: number;
  private readonly orderBookSampleIntervalMs: number;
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
  private readonly activeWeightWarnByScope: Record<"fapi" | "spot", boolean> = {
    fapi: false,
    spot: false,
  };
  private readonly explicitProxyUrl: string | null | undefined;
  private readonly restTimeoutMs: number;
  private readonly health: HealthReporter;
  private readonly orderBookIntegrity = new OrderBookIntegrityTracker();
  private readonly fapiWeightLimit1m: number;
  private readonly spotWeightLimit1m: number;
  private readonly weightWarnThresholdPct: number;
  private readonly clockSkewCheckIntervalMs: number;
  private lastClockSkewCheckTs = 0;
  private clockSkewCheckInFlight: Promise<void> | null = null;
  private clockSkewActive = false;
  private clockSkewTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: CcxtBinanceUsdmFeedOptions = {}) {
    this.restClient = options.restClient ?? null;
    this.wsClient = options.wsClient ?? null;
    this.spotRestClient = options.spotRestClient ?? null;
    this.spotWsClient = options.spotWsClient ?? null;
    this.injectedRestOnly = Boolean(options.restClient && !options.spotRestClient);
    this.injectedWsClient = Boolean(options.wsClient);
    this.injectedSpotWsClient = Boolean(options.spotWsClient);
    this.injectedWsOnly = Boolean(options.wsClient && !options.spotWsClient);
    this.hasInjectedClients = Boolean(
      options.restClient || options.wsClient || options.spotRestClient || options.spotWsClient,
    );
    this.hasCustomFetchFn = Boolean(options.fetchFn);
    this.explicitProxyUrl = options.proxyUrl;
    this.restTimeoutMs = options.restTimeoutMs ?? DEFAULT_UPSTREAM_REST_TIMEOUT_MS;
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
    this.clockSkewCheckIntervalMs = Math.max(
      0,
      options.clockSkewCheckIntervalMs ?? DEFAULT_CLOCK_SKEW_INTERVAL_MS,
    );
    this.fetchFn =
      options.fetchFn ??
      (createProxiedFetch({ explicitProxy: this.explicitProxyUrl }) as unknown as BinanceFetchLike);
    this.forceOrderWsFactory = options.forceOrderWsFactory;
    this.klineWsFactory = options.klineWsFactory;
    this.markPriceWsFactory = options.markPriceWsFactory;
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
    this.orderBookSampleIntervalMs =
      options.orderBookSampleIntervalMs ?? DEFAULT_ORDERBOOK_SAMPLE_INTERVAL_MS;
    if (options.clockSkewCheckIntervalMs !== undefined && this.clockSkewCheckIntervalMs > 0) {
      this.ensureClockSkewTimerStarted();
    }
    this.hydrateRestoredHealthState();
  }

  private hydrateRestoredHealthState(): void {
    for (const record of listActiveHealthAnomalies(this.health, { venue: BINANCE_VENUE })) {
      const scope: "fapi" | "spot" | "spot_vision" | null =
        record.streamKey === "binance:fapi"
          ? "fapi"
          : record.streamKey === "binance:spot"
            ? "spot"
            : record.streamKey === "binance:spot_vision"
              ? "spot_vision"
              : null;
      if (
        scope !== null &&
        (record.code === "RATE_LIMIT_IP_BANNED" || record.code === "RATE_LIMIT_EXCEEDED")
      ) {
        // Hydrate active anomaly code without restoring backoff timer so recovery probes succeed after IP/proxy change.
        this.activeRateLimitCodesByScope[scope].add(record.code);
      } else if (
        (scope === "fapi" || scope === "spot") &&
        record.code === "RATE_LIMIT_APPROACHING"
      ) {
        this.activeWeightWarnByScope[scope] = true;
      } else if (
        record.code === "NET_CLOCK_SKEW" &&
        record.streamKey === `${BINANCE_VENUE}:clock`
      ) {
        this.clockSkewActive = true;
      }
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
    const isApproaching = primary.usedWeight * 100 >= limit * this.weightWarnThresholdPct;

    if (isApproaching) {
      const nowTs = this.now();
      const usedPct = Math.floor((primary.usedWeight * 100) / limit);
      this.activeWeightWarnByScope[scope] = true;
      this.health.reportAnomaly({
        code: "RATE_LIMIT_APPROACHING",
        category: "rate_limit",
        severity: "warn",
        sourceLayer: "data-foundation",
        venue: BINANCE_VENUE,
        streamKey,
        ts: nowTs,
        message: `Binance ${scope.toUpperCase()} request weight ${primary.usedWeight}/${limit} (${usedPct}%) approaching limit`,
        metadata: {
          componentId,
          market: scope,
          headerName: primary.headerName,
          usedWeight: primary.usedWeight,
          limit,
          usedPct,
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
        details: { usedWeight: primary.usedWeight, limit, usedPct },
      });
    } else if (this.activeWeightWarnByScope[scope]) {
      const nowTs = this.now();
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

  private ensureClockSkewTimerStarted(): void {
    if (
      this.clockSkewTimer !== null ||
      this.closed ||
      this.clockSkewCheckIntervalMs <= 0 ||
      this.injectedRestOnly ||
      (this.injectedWsClient && !this.hasCustomFetchFn)
    ) {
      return;
    }
    this.clockSkewTimer = setInterval(() => {
      this.maybeTriggerClockSkewCheck();
    }, this.clockSkewCheckIntervalMs);
    this.clockSkewTimer.unref?.();
  }

  private maybeTriggerClockSkewCheck(): void {
    if (
      this.closed ||
      this.clockSkewCheckIntervalMs <= 0 ||
      this.clockSkewCheckInFlight !== null ||
      this.injectedRestOnly ||
      (this.injectedWsClient && !this.hasCustomFetchFn)
    ) {
      return;
    }
    const nowTs = this.now();
    if (
      this.lastClockSkewCheckTs !== 0 &&
      nowTs - this.lastClockSkewCheckTs < this.clockSkewCheckIntervalMs
    ) {
      return;
    }
    this.lastClockSkewCheckTs = nowTs;
    const task = this.checkClockSkew()
      .catch(() => {})
      .finally(() => {
        if (this.clockSkewCheckInFlight === task) {
          this.clockSkewCheckInFlight = null;
        }
      });
    this.clockSkewCheckInFlight = task;
  }

  async checkClockSkew(signal?: AbortSignal): Promise<void> {
    if (this.closed || signal?.aborted) {
      return;
    }
    if (
      this.rateLimitedUntilByScope.fapi > 0 &&
      this.now() < this.rateLimitedUntilByScope.fapi
    ) {
      return;
    }
    const nowBefore = this.now();
    this.lastClockSkewCheckTs = nowBefore;
    try {
      const payload = await runWithRequestTimeout(
        this.restTimeoutMs,
        signal,
        async (effectiveSignal) => {
          const res = await this.fetchFn(`${BINANCE_FAPI_BASE}/fapi/v1/time`, {
            signal: effectiveSignal,
          });
          if (!res.ok) {
            return null;
          }
          return res.json();
        },
      );
      if (!payload || typeof payload !== "object") {
        return;
      }
      const serverTime = parseSafeInt((payload as { serverTime?: unknown }).serverTime);
      if (serverTime === null) {
        return;
      }
      const localTs = this.now();
      this.clockSkewActive = reportClockSkewCheck({
        health: this.health,
        venue: BINANCE_VENUE,
        serverTimeMs: serverTime,
        localTs,
        wasActive: this.clockSkewActive,
      });
    } catch {
      // Non-blocking periodic clock check ignores transient transport errors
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
    const streamKey = `binance:${scope}`;
    const componentId = `feed:binance:${scope}`;
    const code = status === 418 ? "RATE_LIMIT_IP_BANNED" : "RATE_LIMIT_EXCEEDED";
    this.activeRateLimitCodesByScope[scope].add(code);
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

  private handleCcxtRateLimitError(scope: "fapi" | "spot", err: unknown): never {
    if (err instanceof RateLimitCooldownError) {
      throw err;
    }
    const nowTs = this.now();
    const info = parseRateLimitErrorInfo(err, nowTs);
    if (info !== null) {
      this.recordScopeRateLimit({
        scope,
        status: info.status,
        retryUntilTs: info.retryUntilTs,
        nowTs,
      });
      throw new RateLimitCooldownError({
        venue: BINANCE_VENUE,
        scope,
        code: info.code,
        status: info.status,
        retryUntilTs: this.rateLimitedUntilByScope[scope],
        message: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  }

  private async fetchBinanceJson(url: string, signal?: AbortSignal): Promise<unknown> {
    const scope = this.resolveBinanceScope(url);
    if (scope !== null) {
      this.throwIfScopeRateLimited(scope, url);
    }
    return runWithRequestTimeout(this.restTimeoutMs, signal, async (effectiveSignal) => {
      const res = await this.fetchFn(url, { signal: effectiveSignal });
      if ((scope === "fapi" || scope === "spot") && res.headers) {
        this.evaluateWeightHeaders(scope, res.headers);
      }
      if (!res.ok) {
        let bodyText = "";
        if (scope !== null && (res.status === 418 || res.status === 429)) {
          const nowTs = this.now();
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
        const snippet = bodyText.trim().slice(0, 200);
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
        return await runWithRequestTimeout(this.restTimeoutMs, undefined, async (effectiveSignal) => {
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

  private resolveCcxtProxyOptions(targetUrl: string): Record<string, unknown> {
    return buildCcxtProxyOptions(
      resolveUpstreamProxyUrl({ explicitProxy: this.explicitProxyUrl }),
      { targetUrl },
    );
  }

  private getRest(): CcxtRestLike {
    if (!this.restClient) {
      this.restClient = new ccxt.binanceusdm({
        enableRateLimit: true,
        timeout: this.restTimeoutMs,
        ...this.resolveCcxtProxyOptions(BINANCE_FAPI_BASE),
      }) as unknown as CcxtRestLike;
    }
    return this.restClient;
  }

  private getSpotRest(): CcxtRestLike {
    if (!this.spotRestClient) {
      if (this.injectedRestOnly && this.restClient) {
        return this.restClient;
      }
      this.spotRestClient = new ccxt.binance({
        enableRateLimit: true,
        timeout: this.restTimeoutMs,
        ...this.resolveCcxtProxyOptions(BINANCE_SPOT_BASE),
      }) as unknown as CcxtRestLike;
    }
    return this.spotRestClient;
  }

  private getRestFor(instrument: Instrument): CcxtRestLike {
    return instrument.contractType === "spot" ? this.getSpotRest() : this.getRest();
  }

  private getWs(): CcxtWsLike {
    if (!this.wsClient) {
      this.wsClient = new ccxt.pro.binanceusdm({
        enableRateLimit: true,
        ...this.resolveCcxtProxyOptions(BINANCE_FSTREAM_WS_BASE),
      }) as unknown as CcxtWsLike;
    }
    return this.wsClient;
  }

  private getWsFor(instrument: Instrument): CcxtWsLike {
    if (instrument.contractType === "spot") {
      if (!this.spotWsClient) {
        if (this.injectedWsOnly && this.wsClient) {
          return this.wsClient;
        }
        this.spotWsClient = new ccxt.pro.binance({
          enableRateLimit: true,
          ...this.resolveCcxtProxyOptions(BINANCE_SPOT_WS_BASE),
        }) as unknown as CcxtWsLike;
      }
      return this.spotWsClient;
    }
    return this.getWs();
  }

  private async resetCcxtWsClient(instrument: Instrument, stalledWs: CcxtWsLike): Promise<void> {
    await stalledWs.close?.().catch(() => {});
    if (instrument.contractType === "spot") {
      if (!this.injectedSpotWsClient && this.spotWsClient === stalledWs) {
        this.spotWsClient = null;
      }
    } else if (!this.injectedWsClient && this.wsClient === stalledWs) {
      this.wsClient = null;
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
    // Preserve pure mock CcxtRestLike path when restClient was injected without fetchFn
    if (this.restClient && !this.shouldPreferRawHttp()) {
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

    // Raw Binance REST klines + data.binance.vision 1m monthly ZIP archives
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
          pageLimit = 1000;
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
            if (page === 0 && !this.hasInjectedClients && byTs.size === 0) {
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

  private shouldPreferRawHttp(): boolean {
    return this.hasCustomFetchFn || !this.hasInjectedClients;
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
    const preferRawHttp = this.shouldPreferRawHttp();
    const explicitGran = options.granularity;
    const explicitTf: Timeframe | undefined = isTimeframeValue(explicitGran)
      ? explicitGran
      : undefined;

    if (want.has("funding_rate") && !preferRawHttp) {
      const rest = this.getRest();
      if (rest.fetchFundingRateHistory) {
        const history = await rest.fetchFundingRateHistory(
          instrument.symbol,
          options.sinceTs,
          options.limit,
        );
        const receiptTs = this.now();
        for (const entry of history) {
          if (entry.fundingRate === undefined || typeof entry.timestamp !== "number") {
            continue;
          }
          putRecord(
            DerivativeRecordSchema.parse({
              instrumentId: instrument.instrumentId,
              kind: "funding_rate",
              granularity: "settlement",
              tsEvent: entry.timestamp,
              tsAvailable: receiptTs,
              value: normalizeExchangeDecimal(entry.fundingRate),
              nextFundingTs: entry.nextFundingTimestamp,
            }),
          );
        }
      }
    }

    if (want.has("funding_rate") && preferRawHttp) {
      const rawSymbol = toBinanceRawSymbol(instrument);
      let latestNextFundingTs: number | undefined;
      try {
        const prem = await this.fetchBinanceJson(
          `${BINANCE_FAPI_BASE}/fapi/v1/premiumIndex?symbol=${encodeURIComponent(rawSymbol)}`,
        );
        if (prem && typeof prem === "object") {
          const parsedNext = parseSafeInt((prem as { nextFundingTime?: unknown }).nextFundingTime);
          if (parsedNext !== null) {
            latestNextFundingTs = parsedNext;
          }
        }
      } catch {
        // Non-fatal
      }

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
            putRecord(
              DerivativeRecordSchema.parse({
                instrumentId: instrument.instrumentId,
                kind: "funding_rate",
                granularity: "settlement",
                tsEvent,
                tsAvailable: receiptTs,
                value: normalizeExchangeDecimal(entry.fundingRate),
                ...(latestNextFundingTs !== undefined
                  ? { nextFundingTs: latestNextFundingTs }
                  : {}),
              }),
            );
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
              putRecord(
                DerivativeRecordSchema.parse({
                  instrumentId: instrument.instrumentId,
                  kind: "funding_rate",
                  granularity: "settlement",
                  tsEvent,
                  tsAvailable: receiptTs,
                  value: normalizeExchangeDecimal(entry.fundingRate),
                  ...(latestNextFundingTs !== undefined
                    ? { nextFundingTs: latestNextFundingTs }
                    : {}),
                }),
              );
            }
          }
        } catch {
          // Non-fatal
        }
      }
    }

    if ((want.has("mark_price") || want.has("index_price") || want.has("premium_index")) && !preferRawHttp) {
      const rest = this.getRest();
      if (rest.fetchFundingRate) {
        const latest = await rest.fetchFundingRate(instrument.symbol);
        const receiptTs = this.now();
        const tsEvent = typeof latest.timestamp === "number" ? latest.timestamp : receiptTs;
        if (want.has("mark_price") && latest.markPrice !== undefined) {
          putRecord(
            DerivativeRecordSchema.parse({
              instrumentId: instrument.instrumentId,
              kind: "mark_price",
              tsEvent,
              tsAvailable: receiptTs,
              value: normalizeExchangeDecimal(latest.markPrice),
            }),
          );
        }
        if (want.has("index_price") && latest.indexPrice !== undefined) {
          putRecord(
            DerivativeRecordSchema.parse({
              instrumentId: instrument.instrumentId,
              kind: "index_price",
              tsEvent,
              tsAvailable: receiptTs,
              value: normalizeExchangeDecimal(latest.indexPrice),
            }),
          );
        }
      }
    }

    const rawHttpDerivTasks: Promise<void>[] = [];

    if (
      (want.has("mark_price") || want.has("index_price") || want.has("premium_index")) &&
      preferRawHttp &&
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

    if (want.has("open_interest") && !preferRawHttp) {
      const rest = this.getRest();
      const restGran = explicitTf ? toBinanceStatsPeriod(explicitTf) : "5m";
      if (rest.fetchOpenInterestHistory && options.sinceTs !== undefined && restGran !== null) {
        const oiList = await rest.fetchOpenInterestHistory(
          instrument.symbol,
          restGran,
          options.sinceTs,
          options.limit,
        );
        const receiptTs = this.now();
        for (const item of oiList) {
          const rawVal = item.openInterestAmount ?? item.openInterestValue;
          if (rawVal === undefined || typeof item.timestamp !== "number") {
            continue;
          }
          putRecord(
            DerivativeRecordSchema.parse({
              instrumentId: instrument.instrumentId,
              kind: "open_interest",
              granularity: restGran,
              tsEvent: item.timestamp,
              tsAvailable: receiptTs,
              value: normalizeExchangeDecimal(rawVal),
            }),
          );
        }
      } else if (rest.fetchOpenInterest) {
        const oi = await rest.fetchOpenInterest(instrument.symbol);
        const receiptTs = this.now();
        const rawVal = oi.openInterestAmount ?? oi.openInterestValue;
        if (rawVal !== undefined) {
          const tsEvent = typeof oi.timestamp === "number" ? oi.timestamp : receiptTs;
          putRecord(
            DerivativeRecordSchema.parse({
              instrumentId: instrument.instrumentId,
              kind: "open_interest",
              ...(restGran !== null ? { granularity: restGran } : {}),
              tsEvent,
              tsAvailable: receiptTs,
              value: normalizeExchangeDecimal(rawVal),
            }),
          );
        }
      }
    } else if (needStatsFromHttp && preferRawHttp) {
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
              try {
                return await runWithRequestTimeout(this.restTimeoutMs, undefined, async (effectiveSignal) => {
                  const zipRes = await this.fetchFn(zipUrl, { signal: effectiveSignal });
                  if (!zipRes.ok) return null;
                  const buf = Buffer.from(await zipRes.arrayBuffer());
                  const receiptTs = this.now();
                  return { buf, receiptTs };
                });
              } catch {
                return null;
              }
            }),
          );
          for (const payload of batchPayloads) {
            if (!payload) continue;
            for (const entry of extractZipTextEntries(payload.buf)) {
              const csvRows = parseCsvRows(entry.text);
              for (const cols of csvRows) {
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

  async *streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
  ): AsyncIterable<MarketTickEvent> {
    if (signal?.aborted || this.closed) {
      return;
    }
    this.ensureClockSkewTimerStarted();

    const useInjectedCcxtWs =
      !this.klineWsFactory &&
      (instrument.contractType === "spot"
        ? this.injectedSpotWsClient || this.injectedWsOnly
        : this.injectedWsClient);

    if (useInjectedCcxtWs) {
      yield* this.streamBarsViaCcxt(instrument, timeframe, signal);
      return;
    }

    yield* this.streamBarsViaNativeWs(instrument, timeframe, signal);
  }

  private async *streamBarsViaCcxt(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
  ): AsyncIterable<MarketTickEvent> {
    const ws = this.getWsFor(instrument);
    let currentOpenBar: BarRecord | null = null;
    let lastClosedTsEvent = -1;

    while (!signal?.aborted) {
      const raced = await raceWithAbort(ws.watchOHLCV(instrument.symbol, timeframe), signal);
      if (raced.aborted) {
        if (isStaleStreamAbort(signal)) {
          await this.resetCcxtWsClient(instrument, ws);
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

  private async *streamBarsViaNativeWs(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
  ): AsyncIterable<MarketTickEvent> {
    const rawSymbol = toBinanceRawSymbol(instrument);
    const baseWs =
      instrument.contractType === "spot" ? BINANCE_SPOT_WS_BASE : BINANCE_FSTREAM_WS_BASE;
    const url = `${baseWs}/${rawSymbol.toLowerCase()}@kline_${timeframe}`;
    const factory =
      this.klineWsFactory ??
      ((wsUrl: string) =>
        createProxiedWebSocket(wsUrl, {
          explicitProxy: this.explicitProxyUrl,
        }) as unknown as WebSocketLike);
    const socket = factory(url);
    this.activeKlineSockets.add(socket);

    const queue: MarketTickEvent[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    let streamError: unknown = null;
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

    const onError = (event: unknown): void => {
      if (signal?.aborted || this.closed) return;
      const errObj = event as { message?: unknown; error?: unknown };
      const detail =
        errObj?.error instanceof Error
          ? errObj.error.message
          : typeof errObj?.message === "string"
            ? errObj.message
            : "Binance kline WebSocket error";
      streamError = new Error(detail);
      notifyWake();
    };

    const onClose = (event: unknown): void => {
      closed = true;
      if (!signal?.aborted && !this.closed && !streamError) {
        const code =
          event && typeof event === "object" ? (event as { code?: unknown }).code : undefined;
        streamError = new Error(
          typeof code === "number"
            ? `Binance kline WebSocket closed unexpectedly (code ${code})`
            : "Binance kline WebSocket closed unexpectedly",
        );
      }
      notifyWake();
    };

    const onAbort = (): void => {
      notifyWake();
    };

    socket.addEventListener("message", onMessage);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      while (!signal?.aborted && !this.closed) {
        while (queue.length > 0) {
          const next = queue.shift()!;
          yield next;
          if (signal?.aborted || this.closed) return;
        }
        if (streamError) {
          throw streamError;
        }
        if (closed) {
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      this.activeKlineSockets.delete(socket);
      signal?.removeEventListener("abort", onAbort);
      socket.removeEventListener?.("message", onMessage);
      socket.removeEventListener?.("error", onError);
      socket.removeEventListener?.("close", onClose);
      try {
        socket.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
  }

  protected openMarkPriceWebSocket(url: string): WebSocketLike {
    if (this.markPriceWsFactory) {
      return this.markPriceWsFactory(url);
    }
    return createProxiedWebSocket(url, {
      explicitProxy: this.explicitProxyUrl,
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
        pushItem(
          DerivativeRecordSchema.parse({
            instrumentId: instrument.instrumentId,
            kind: "funding_rate",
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
    const useNativeMarkPriceWs =
      needWsMarkLoop &&
      (Boolean(this.markPriceWsFactory) ||
        (!this.injectedWsClient && !this.hasCustomFetchFn && !this.injectedRestOnly));
    const ccxtWs =
      !useNativeMarkPriceWs &&
      needWsMarkLoop &&
      (!this.hasCustomFetchFn || this.injectedWsClient)
        ? this.getWs()
        : null;
    const shouldRunCcxtMarkLoop = Boolean(ccxtWs?.watchMarkPrice);

    if (useNativeMarkPriceWs) {
      tasks.push(
        (async () => {
          const rawSymbol = toBinanceRawSymbol(instrument);
          const url = `${BINANCE_FSTREAM_WS_BASE}/${rawSymbol.toLowerCase()}@markPrice@1s`;
          const socket = this.openMarkPriceWebSocket(url);
          this.activeMarkPriceSockets.add(socket);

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
              if (!parsed || typeof parsed !== "object") return;
              const outer = parsed as { e?: unknown; data?: unknown };
              const payload =
                outer.e === undefined && outer.data && typeof outer.data === "object"
                  ? (outer.data as Record<string, unknown>)
                  : (parsed as Record<string, unknown>);
              if (
                payload.e !== undefined &&
                payload.e !== "markPriceUpdate" &&
                payload.e !== "markPrice"
              ) {
                return;
              }
              if (
                typeof payload.s === "string" &&
                payload.s.toUpperCase() !== rawSymbol.toUpperCase()
              ) {
                return;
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
            } catch {
              // Ignore malformed frame
            }
          };

          const onError = (event: unknown): void => {
            if (!streamSignal.aborted && !this.closed) {
              const errObj = event as { message?: unknown; error?: unknown };
              const detail =
                errObj?.error instanceof Error
                  ? errObj.error.message
                  : typeof errObj?.message === "string"
                    ? errObj.message
                    : "Binance markPrice WebSocket error";
              streamError = new Error(detail);
              streamController.abort();
              notifyWake();
              notifyDrain();
            }
            finish();
          };

          const onClose = (event: unknown): void => {
            if (!streamSignal.aborted && !this.closed && !streamError) {
              const code =
                event && typeof event === "object"
                  ? (event as { code?: unknown }).code
                  : undefined;
              streamError = new Error(
                typeof code === "number"
                  ? `Binance markPrice WebSocket closed unexpectedly (code ${code})`
                  : "Binance markPrice WebSocket closed unexpectedly",
              );
              streamController.abort();
              notifyWake();
              notifyDrain();
            }
            finish();
          };

          const onAbort = (): void => {
            finish();
          };

          socket.addEventListener("message", onMessage);
          socket.addEventListener("error", onError);
          socket.addEventListener("close", onClose);
          if (streamSignal.aborted) {
            finish();
          } else {
            streamSignal.addEventListener("abort", onAbort, { once: true });
          }

          try {
            if (!done) {
              await new Promise<void>((resolve) => {
                resolveDone = resolve;
              });
            }
          } finally {
            this.activeMarkPriceSockets.delete(socket);
            streamSignal.removeEventListener("abort", onAbort);
            socket.removeEventListener?.("message", onMessage);
            socket.removeEventListener?.("error", onError);
            socket.removeEventListener?.("close", onClose);
            try {
              socket.close();
            } catch {
              // Ignore close errors during teardown
            }
          }
        })(),
      );
    } else if (shouldRunCcxtMarkLoop && ccxtWs) {
      tasks.push(
        (async () => {
          try {
            while (!streamSignal.aborted) {
              this.throwIfScopeRateLimited("fapi", `watchMarkPrice:${instrument.symbol}`);
              let update: RawFundingRateEntry;
              try {
                update = await ccxtWs.watchMarkPrice!(instrument.symbol);
                this.resolveScopeRateLimitIfClear("fapi");
              } catch (err) {
                this.handleCcxtRateLimitError("fapi", err);
              }
              if (streamSignal.aborted) break;
              const tsAvailable = this.now();
              const tsEvent = typeof update.timestamp === "number" ? update.timestamp : tsAvailable;
              emitMarkPriceUpdate({
                markRaw: update.markPrice,
                indexRaw: update.indexPrice,
                fundingRaw: update.fundingRate,
                nextFundingTs: update.nextFundingTimestamp,
                tsEvent,
                tsAvailable,
              });
              await waitForDrain();
            }
          } catch (err) {
            if (!streamSignal.aborted) {
              streamError = err;
              streamController.abort();
              notifyWake();
              notifyDrain();
            }
          }
        })(),
      );
    }

    if (this.shouldPreferRawHttp()) {
      if (want.has("open_interest")) {
        tasks.push(
          (async () => {
            const rawSymbol = toBinanceRawSymbol(instrument);
            let derivPollWarned = false;
            while (!streamSignal.aborted) {
              const pollStartTs = this.now();
              if (pollStartTs >= this.rateLimitedUntilByScope.fapi) {
                try {
                  const oiRes = (await this.fetchBinanceJson(
                    `${BINANCE_FAPI_BASE}/fapi/v1/openInterest?symbol=${encodeURIComponent(rawSymbol)}`,
                    streamSignal,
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
                  if (derivPollWarned) {
                    derivPollWarned = false;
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
                  derivPollWarned = true;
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
            canPoll: (pollStartTs) => pollStartTs >= this.rateLimitedUntilByScope.fapi,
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

  private resolveMicrostructureWs(instrument: Instrument): CcxtWsLike | null {
    if (instrument.contractType === "spot") {
      if (this.spotWsClient) return this.spotWsClient;
      if (this.injectedWsOnly && this.wsClient) return this.wsClient;
      if (!this.hasCustomFetchFn && !this.injectedRestOnly) return this.getWsFor(instrument);
      return null;
    }
    if (this.wsClient) return this.wsClient;
    if (!this.hasCustomFetchFn && !this.injectedRestOnly) return this.getWs();
    return null;
  }

  async fetchRecentLiquidations(
    _instrument: Instrument,
    _options?: HistoricalQueryOptions,
  ): Promise<readonly LiquidationRecord[]> {
    // Binance USD-M has no public historical liquidation REST/Vision archive.
    return [];
  }

  protected openForceOrderWebSocket(url: string): WebSocketLike {
    if (this.forceOrderWsFactory) {
      return this.forceOrderWsFactory(url);
    }
    return createProxiedWebSocket(url, {
      explicitProxy: this.explicitProxyUrl,
    }) as unknown as WebSocketLike;
  }

  async *streamLiquidations(
    instrument: Instrument,
    signal?: AbortSignal,
    options?: { readonly onConnected?: () => void },
  ): AsyncIterable<LiquidationRecord> {
    if (instrument.contractType !== "perpetual" || signal?.aborted || this.closed) {
      return;
    }

    // Use watchLiquidations only when an explicit wsClient with watchLiquidations was injected;
    // in live production default to Binance's native @forceOrder WS for raw decimal string precision.
    if (!this.forceOrderWsFactory && this.injectedWsClient && this.wsClient?.watchLiquidations) {
      const watchFn = this.wsClient.watchLiquidations.bind(this.wsClient);
      yield* streamWatchLiquidations({
        instrument,
        signal,
        watchLiquidations: watchFn,
        now: this.now,
        convertContractSize: false,
        seen: new BoundedDedupSet(2_000),
      });
      return;
    }

    const rawSymbol = toBinanceRawSymbol(instrument);
    const url = `${BINANCE_FSTREAM_WS_BASE}/${rawSymbol.toLowerCase()}@forceOrder`;
    const socket = this.openForceOrderWebSocket(url);
    this.activeForceOrderSockets.add(socket);
    const queue: LiquidationRecord[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    let streamError: unknown = null;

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
        const envelope = parsed as { E?: unknown; o?: unknown };
        const order =
          envelope.o && typeof envelope.o === "object"
            ? (envelope.o as Record<string, unknown>)
            : (parsed as Record<string, unknown>);
        if (typeof order.s === "string" && order.s.toUpperCase() !== rawSymbol.toUpperCase()) {
          return;
        }
        const sideStr = typeof order.S === "string" ? order.S.toUpperCase() : "";
        if (sideStr !== "SELL" && sideStr !== "BUY") {
          return;
        }
        const rawPrice = order.ap ?? order.p;
        const rawQty = order.z ?? order.q;
        if (rawPrice === undefined || rawQty === undefined) {
          return;
        }
        const tsAvailable = this.now();
        const tsEvent = parseSafeInt(order.T) ?? parseSafeInt(envelope.E) ?? tsAvailable;
        const rec = normalizeRawLiquidationEntry({
          instrument,
          entry: {
            ...(typeof order.i === "string" ? { id: order.i } : {}),
            timestamp: tsEvent,
            side: sideStr,
            price: rawPrice as string | number,
            qty: rawQty as string | number,
          },
          tsAvailable,
          source: "ws",
          convertContractSize: false,
        });
        if (rec) {
          queue.push(rec);
          notifyWake();
        }
      } catch {
        // Ignore malformed frame
      }
    };

    const onError = (event: unknown): void => {
      if (signal?.aborted || this.closed) return;
      const errObj = event as { message?: unknown; error?: unknown };
      const detail =
        errObj?.error instanceof Error
          ? errObj.error.message
          : typeof errObj?.message === "string"
            ? errObj.message
            : "Binance forceOrder WebSocket error";
      streamError = new Error(detail);
      notifyWake();
    };

    const onClose = (event: unknown): void => {
      closed = true;
      if (!signal?.aborted && !this.closed && !streamError) {
        const code =
          event && typeof event === "object" ? (event as { code?: unknown }).code : undefined;
        streamError = new Error(
          typeof code === "number"
            ? `Binance forceOrder WebSocket closed unexpectedly (code ${code})`
            : "Binance forceOrder WebSocket closed unexpectedly",
        );
      }
      notifyWake();
    };

    const onOpen = (): void => {
      options?.onConnected?.();
    };

    const onAbort = (): void => {
      notifyWake();
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("message", onMessage);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      while (!signal?.aborted && !this.closed) {
        while (queue.length > 0) {
          const next = queue.shift()!;
          yield next;
          if (signal?.aborted || this.closed) return;
        }
        if (streamError) {
          throw streamError;
        }
        if (closed) {
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      this.activeForceOrderSockets.delete(socket);
      signal?.removeEventListener("abort", onAbort);
      socket.removeEventListener?.("open", onOpen);
      socket.removeEventListener?.("message", onMessage);
      socket.removeEventListener?.("error", onError);
      socket.removeEventListener?.("close", onClose);
      try {
        socket.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
  }

  async fetchOrderBookSummary(
    instrument: Instrument,
    signal?: AbortSignal,
  ): Promise<OrderBookSummaryRecord | null> {
    const rawSymbol = toBinanceRawSymbol(instrument);
    const isSpot = instrument.contractType === "spot";
    const obScope = isSpot ? "spot" : "fapi";
    if (this.now() < this.rateLimitedUntilByScope[obScope]) {
      return null;
    }
    const url = isSpot
      ? `${BINANCE_SPOT_BASE}/api/v3/depth?symbol=${encodeURIComponent(rawSymbol)}&limit=500`
      : `${BINANCE_FAPI_BASE}/fapi/v1/depth?symbol=${encodeURIComponent(rawSymbol)}&limit=500`;
    const payload = await this.fetchBinanceJson(url, signal);
    const tsAvailable = this.now();
    if (!payload || typeof payload !== "object") {
      return null;
    }
    const book = payload as {
      bids?: readonly (readonly [unknown, unknown])[];
      asks?: readonly (readonly [unknown, unknown])[];
      T?: unknown;
      E?: unknown;
    };
    const tsEvent = parseSafeInt(book.T) ?? parseSafeInt(book.E) ?? tsAvailable;
    const result = extractOrderBookSummaryWithReason({
      instrument,
      bids: book.bids ?? [],
      asks: book.asks ?? [],
      tsEvent,
      tsAvailable,
      convertContractSize: false,
    });
    return this.orderBookIntegrity.handleExtractionResult(
      result,
      instrument,
      this.health,
      tsAvailable,
    );
  }

  async *streamOrderBookSummaries(
    instrument: Instrument,
    signal?: AbortSignal,
  ): AsyncIterable<OrderBookSummaryRecord> {
    const ws = this.resolveMicrostructureWs(instrument);
    const obScope: "fapi" | "spot" = instrument.contractType === "spot" ? "spot" : "fapi";
    yield* streamOrderBookSummariesWithFallback({
      instrument,
      signal,
      intervalMs: this.orderBookSampleIntervalMs,
      now: this.now,
      convertContractSize: false,
      limit: 500,
      health: this.health,
      orderBookIntegrity: this.orderBookIntegrity,
      watchOrderBook: ws?.watchOrderBook
        ? async (symbol, limit) => {
            this.throwIfScopeRateLimited(obScope, `watchOrderBook:${symbol}`);
            try {
              const snap = await ws.watchOrderBook!(symbol, limit);
              this.resolveScopeRateLimitIfClear(obScope);
              return snap;
            } catch (err) {
              this.handleCcxtRateLimitError(obScope, err);
            }
          }
        : undefined,
      fetchSummary: (inst, sig) => this.fetchOrderBookSummary(inst, sig),
    });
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
        const instrumentId = `BINANCE:${m.base.toUpperCase()}-USDT-${suffix}`;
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
    this.closed = true;
    if (this.clockSkewTimer !== null) {
      clearInterval(this.clockSkewTimer);
      this.clockSkewTimer = null;
    }
    for (const socket of this.activeForceOrderSockets) {
      try {
        socket.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
    this.activeForceOrderSockets.clear();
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
    await this.wsClient?.close?.();
    await this.restClient?.close?.();
    await this.spotWsClient?.close?.();
    await this.spotRestClient?.close?.();
  }
}

export interface FixtureFeedPayload {
  readonly bars?: readonly BarRecord[];
  readonly derivatives?: readonly DerivativeRecord[];
  readonly liquidations?: readonly LiquidationRecord[];
  readonly orderBookSummaries?: readonly OrderBookSummaryRecord[];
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
  private readonly historicalLiquidations: LiquidationRecord[] = [];
  private readonly historicalOrderBookSummaries: OrderBookSummaryRecord[] = [];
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
  private readonly liveLiquidationListeners = new Set<(record: LiquidationRecord) => void>();
  private readonly liveOrderBookListeners = new Set<(record: OrderBookSummaryRecord) => void>();
  private readonly completeListeners = new Set<() => void>();
  private completed = false;

  constructor(payload: FixtureFeedPayload = {}) {
    for (const bar of payload.bars ?? []) {
      this.historicalBars.push(BarRecordSchema.parse(bar));
    }
    for (const deriv of payload.derivatives ?? []) {
      this.historicalDerivatives.push(DerivativeRecordSchema.parse(deriv));
    }
    for (const liq of payload.liquidations ?? []) {
      this.historicalLiquidations.push(LiquidationRecordSchema.parse(liq));
    }
    for (const summary of payload.orderBookSummaries ?? []) {
      this.historicalOrderBookSummaries.push(OrderBookSummaryRecordSchema.parse(summary));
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

  async fetchRecentLiquidations(
    instrument: Instrument,
    options: HistoricalQueryOptions = {},
  ): Promise<readonly LiquidationRecord[]> {
    const matching = this.historicalLiquidations.filter((record) => {
      if (record.instrumentId !== instrument.instrumentId) {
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
    matching.sort((a, b) => a.tsEvent - b.tsEvent || a.tsAvailable - b.tsAvailable);
    if (options.limit !== undefined && matching.length > options.limit) {
      return matching.slice(matching.length - options.limit);
    }
    return matching;
  }

  async fetchOrderBookSummary(instrument: Instrument): Promise<OrderBookSummaryRecord | null> {
    let latest: OrderBookSummaryRecord | null = null;
    for (const record of this.historicalOrderBookSummaries) {
      if (record.instrumentId !== instrument.instrumentId) {
        continue;
      }
      if (
        !latest ||
        record.tsEvent > latest.tsEvent ||
        (record.tsEvent === latest.tsEvent && record.tsAvailable >= latest.tsAvailable)
      ) {
        latest = record;
      }
    }
    return latest;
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

  pushLiquidation(record: LiquidationRecord): void {
    const parsed = LiquidationRecordSchema.parse(record);
    for (const listener of this.liveLiquidationListeners) {
      listener(parsed);
    }
  }

  pushOrderBookSummary(record: OrderBookSummaryRecord): void {
    const parsed = OrderBookSummaryRecordSchema.parse(record);
    for (const listener of this.liveOrderBookListeners) {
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

  async *streamLiquidations(
    instrument: Instrument,
    signal?: AbortSignal,
    options?: { readonly onConnected?: () => void },
  ): AsyncIterable<LiquidationRecord> {
    yield* this.createAsyncPushStream(
      this.liveLiquidationListeners,
      (record) => record.instrumentId === instrument.instrumentId,
      signal,
    );
  }

  async *streamOrderBookSummaries(
    instrument: Instrument,
    signal?: AbortSignal,
  ): AsyncIterable<OrderBookSummaryRecord> {
    yield* this.createAsyncPushStream(
      this.liveOrderBookListeners,
      (record) => record.instrumentId === instrument.instrumentId,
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
