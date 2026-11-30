import ccxt from "ccxt";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  LiquidationRecordSchema,
  assertDecimalStr,
  cmpDec,
  liquidationDedupKey,
  type BarRecord,
  type DecimalStr,
  type DerivativeKind,
  type DerivativeRecord,
  type Instrument,
  type LiquidationRecord,
  type MarketTickEvent,
  type OrderBookSummaryRecord,
  type Timeframe,
} from "@talaria/types";
import { OKX_EXCHANGE_MARKETS, OKX_VENUE } from "./catalog.js";
import {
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
  HistoricalQueryOptions,
  MarketFeed,
  RawFundingRateEntry,
  RawOhlcvTuple,
} from "./market-feed.js";
import { extractOrderBookSummary } from "./orderbook-summary.js";
import {
  BoundedDedupSet,
  computeLiquidationNotional,
  mapLiquidationPositionSide,
  normalizeRawLiquidationEntry,
  sleepWithAbort,
  streamOrderBookSummariesWithFallback,
} from "./feed-microstructure-helpers.js";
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
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface CcxtOkxFeedOptions {
  readonly restClient?: CcxtRestLike;
  readonly wsClient?: CcxtWsLike;
  readonly fetchFn?: OkxFetchLike;
  readonly now?: () => number;
  readonly derivPollIntervalMs?: number;
  readonly liqPollIntervalMs?: number;
  readonly orderBookSampleIntervalMs?: number;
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

function normalizeOkxOhlcvRow(
  instrument: Instrument,
  timeframe: Timeframe,
  tuple: readonly (number | string | undefined)[],
  tsAvailable: number,
  isClosed: boolean,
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
  const rawVolCcyBase = tuple[6];
  const rawVolCcyQuote = tuple[7];

  let baseVolume: DecimalStr;
  if (rawVolCcyBase !== undefined && rawVolCcyBase !== "" && rawVolCcyBase !== null) {
    baseVolume = alignQtyToStep(rawVolCcyBase, instrument.qtyStep);
  } else if (instrument.contractType === "perpetual" && instrument.contractSize) {
    baseVolume = alignQtyToStep(
      multiplyExchangeDecimal(rawVol, instrument.contractSize),
      instrument.qtyStep,
    );
  } else {
    baseVolume = alignQtyToStep(rawVol, instrument.qtyStep);
  }

  let quoteVolume: DecimalStr | undefined;
  if (rawVolCcyQuote !== undefined && rawVolCcyQuote !== "" && rawVolCcyQuote !== null) {
    quoteVolume = normalizeExchangeDecimal(rawVolCcyQuote);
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
  private readonly hasCustomFetchFn: boolean;
  private readonly fetchFn: OkxFetchLike;
  private readonly now: () => number;
  private readonly derivPollIntervalMs: number;
  private readonly liqPollIntervalMs: number;
  private readonly orderBookSampleIntervalMs: number;

  constructor(options: CcxtOkxFeedOptions = {}) {
    this.restClient = options.restClient ?? null;
    this.wsClient = options.wsClient ?? null;
    this.injectedRestOnly = Boolean(options.restClient && !options.fetchFn);
    this.hasCustomFetchFn = Boolean(options.fetchFn);
    this.fetchFn =
      options.fetchFn ??
      ((input, init) =>
        fetch(input, init) as unknown as ReturnType<OkxFetchLike>);
    this.now = options.now ?? (() => Date.now());
    this.derivPollIntervalMs = options.derivPollIntervalMs ?? DEFAULT_DERIV_POLL_INTERVAL_MS;
    this.liqPollIntervalMs = options.liqPollIntervalMs ?? this.derivPollIntervalMs;
    this.orderBookSampleIntervalMs =
      options.orderBookSampleIntervalMs ?? DEFAULT_ORDERBOOK_SAMPLE_INTERVAL_MS;
  }

  private getRest(): CcxtRestLike {
    if (!this.restClient) {
      this.restClient = new ccxt.okx({ enableRateLimit: true }) as unknown as CcxtRestLike;
    }
    return this.restClient;
  }

  private getWs(): CcxtWsLike {
    if (!this.wsClient) {
      this.wsClient = new ccxt.pro.okx({ enableRateLimit: true }) as unknown as CcxtWsLike;
    }
    return this.wsClient;
  }

  private async fetchOkxJson(pathWithQuery: string, signal?: AbortSignal): Promise<unknown> {
    const res = await this.fetchFn(`${OKX_API_BASE}${pathWithQuery}`, { signal });
    if (!res.ok) {
      throw new Error(`OKX HTTP ${res.status} for ${pathWithQuery}`);
    }
    const body = (await res.json()) as { code?: string; msg?: string; data?: unknown };
    if (body && typeof body === "object" && body.code !== undefined && body.code !== "0") {
      throw new Error(`OKX API error ${body.code}: ${body.msg ?? "unknown"} (${pathWithQuery})`);
    }
    return body?.data ?? body;
  }

  private async fetchArchiveRows(
    moduleCode: "2" | "3",
    instType: "SWAP" | "SPOT",
    instId: string,
    sinceTs: number,
    untilTs: number,
    dateAggrType: "daily" | "monthly" = "monthly",
  ): Promise<readonly (readonly string[])[]> {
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
      if (!Array.isArray(data)) return [];
      const rows: (readonly string[])[] = [];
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
            const zipRes = await this.fetchFn(url);
            if (!zipRes.ok) continue;
            const buf = Buffer.from(await zipRes.arrayBuffer());
            for (const entry of extractZipTextEntries(buf)) {
              rows.push(...parseCsvRows(entry.text));
            }
          }
        }
      }
      return rows;
    } catch {
      return [];
    }
  }

  async fetchHistoricalBars(
    instrument: Instrument,
    timeframe: Timeframe,
    options: HistoricalQueryOptions = {},
  ): Promise<readonly BarRecord[]> {
    const fetchTs = this.now();
    if (this.injectedRestOnly && this.restClient) {
      const rawBars = await this.restClient.fetchOHLCV(
        instrument.symbol,
        timeframe,
        options.sinceTs,
        options.limit,
      );
      const closedBars: BarRecord[] = [];
      for (const tuple of rawBars) {
        const tsOpen = parseSafeInt(tuple[0]);
        if (tsOpen === null) continue;
        if (options.untilTs !== undefined && tsOpen > options.untilTs) continue;
        if (barCloseTs(tsOpen, timeframe) > fetchTs) continue;
        closedBars.push(normalizeOkxOhlcvRow(instrument, timeframe, tuple, fetchTs, true));
      }
      closedBars.sort((a, b) => a.tsEvent - b.tsEvent);
      return closedBars;
    }

    const instId = toOkxInstId(instrument);
    const okxBar = OKX_BAR_PARAM_MAP[timeframe] ?? "1m";
    const untilBound = options.untilTs ?? fetchTs;
    const sinceBound = options.sinceTs;
    const maxPages = options.limit ? Math.max(1, Math.ceil(options.limit / 100) + 1) : 200;

    const byTs = new Map<number, BarRecord>();

    // For deep >30d 1m ranges, ingest OKX official module=2 archives first
    if (
      timeframe === "1m" &&
      sinceBound !== undefined &&
      untilBound - sinceBound > THIRTY_DAYS_MS
    ) {
      const archiveRows = await this.fetchArchiveRows(
        "2",
        instrument.contractType === "perpetual" ? "SWAP" : "SPOT",
        instId,
        sinceBound,
        untilBound,
        "monthly",
      );
      for (const cols of archiveRows) {
        const tsOpen = parseSafeInt(cols[0]);
        if (tsOpen === null) continue;
        if (tsOpen < sinceBound || tsOpen > untilBound) continue;
        if (barCloseTs(tsOpen, timeframe) > fetchTs) continue;
        byTs.set(
          tsOpen,
          normalizeOkxOhlcvRow(
            instrument,
            timeframe,
            [tsOpen, cols[1], cols[2], cols[3], cols[4], cols[5], cols[6], cols[7], cols[8]],
            fetchTs,
            true,
          ),
        );
      }
    }

    let cursorAfter: number | undefined = untilBound + timeframeToMs(timeframe);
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
      } catch {
        if (page === 0) throw new Error(`Failed to fetch OKX candles for ${instId}`);
        break;
      }
      if (!Array.isArray(rows) || rows.length === 0) {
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
        if (sinceBound !== undefined && tsOpen < sinceBound) continue;
        const confirmFlag = rawRow[8];
        if (confirmFlag === "0" || barCloseTs(tsOpen, timeframe) > fetchTs) continue;
        if (!byTs.has(tsOpen)) {
          byTs.set(
            tsOpen,
            normalizeOkxOhlcvRow(instrument, timeframe, rawRow, fetchTs, true),
          );
          addedInPage += 1;
        }
      }

      if (oldestTsInPage === Number.MAX_SAFE_INTEGER) break;
      if (sinceBound !== undefined && oldestTsInPage <= sinceBound) break;
      if (options.limit !== undefined && byTs.size >= options.limit) break;
      if (addedInPage === 0 && cursorAfter !== undefined && oldestTsInPage >= cursorAfter) break;
      cursorAfter = oldestTsInPage;
    }

    const sorted = Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
    if (options.limit !== undefined && sorted.length > options.limit) {
      return sorted.slice(sorted.length - options.limit);
    }
    return sorted;
  }

  private async fetchPaginatedCandlesForSeries(
    endpoint: string,
    instId: string,
    bar: string,
    sinceTs: number | undefined,
    untilTs: number | undefined,
    maxPages = 60,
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

    const putRecord = (rec: DerivativeRecord): void => {
      if (rec.tsEvent < sinceTs || rec.tsEvent > untilTs) return;
      dedup.set(`${rec.kind}|${rec.tsEvent}`, rec);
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
                tsEvent: ft,
                tsAvailable: fetchTs,
                value: normalizeExchangeDecimal(item.fundingRate),
                ...(latestNextFundingTs !== undefined ? { nextFundingTs: latestNextFundingTs } : {}),
                fundingIntervalHours,
              }),
            );
          }
        }
      } catch {
        // Non-fatal
      }

      if (fetchTs - sinceTs > EIGHTY_FIVE_DAYS_MS) {
        const zipRows = await this.fetchArchiveRows(
          "3",
          "SWAP",
          instId,
          sinceTs,
          untilTs,
          "monthly",
        );
        for (const cols of zipRows) {
          // CSV header or data: instrument_name, funding_rate, realized_rate, funding_time
          const tsEvent = parseSafeInt(cols[cols.length - 1]);
          const rateRaw = cols[1];
          if (tsEvent === null || !rateRaw || !/^-?\d/.test(rateRaw)) continue;
          putRecord(
            DerivativeRecordSchema.parse({
              instrumentId: instrument.instrumentId,
              kind: "funding_rate",
              tsEvent,
              tsAvailable: fetchTs,
              value: normalizeExchangeDecimal(rateRaw),
              fundingIntervalHours,
            }),
          );
        }
      }

      let afterTs: number | undefined = untilTs + 1;
      for (let page = 0; page < 20; page += 1) {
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
    }

    // #2 Mark Price, #3 Index Price, #4 Premium Index (Basis)
    const needMark = want.has("mark_price") || want.has("premium_index");
    const needIndex = want.has("index_price") || want.has("premium_index");
    const spanMs = Math.max(0, untilTs - sinceTs);
    const candleBar = spanMs > THIRTY_DAYS_MS ? "1H" : "5m";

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
            tsEvent,
            tsAvailable: fetchTs,
            value: premium,
          }),
        );
      }
    }

    // #5 Taker buy/sell, #6 Open Interest (coin + USD), #7 Long/Short ratios
    // 3-tier resolution stitching: 1D (>60d) -> 1H (>5d) -> 5m (<=5d)
    const periods: string[] = [];
    if (spanMs > SIXTY_DAYS_MS) periods.push("1D");
    if (spanMs > FIVE_DAYS_MS) periods.push("1H");
    periods.push("5m");

    const needOi = want.has("open_interest") || want.has("open_interest_value");
    const needTaker = want.has("taker_buy_volume") || want.has("taker_sell_volume");

    for (const period of periods) {
      if (needOi) {
        try {
          const oiRows = await this.fetchOkxJson(
            `/api/v5/rubik/stat/contracts/open-interest-history?instId=${encodeURIComponent(instId)}&period=${period}&limit=100`,
          );
          if (Array.isArray(oiRows)) {
            for (const row of oiRows) {
              if (!Array.isArray(row)) continue;
              const tsEvent = parseSafeInt(row[0]);
              if (tsEvent === null) continue;
              // [ts, oiContracts, oiCoin, oiUsd]
              if (want.has("open_interest") && row[2] !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "open_interest",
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
                    tsEvent,
                    tsAvailable: fetchTs,
                    value: normalizeExchangeDecimal(row[3]),
                  }),
                );
              }
            }
          }
        } catch {
          // Non-fatal per tier
        }
      }

      if (needTaker) {
        try {
          const takerRows = await this.fetchOkxJson(
            `/api/v5/rubik/stat/taker-volume-contract?instId=${encodeURIComponent(instId)}&period=${period}&unit=1&limit=100`,
          );
          if (Array.isArray(takerRows)) {
            for (const row of takerRows) {
              if (!Array.isArray(row)) continue;
              const tsEvent = parseSafeInt(row[0]);
              if (tsEvent === null) continue;
              // [ts, sellVol, buyVol]
              if (want.has("taker_sell_volume") && row[1] !== undefined) {
                putRecord(
                  DerivativeRecordSchema.parse({
                    instrumentId: instrument.instrumentId,
                    kind: "taker_sell_volume",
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
                    tsEvent,
                    tsAvailable: fetchTs,
                    value: normalizeExchangeDecimal(row[2]),
                  }),
                );
              }
            }
          }
        } catch {
          // Non-fatal
        }
      }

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

      for (const spec of ratioEndpoints) {
        if (!want.has(spec.kind)) continue;
        try {
          const paramKey =
            spec.kind === "global_long_short_ratio"
              ? `ccy=${encodeURIComponent(instrument.baseAsset)}`
              : `instId=${encodeURIComponent(instId)}`;
          const ratioRows = await this.fetchOkxJson(
            `${spec.path}?${paramKey}&period=${period}&limit=100`,
          );
          if (Array.isArray(ratioRows)) {
            for (const row of ratioRows) {
              if (!Array.isArray(row)) continue;
              const tsEvent = parseSafeInt(row[0]);
              if (tsEvent === null || row[1] === undefined) continue;
              putRecord(
                DerivativeRecordSchema.parse({
                  instrumentId: instrument.instrumentId,
                  kind: spec.kind,
                  tsEvent,
                  tsAvailable: fetchTs,
                  value: normalizeExchangeDecimal(row[1]),
                }),
              );
            }
          }
        } catch {
          // Non-fatal
        }
      }
    }

    return Array.from(dedup.values()).sort(
      (a, b) => a.tsEvent - b.tsEvent || a.kind.localeCompare(b.kind),
    );
  }

  async *streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
  ): AsyncIterable<MarketTickEvent> {
    const ws = this.getWs();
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
            ? normalizeOkxOhlcvRow(instrument, timeframe, finalizedPrev, tsAvailable, true)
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
            const closedBar = normalizeOkxOhlcvRow(instrument, timeframe, tuple, tsAvailable, true);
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
        const candidate = normalizeOkxOhlcvRow(instrument, timeframe, tuple, tsAvailable, false);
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
    if (instrument.contractType === "spot") {
      return;
    }
    const want = new Set(kinds);
    const ws = this.getWs();
    const instId = toOkxInstId(instrument);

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
      while (queue.length > 0 && !signal?.aborted) {
        await new Promise<void>((resolve) => {
          drainWake = resolve;
        });
      }
    };
    const pushItem = (rec: DerivativeRecord): void => {
      queue.push(rec);
      notifyWake();
    };

    const tasks: Promise<void>[] = [];

    // Mark / Index / Funding WS loop
    if (ws.watchMarkPrice || ws.watchFundingRate) {
      tasks.push(
        (async () => {
          try {
            while (!signal?.aborted) {
              const update: RawFundingRateEntry = ws.watchMarkPrice
                ? await ws.watchMarkPrice(instrument.symbol)
                : await ws.watchFundingRate!(instrument.symbol);
              if (signal?.aborted) break;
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
            if (!signal?.aborted) {
              streamError = err;
              notifyWake();
            }
          }
        })(),
      );
    }

    // Periodic OI + Funding + Ratio poller (unless pure mock WS without fetchFn)
    const shouldPollRest = !this.injectedRestOnly && !this.wsClient;
    if (shouldPollRest) {
      tasks.push(
        (async () => {
          while (!signal?.aborted) {
            const tsAvailable = this.now();
            try {
              if (want.has("open_interest") || want.has("open_interest_value")) {
                const oiData = await this.fetchOkxJson(
                  `/api/v5/public/open-interest?instType=SWAP&instId=${encodeURIComponent(instId)}`,
                  signal,
                );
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
                  signal,
                );
                if (Array.isArray(frData) && frData[0] && typeof frData[0] === "object") {
                  const row = frData[0] as {
                    fundingRate?: string;
                    fundingTime?: string;
                    nextFundingTime?: string;
                  };
                  const tsEvent = parseSafeInt(row.fundingTime) ?? tsAvailable;
                  const nextFundingTs = parseSafeInt(row.nextFundingTime) ?? undefined;
                  if (row.fundingRate !== undefined) {
                    pushItem(
                      DerivativeRecordSchema.parse({
                        instrumentId: instrument.instrumentId,
                        kind: "funding_rate",
                        tsEvent,
                        tsAvailable,
                        value: normalizeExchangeDecimal(row.fundingRate),
                        ...(nextFundingTs !== undefined ? { nextFundingTs } : {}),
                        fundingIntervalHours:
                          nextFundingTs !== undefined && nextFundingTs > tsEvent
                            ? Math.max(1, Math.round((nextFundingTs - tsEvent) / 3_600_000))
                            : (instrument.fundingIntervalHours ?? 8),
                      }),
                    );
                  }
                }
              }

              if (
                want.has("top_long_short_position_ratio") ||
                want.has("top_long_short_account_ratio") ||
                want.has("global_long_short_ratio") ||
                want.has("taker_buy_volume") ||
                want.has("taker_sell_volume")
              ) {
                const recent = await this.fetchHistoricalDerivatives(
                  instrument,
                  [...want].filter(
                    (k) =>
                      k === "top_long_short_position_ratio" ||
                      k === "top_long_short_account_ratio" ||
                      k === "global_long_short_ratio" ||
                      k === "taker_buy_volume" ||
                      k === "taker_sell_volume",
                  ),
                  {
                    sinceTs: tsAvailable - 15 * 60_000,
                    untilTs: tsAvailable,
                  },
                );
                for (const item of recent) {
                  pushItem(item);
                }
              }
            } catch {
              // Keep polling loop resilient on transient HTTP failures
            }

            if (signal?.aborted) break;
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, this.derivPollIntervalMs);
              signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            });
          }
        })(),
      );
    }

    if (tasks.length === 0) {
      return;
    }

    const onAbort = () => {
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
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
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
    options: HistoricalQueryOptions = {},
  ): Promise<readonly LiquidationRecord[]> {
    if (instrument.contractType !== "perpetual") {
      return [];
    }
    const instId = toOkxInstId(instrument);
    const uly = toOkxUnderlying(instrument);
    const data = await this.fetchOkxJson(
      `/api/v5/public/liquidation-orders?instType=SWAP&uly=${encodeURIComponent(uly)}&state=filled`,
    );
    const tsAvailable = this.now();
    const zeroStr = assertDecimalStr("0");
    const records: LiquidationRecord[] = [];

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

        const side = mapLiquidationPositionSide(detail.posSide, detail.side);
        if (!side) continue;

        let price: DecimalStr;
        let qty: DecimalStr;
        let rawSzNorm: DecimalStr;
        try {
          price = alignPriceToTick(detail.bkPx, instrument.priceTick);
          rawSzNorm = normalizeExchangeDecimal(detail.sz);
          const baseQty =
            instrument.contractSize !== undefined
              ? multiplyExchangeDecimal(detail.sz, instrument.contractSize)
              : rawSzNorm;
          qty = alignQtyToStep(baseQty, instrument.qtyStep);
        } catch {
          continue;
        }
        if (cmpDec(price, zeroStr) <= 0 || cmpDec(qty, zeroStr) <= 0) {
          continue;
        }

        const notional = computeLiquidationNotional(price, qty, instrument);
        const posLabel = detail.posSide?.trim().toLowerCase() || side;
        const eventId = `okx:${instId}:${tsEvent}:${posLabel}:${price}:${rawSzNorm}`;
        records.push(
          LiquidationRecordSchema.parse({
            instrumentId: instrument.instrumentId,
            tsEvent,
            tsAvailable,
            side,
            price,
            qty,
            notional,
            source: "rest",
            eventId,
          }),
        );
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
  ): AsyncIterable<LiquidationRecord> {
    if (instrument.contractType !== "perpetual") {
      return;
    }
    const seen = new BoundedDedupSet(2_000);
    const ws = this.resolveMicrostructureWs();

    if (ws?.watchLiquidations) {
      while (!signal?.aborted) {
        const entries = await ws.watchLiquidations(instrument.symbol);
        if (signal?.aborted) break;
        const tsAvailable = this.now();
        for (const entry of entries) {
          const rec = normalizeRawLiquidationEntry({
            instrument,
            entry,
            tsAvailable,
            source: "ws",
            convertContractSize: true,
          });
          if (!rec) continue;
          if (seen.add(liquidationDedupKey(rec))) {
            yield rec;
            if (signal?.aborted) return;
          }
        }
      }
      return;
    }

    while (!signal?.aborted) {
      const batch = await this.fetchRecentLiquidations(instrument, { limit: 100 });
      if (signal?.aborted) break;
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
    return extractOrderBookSummary({
      instrument,
      bids: row.bids ?? [],
      asks: row.asks ?? [],
      tsEvent,
      tsAvailable,
      convertContractSize: true,
    });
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
      watchOrderBook: ws?.watchOrderBook
        ? (symbol, limit) => ws.watchOrderBook!(symbol, limit)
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

    const swapCount = await parseOkxInstruments("SWAP").catch(() => 0);
    const spotCount = await parseOkxInstruments("SPOT").catch(() => 0);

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
    await this.wsClient?.close?.();
    await this.restClient?.close?.();
  }
}

export function normalizeOkxBarForTest(
  instrument: Instrument,
  timeframe: Timeframe,
  tuple: RawOhlcvTuple,
  tsAvailable: number,
  isClosed: boolean,
): BarRecord {
  return normalizeOkxOhlcvRow(instrument, timeframe, tuple, tsAvailable, isClosed);
}

export { toOkxInstId, toOkxRubikPeriod };
