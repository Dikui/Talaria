import ccxt from "ccxt";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  TIMEFRAMES,
  assertDecimalStr,
  cmpDec,
  liquidationDedupKey,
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
import { OKX_EXCHANGE_MARKETS, OKX_VENUE } from "./catalog.js";
import {
  DEFAULT_UPSTREAM_REST_TIMEOUT_MS,
  buildCcxtProxyOptions,
  createProxiedFetch,
  resolveUpstreamProxyUrl,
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
} from "./market-feed.js";
import { OrderBookIntegrityTracker } from "./data-integrity.js";
import { extractOrderBookSummaryWithReason } from "./orderbook-summary.js";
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
import {
  DEFAULT_CLOCK_SKEW_INTERVAL_MS,
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  RateLimitCooldownError,
  listActiveHealthAnomalies,
  parseRateLimitErrorInfo,
  parseRetryAfterUntilTs,
  reportClockSkewCheck,
  type HeadersLike,
} from "./health-probes.js";
import { extractZipTextEntries, parseCsvRows } from "./zip-csv.js";

const OKX_API_BASE = "https://www.okx.com";
const DEFAULT_DERIV_POLL_INTERVAL_MS = 60_000;
const DEFAULT_ORDERBOOK_SAMPLE_INTERVAL_MS = 1_000;
const FIVE_DAYS_MS = 5 * 86_400_000;
const SIXTY_DAYS_MS = 60 * 86_400_000;
const EIGHTY_FIVE_DAYS_MS = 85 * 86_400_000;
const THIRTY_DAYS_MS = 30 * 86_400_000;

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

export interface CcxtOkxFeedOptions {
  readonly restClient?: CcxtRestLike;
  readonly wsClient?: CcxtWsLike;
  readonly fetchFn?: OkxFetchLike;
  readonly now?: () => number;
  readonly derivPollIntervalMs?: number;
  readonly periodicDerivBucketMs?: number;
  readonly periodicDerivSettleDelayMs?: number;
  readonly liqPollIntervalMs?: number;
  readonly orderBookSampleIntervalMs?: number;
  readonly proxyUrl?: string | null;
  readonly restTimeoutMs?: number;
  readonly health?: HealthReporter;
  readonly okxOverloadThreshold?: number;
  readonly okxRateLimitBackoffMs?: number;
  readonly clockSkewCheckIntervalMs?: number;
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
  private wsClient: CcxtWsLike | null;
  private readonly injectedRestOnly: boolean;
  private readonly injectedWsClient: boolean;
  private readonly hasCustomFetchFn: boolean;
  private readonly fetchFn: OkxFetchLike;
  private readonly now: () => number;
  private readonly derivPollIntervalMs: number;
  private readonly periodicDerivBucketMs: number;
  private readonly periodicDerivSettleDelayMs: number;
  private readonly liqPollIntervalMs: number;
  private readonly orderBookSampleIntervalMs: number;
  private readonly zipRowCache = new Map<string, readonly (readonly string[])[]>();
  private readonly explicitProxyUrl: string | null | undefined;
  private readonly restTimeoutMs: number;
  private readonly health: HealthReporter;
  private readonly orderBookIntegrity = new OrderBookIntegrityTracker();
  private readonly okxOverloadThreshold: number;
  private readonly okxRateLimitBackoffMs: number;
  private readonly clockSkewCheckIntervalMs: number;
  private okxRateLimitedUntilTs = 0;
  private consecutive50001Count = 0;
  private okxRateLimitAnomalyActive = false;
  private okxRestWarnOrFail = false;
  private readonly degradedOkxFetchKeys = new Set<string>();
  private lastClockSkewCheckTs = 0;
  private clockSkewCheckInFlight: Promise<void> | null = null;
  private clockSkewActive = false;
  private clockSkewTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(options: CcxtOkxFeedOptions = {}) {
    this.restClient = options.restClient ?? null;
    this.wsClient = options.wsClient ?? null;
    this.injectedRestOnly = Boolean(options.restClient && !options.fetchFn);
    this.injectedWsClient = Boolean(options.wsClient);
    this.hasCustomFetchFn = Boolean(options.fetchFn);
    this.explicitProxyUrl = options.proxyUrl;
    this.restTimeoutMs = options.restTimeoutMs ?? DEFAULT_UPSTREAM_REST_TIMEOUT_MS;
    this.health = options.health ?? NOOP_HEALTH_REPORTER;
    this.okxOverloadThreshold = Math.max(1, options.okxOverloadThreshold ?? 2);
    this.okxRateLimitBackoffMs = Math.max(
      1,
      options.okxRateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS,
    );
    this.clockSkewCheckIntervalMs = Math.max(
      0,
      options.clockSkewCheckIntervalMs ?? DEFAULT_CLOCK_SKEW_INTERVAL_MS,
    );
    this.fetchFn =
      options.fetchFn ??
      (createProxiedFetch({ explicitProxy: this.explicitProxyUrl }) as unknown as OkxFetchLike);
    this.now = options.now ?? (() => Date.now());
    this.derivPollIntervalMs = options.derivPollIntervalMs ?? DEFAULT_DERIV_POLL_INTERVAL_MS;
    this.periodicDerivBucketMs = Math.max(
      1,
      options.periodicDerivBucketMs ?? PERIODIC_DERIV_BUCKET_MS,
    );
    this.periodicDerivSettleDelayMs = Math.max(
      0,
      options.periodicDerivSettleDelayMs ?? PERIODIC_DERIV_SETTLE_DELAY_MS,
    );
    this.liqPollIntervalMs = options.liqPollIntervalMs ?? this.derivPollIntervalMs;
    this.orderBookSampleIntervalMs =
      options.orderBookSampleIntervalMs ?? DEFAULT_ORDERBOOK_SAMPLE_INTERVAL_MS;
    if (options.clockSkewCheckIntervalMs !== undefined && this.clockSkewCheckIntervalMs > 0) {
      this.ensureClockSkewTimerStarted();
    }
    this.hydrateRestoredHealthState();
  }

  private hydrateRestoredHealthState(): void {
    for (const record of listActiveHealthAnomalies(this.health, { venue: OKX_VENUE })) {
      if (record.code === "RATE_LIMIT_EXCEEDED" && record.streamKey === "okx:rest") {
        this.okxRateLimitAnomalyActive = true;
        this.okxRestWarnOrFail = true;
      } else if (record.code === "DATA_GAP_OR_DEGRADED" && record.streamKey) {
        this.degradedOkxFetchKeys.add(record.streamKey);
      } else if (
        record.code === "NET_CLOCK_SKEW" &&
        record.streamKey === `${OKX_VENUE}:clock`
      ) {
        this.clockSkewActive = true;
      }
    }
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

  private getWs(): CcxtWsLike {
    if (!this.wsClient) {
      this.wsClient = new ccxt.pro.okx({
        enableRateLimit: true,
        ...this.resolveCcxtProxyOptions("wss://ws.okx.com:8443/ws/v5/public"),
      }) as unknown as CcxtWsLike;
    }
    return this.wsClient;
  }

  private async resetWsClient(stalledWs: CcxtWsLike): Promise<void> {
    await stalledWs.close?.().catch(() => {});
    if (!this.injectedWsClient && this.wsClient === stalledWs) {
      this.wsClient = null;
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
    if (this.okxRateLimitedUntilTs > 0 && this.now() < this.okxRateLimitedUntilTs) {
      return;
    }
    this.lastClockSkewCheckTs = this.now();
    try {
      const body = await runWithRequestTimeout(
        this.restTimeoutMs,
        signal,
        async (effectiveSignal) => {
          const res = await this.fetchFn(`${OKX_API_BASE}/api/v5/public/time`, {
            signal: effectiveSignal,
          });
          if (!res.ok) {
            return null;
          }
          return res.json();
        },
      );
      if (!body || typeof body !== "object") {
        return;
      }
      const envelope = body as { code?: unknown; data?: unknown };
      if (envelope.code !== undefined && envelope.code !== "0") {
        return;
      }
      const rows = Array.isArray(envelope.data) ? envelope.data : Array.isArray(body) ? body : null;
      const first = rows?.[0] as { ts?: unknown } | undefined;
      const serverTs = parseSafeInt(first?.ts);
      if (serverTs === null) {
        return;
      }
      const localTs = this.now();
      this.clockSkewActive = reportClockSkewCheck({
        health: this.health,
        venue: OKX_VENUE,
        serverTimeMs: serverTs,
        localTs,
        wasActive: this.clockSkewActive,
      });
    } catch {
      // Non-blocking periodic clock check ignores transient transport errors
    }
  }

  private reportDegradedFetch(streamKey: string, message: string, instrumentId?: string): void {
    const nowTs = this.now();
    this.degradedOkxFetchKeys.add(streamKey);
    this.health.reportAnomaly({
      code: "DATA_GAP_OR_DEGRADED",
      category: "data_integrity",
      severity: "warn",
      sourceLayer: "data-foundation",
      venue: OKX_VENUE,
      ...(instrumentId !== undefined ? { instrumentId } : {}),
      streamKey,
      ts: nowTs,
      message,
    });
    this.health.recordComponentCheck({
      componentId: `feed:${streamKey}`,
      sourceLayer: "data-foundation",
      status: "warn",
      venue: OKX_VENUE,
      ...(instrumentId !== undefined ? { instrumentId } : {}),
      streamKey,
      checkedTs: nowTs,
      message,
    });
  }

  private resolveDegradedFetch(streamKey: string, instrumentId?: string): void {
    if (!this.degradedOkxFetchKeys.delete(streamKey)) {
      return;
    }
    const nowTs = this.now();
    this.health.resolveAnomaly({
      code: "DATA_GAP_OR_DEGRADED",
      venue: OKX_VENUE,
      ...(instrumentId !== undefined ? { instrumentId } : {}),
      streamKey,
      ts: nowTs,
      reason: "fetch_succeeded",
    });
    this.health.recordComponentCheck({
      componentId: `feed:${streamKey}`,
      sourceLayer: "data-foundation",
      status: "pass",
      venue: OKX_VENUE,
      ...(instrumentId !== undefined ? { instrumentId } : {}),
      streamKey,
      checkedTs: nowTs,
    });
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

  private async fetchOkxJson(pathWithQuery: string, signal?: AbortSignal): Promise<unknown> {
    this.throwIfOkxRateLimited(pathWithQuery);
    return runWithRequestTimeout(this.restTimeoutMs, signal, async (effectiveSignal) => {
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
  }

  private async fetchArchiveRows(
    moduleCode: "2" | "3",
    instType: "SWAP" | "SPOT",
    instId: string,
    sinceTs: number,
    untilTs: number,
    dateAggrType: "daily" | "monthly" = "monthly",
  ): Promise<{ readonly rows: readonly (readonly string[])[]; readonly failed: boolean }> {
    const archiveStreamKey = `okx:archive:${instId}`;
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
        this.resolveDegradedFetch(archiveStreamKey);
        return { rows: [], failed: false };
      }
      const rows: (readonly string[])[] = [];
      let anyZipFailed = false;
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
            const cached = this.zipRowCache.get(url);
            if (cached) {
              rows.push(...cached);
              continue;
            }
            const zipFetch = await runWithRequestTimeout(
              this.restTimeoutMs,
              undefined,
              async (effectiveSignal) => {
                const zipRes = await this.fetchFn(url, { signal: effectiveSignal });
                if (!zipRes.ok) {
                  return { buf: null as Buffer | null, status: zipRes.status };
                }
                return { buf: Buffer.from(await zipRes.arrayBuffer()), status: zipRes.status };
              },
            );
            if (!zipFetch.buf) {
              anyZipFailed = true;
              this.reportDegradedFetch(
                archiveStreamKey,
                `OKX archive ZIP fetch failed (HTTP ${zipFetch.status}) for ${instId}`,
              );
              continue;
            }
            const parsedRows: (readonly string[])[] = [];
            for (const entry of extractZipTextEntries(zipFetch.buf)) {
              parsedRows.push(...parseCsvRows(entry.text));
            }
            if (this.zipRowCache.size >= 4) {
              const oldestKey = this.zipRowCache.keys().next().value;
              if (oldestKey !== undefined) {
                this.zipRowCache.delete(oldestKey);
              }
            }
            this.zipRowCache.set(url, parsedRows);
            rows.push(...parsedRows);
          }
        }
      }
      if (!anyZipFailed) {
        this.resolveDegradedFetch(archiveStreamKey);
      }
      return { rows, failed: anyZipFailed };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.reportDegradedFetch(
        archiveStreamKey,
        `OKX archive fetch failed for ${instId}: ${detail}`,
      );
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
          this.reportDegradedFetch(
            `${instrument.instrumentId}:${timeframe}`,
            `Partial OKX candle fetch degradation for ${instId}: ${detail}`,
            instrument.instrumentId,
          );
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

    this.resolveDegradedFetch(`${instrument.instrumentId}:${timeframe}`, instrument.instrumentId);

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

    const seriesKey = `okx:series:${instId}:${endpoint}`;
    let hadSeriesError = false;
    for (let page = 0; page < maxPages; page += 1) {
      const qs = new URLSearchParams({ instId, bar, limit: "100" });
      if (afterCursor !== undefined) {
        qs.set("after", String(afterCursor));
      }
      let rows: unknown;
      try {
        rows = await this.fetchOkxJson(`${endpoint}?${qs.toString()}`);
      } catch (err) {
        hadSeriesError = true;
        const detail = err instanceof Error ? err.message : String(err);
        this.reportDegradedFetch(
          seriesKey,
          `OKX paginated candle series fetch failed (${endpoint} ${instId}): ${detail}`,
        );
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
    if (!hadSeriesError) {
      this.resolveDegradedFetch(seriesKey);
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

    // #1 Funding rate (REST history up to 90d + module=3 bulk ZIP beyond 85d + current funding interval)
    if (want.has("funding_rate")) {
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

      if (fetchTs - sinceTs > EIGHTY_FIVE_DAYS_MS) {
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
      }

      if (untilTs >= fetchTs - 90 * 86_400_000) {
        let afterTs: number | undefined = untilTs + 1;
        let hadFundingHistoryError = false;
        for (let page = 0; page < 30; page += 1) {
          const qs = new URLSearchParams({ instId, limit: "100" });
          if (afterTs !== undefined) qs.set("after", String(afterTs));
          let rows: unknown;
          try {
            rows = await this.fetchOkxJson(`/api/v5/public/funding-rate-history?${qs.toString()}`);
          } catch (err) {
            hadFundingHistoryError = true;
            const detail = err instanceof Error ? err.message : String(err);
            this.reportDegradedFetch(
              `okx:funding:${instId}`,
              `OKX funding-rate-history fetch failed for ${instId}: ${detail}`,
              instrument.instrumentId,
            );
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
        if (!hadFundingHistoryError) {
          this.resolveDegradedFetch(`okx:funding:${instId}`, instrument.instrumentId);
        }
      }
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

    if (explicitGran !== undefined) {
      const contractRule = OKX_RUBIK_CONTRACT_PERIODS[explicitGran];
      if (contractRule && untilTs >= fetchTs - contractRule.lookbackDays * 86_400_000) {
        if (needOi) {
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
        }

        if (needTaker) {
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
        }

        for (const spec of ratioEndpoints) {
          if (!want.has(spec.kind)) continue;
          const paramKey =
            spec.kind === "global_long_short_ratio"
              ? `ccy=${encodeURIComponent(instrument.baseAsset)}`
              : `instId=${encodeURIComponent(instId)}`;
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
        }
      }

      if (needTaker && untilTs >= fetchTs - FIVE_DAYS_MS) {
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
      }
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

    const rubikKey = `okx:rubik:${basePathWithParam}`;
    let hadRubikError = false;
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
      } catch (err) {
        hadRubikError = true;
        const detail = err instanceof Error ? err.message : String(err);
        this.reportDegradedFetch(
          rubikKey,
          `OKX Rubik stats fetch failed (${basePathWithParam}): ${detail}`,
        );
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
    if (!hadRubikError) {
      this.resolveDegradedFetch(rubikKey);
    }

    return collected;
  }

  async *streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
  ): AsyncIterable<MarketTickEvent> {
    this.ensureClockSkewTimerStarted();
    const ws = this.getWs();
    let currentOpenBar: BarRecord | null = null;
    let lastClosedTsEvent = -1;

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
          currentOpenBar &&
          tsOpen > currentOpenBar.tsEvent &&
          currentOpenBar.tsEvent > lastClosedTsEvent
        ) {
          const finalizedPrev = sorted.find((row) => row[0] === currentOpenBar?.tsEvent);
          const closedPrev = finalizedPrev
            ? normalizeOkxOhlcvRow(instrument, timeframe, finalizedPrev, tsAvailable, true, "ccxt")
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
            const closedBar = normalizeOkxOhlcvRow(
              instrument,
              timeframe,
              tuple,
              tsAvailable,
              true,
              "ccxt",
            );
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
        const candidate = normalizeOkxOhlcvRow(
          instrument,
          timeframe,
          tuple,
          tsAvailable,
          false,
          "ccxt",
        );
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
    if (instrument.contractType === "spot" || signal?.aborted) {
      return;
    }
    const want = new Set(kinds);
    const ws = this.getWs();
    const instId = toOkxInstId(instrument);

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

    const tasks: Promise<void>[] = [];
    const needWsMarkLoop =
      want.has("mark_price") ||
      want.has("index_price") ||
      want.has("premium_index") ||
      want.has("funding_rate");
    const shouldRunWsMarkLoop =
      needWsMarkLoop &&
      (!this.hasCustomFetchFn || this.injectedWsClient) &&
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
                update = ws.watchMarkPrice
                  ? await ws.watchMarkPrice(instrument.symbol)
                  : await ws.watchFundingRate!(instrument.symbol);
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
              if (want.has("funding_rate") && update.fundingRate !== undefined) {
                pushItem(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "funding_rate",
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

    // Periodic OI + Funding + Ratio poller (unless pure mock WS without fetchFn)
    const shouldPollRest = !this.injectedRestOnly && (!this.injectedWsClient || this.hasCustomFetchFn);
    if (shouldPollRest) {
      const needRealtimeRestPoll =
        want.has("open_interest") || want.has("open_interest_value") || want.has("funding_rate");
      if (needRealtimeRestPoll) {
        tasks.push(
          (async () => {
            let derivPollWarned = false;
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
                  if (derivPollWarned) {
                    derivPollWarned = false;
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
                  derivPollWarned = true;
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

  private resolveMicrostructureWs(): CcxtWsLike | null {
    if (this.wsClient) {
      return this.wsClient;
    }
    if (!this.hasCustomFetchFn && !this.injectedRestOnly) {
      return this.getWs();
    }
    return null;
  }

  async fetchRecentLiquidations(
    instrument: Instrument,
    options: HistoricalQueryOptions & { readonly signal?: AbortSignal } = {},
  ): Promise<readonly LiquidationRecord[]> {
    if (instrument.contractType !== "perpetual") {
      return [];
    }
    const instId = toOkxInstId(instrument);
    const uly = toOkxUnderlying(instrument);
    const data = await this.fetchOkxJson(
      `/api/v5/public/liquidation-orders?instType=SWAP&uly=${encodeURIComponent(uly)}&state=filled`,
      options.signal,
    );
    const tsAvailable = this.now();
    const records: LiquidationRecord[] = [];
    const buildOkxEventId = ({
      tsEvent,
      side,
      price,
      qty,
    }: {
      readonly tsEvent: number;
      readonly side: "long" | "short";
      readonly price: DecimalStr;
      readonly qty: DecimalStr;
    }): string => `okx:${instId}:${tsEvent}:${side}:${price}:${qty}`;

    if (!Array.isArray(data)) {
      return [];
    }
    for (const parent of data) {
      if (!parent || typeof parent !== "object") continue;
      const p = parent as { instId?: string; details?: unknown };
      if (p.instId && p.instId !== instId) continue;
      if (!Array.isArray(p.details)) continue;

      for (const rawDetail of p.details) {
        if (!rawDetail || typeof rawDetail !== "object") continue;
        const detail = rawDetail as {
          instId?: string;
          bkPx?: string;
          sz?: string;
          side?: string;
          posSide?: string;
          ts?: string;
        };
        if (detail.instId && detail.instId !== instId) continue;
        if (detail.bkPx === undefined || detail.sz === undefined) continue;

        const tsEvent = parseSafeInt(detail.ts) ?? tsAvailable;
        if (options.sinceTs !== undefined && tsEvent < options.sinceTs) continue;
        if (options.untilTs !== undefined && tsEvent > options.untilTs) continue;

        const rec = normalizeRawLiquidationEntry({
          instrument,
          entry: {
            timestamp: tsEvent,
            ...(detail.side !== undefined ? { side: detail.side } : {}),
            ...(detail.posSide !== undefined ? { posSide: detail.posSide } : {}),
            price: detail.bkPx,
            qty: detail.sz,
          },
          tsAvailable,
          source: "rest",
          convertContractSize: true,
          buildEventId: buildOkxEventId,
        });
        if (rec) {
          records.push(rec);
        }
      }
    }

    records.sort((a, b) => a.tsEvent - b.tsEvent || a.tsAvailable - b.tsAvailable);
    if (options.limit !== undefined && records.length > options.limit) {
      return records.slice(records.length - options.limit);
    }
    return records;
  }

  async *streamLiquidations(
    instrument: Instrument,
    signal?: AbortSignal,
    options?: { readonly onConnected?: () => void },
  ): AsyncIterable<LiquidationRecord> {
    if (instrument.contractType !== "perpetual") {
      return;
    }
    const instId = toOkxInstId(instrument);
    const seen = new BoundedDedupSet(2_000);
    const ws = this.resolveMicrostructureWs();
    const buildOkxEventId = ({
      tsEvent,
      side,
      price,
      qty,
    }: {
      readonly tsEvent: number;
      readonly side: "long" | "short";
      readonly price: DecimalStr;
      readonly qty: DecimalStr;
    }): string => `okx:${instId}:${tsEvent}:${side}:${price}:${qty}`;

    if (ws?.watchLiquidations) {
      yield* streamWatchLiquidations({
        instrument,
        signal,
        watchLiquidations: ws.watchLiquidations.bind(ws),
        now: this.now,
        convertContractSize: true,
        seen,
        expectedOkxInstId: instId,
        buildEventId: buildOkxEventId,
      });
      return;
    }

    while (!signal?.aborted) {
      const batch = await this.fetchRecentLiquidations(instrument, { limit: 100, signal });
      if (signal?.aborted) break;
      options?.onConnected?.();
      for (const rec of batch) {
        if (seen.add(liquidationDedupKey(rec))) {
          yield rec;
          if (signal?.aborted) return;
        }
      }
      await sleepWithAbort(this.liqPollIntervalMs, signal);
    }
  }

  async fetchOrderBookSummary(
    instrument: Instrument,
    signal?: AbortSignal,
  ): Promise<OrderBookSummaryRecord | null> {
    const instId = toOkxInstId(instrument);
    const data = await this.fetchOkxJson(
      `/api/v5/market/books?instId=${encodeURIComponent(instId)}&sz=400`,
      signal,
    );
    const tsAvailable = this.now();
    const row = Array.isArray(data) && data[0] && typeof data[0] === "object"
      ? (data[0] as {
          bids?: readonly (readonly [unknown, unknown])[];
          asks?: readonly (readonly [unknown, unknown])[];
          ts?: string;
        })
      : null;
    if (!row) {
      return null;
    }
    const tsEvent = parseSafeInt(row.ts) ?? tsAvailable;
    const result = extractOrderBookSummaryWithReason({
      instrument,
      bids: row.bids ?? [],
      asks: row.asks ?? [],
      tsEvent,
      tsAvailable,
      convertContractSize: true,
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
    const ws = this.resolveMicrostructureWs();
    yield* streamOrderBookSummariesWithFallback({
      instrument,
      signal,
      intervalMs: this.orderBookSampleIntervalMs,
      now: this.now,
      convertContractSize: true,
      limit: 400,
      health: this.health,
      orderBookIntegrity: this.orderBookIntegrity,
      watchOrderBook: ws?.watchOrderBook
        ? async (symbol, limit) => {
            this.throwIfOkxRateLimited(`watchOrderBook:${symbol}`);
            try {
              const snap = await ws.watchOrderBook!(symbol, limit);
              this.resolveOkxRateLimitIfClear();
              return snap;
            } catch (err) {
              this.handleOkxCcxtRateLimitError(err);
            }
          }
        : undefined,
      fetchSummary: (inst, sig) => this.fetchOrderBookSummary(inst, sig),
    });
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
        if (!base || quote !== "USDT") continue;

        const priceTick = m.tickSz ? normalizeExchangeDecimal(m.tickSz) : assertDecimalStr("0.01");
        const contractSize =
          instType === "SWAP" && m.ctVal ? normalizeExchangeDecimal(m.ctVal) : undefined;
        const rawLot = m.lotSz ? normalizeExchangeDecimal(m.lotSz) : assertDecimalStr("0.001");
        const qtyStep =
          contractSize !== undefined
            ? multiplyExchangeDecimal(rawLot, contractSize)
            : rawLot;

        const suffix = instType === "SWAP" ? "PERP" : "SPOT";
        const instrumentId = `OKX:${base}-USDT-${suffix}`;
        const symbol = instType === "SWAP" ? `${base}/USDT:USDT` : `${base}/USDT`;

        byId.set(instrumentId, {
          instrumentId,
          venue: OKX_VENUE,
          symbol,
          baseAsset: base,
          quoteAsset: "USDT",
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

  async close(): Promise<void> {
    this.closed = true;
    if (this.clockSkewTimer !== null) {
      clearInterval(this.clockSkewTimer);
      this.clockSkewTimer = null;
    }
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
