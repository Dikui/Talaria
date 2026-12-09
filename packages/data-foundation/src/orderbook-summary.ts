import { Decimal } from "decimal.js";
import {
  OrderBookSummaryRecordSchema,
  assertDecimalStr,
  normalizeDecimalStr,
  roundToTick,
  type DecimalStr,
  type HealthReporter,
  type Instrument,
  type OrderBookSummaryRecord,
} from "@talaria/types";
import {
  alignPriceToTick,
  alignQtyToStep,
  barQuoteScale,
  multiplyExchangeDecimal,
  normalizeExchangeDecimal,
} from "./decimal-normalize.js";
import { extractVenueFromInstrumentId } from "./health-probes.js";

const SafeDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const ZERO_DEC = new SafeDecimal("0");
const TWO_DEC = new SafeDecimal("2");
const HUNDRED_DEC = new SafeDecimal("100");
const TEN_THOUSAND_DEC = new SafeDecimal("10000");
const BAND_05_BID_FACTOR = new SafeDecimal("0.995");
const BAND_05_ASK_FACTOR = new SafeDecimal("1.005");
const BAND_20_BID_FACTOR = new SafeDecimal("0.98");
const BAND_20_ASK_FACTOR = new SafeDecimal("1.02");
const DEFAULT_WALL_BAND_PCT = assertDecimalStr("0.05");

interface ParsedBookLevel {
  readonly price: InstanceType<typeof SafeDecimal>;
  readonly qty: InstanceType<typeof SafeDecimal>;
}

interface WallBucket {
  qty: InstanceType<typeof SafeDecimal>;
  notional: InstanceType<typeof SafeDecimal>;
}

function toCanonicalDecimalStr(value: InstanceType<typeof SafeDecimal>): DecimalStr {
  if (value.isZero()) {
    return assertDecimalStr("0");
  }
  return normalizeDecimalStr(assertDecimalStr(value.toFixed()));
}

function parseBookSide(
  rawLevels: readonly (readonly [unknown, unknown])[],
  instrument: Instrument,
  convertContractSize: boolean,
  descending: boolean,
): ParsedBookLevel[] {
  const shouldConvert =
    convertContractSize &&
    instrument.contractType === "perpetual" &&
    instrument.contractSize !== undefined;
  const levels: ParsedBookLevel[] = [];

  for (const entry of rawLevels) {
    if (!Array.isArray(entry) || entry.length < 2) {
      continue;
    }
    let price: InstanceType<typeof SafeDecimal>;
    let qty: InstanceType<typeof SafeDecimal>;
    try {
      const rawPriceStr = normalizeExchangeDecimal(entry[0]);
      const rawQtyStr = normalizeExchangeDecimal(entry[1]);
      if (new SafeDecimal(rawPriceStr).lte(ZERO_DEC) || new SafeDecimal(rawQtyStr).lte(ZERO_DEC)) {
        continue;
      }
      const alignedPrice = alignPriceToTick(rawPriceStr, instrument.priceTick);
      const convertedQty = shouldConvert
        ? multiplyExchangeDecimal(rawQtyStr, instrument.contractSize!)
        : rawQtyStr;
      const alignedQty = alignQtyToStep(convertedQty, instrument.qtyStep);
      price = new SafeDecimal(alignedPrice);
      qty = new SafeDecimal(alignedQty);
    } catch {
      continue;
    }

    if (price.lte(ZERO_DEC) || qty.lte(ZERO_DEC)) {
      continue;
    }
    levels.push({ price, qty });
  }

  levels.sort((a, b) =>
    descending ? b.price.comparedTo(a.price) : a.price.comparedTo(b.price),
  );
  return levels;
}

function sumBandNotional(
  levels: readonly ParsedBookLevel[],
  inBand: (price: InstanceType<typeof SafeDecimal>) => boolean,
  quoteScale: number,
): InstanceType<typeof SafeDecimal> {
  let total = ZERO_DEC;
  for (const level of levels) {
    if (inBand(level.price)) {
      total = total.plus(level.price.times(level.qty));
    }
  }
  return total.toDecimalPlaces(quoteScale, Decimal.ROUND_HALF_UP);
}

function computeObi(
  bidDepth: InstanceType<typeof SafeDecimal>,
  askDepth: InstanceType<typeof SafeDecimal>,
): DecimalStr {
  const denom = bidDepth.plus(askDepth);
  if (denom.isZero()) {
    return assertDecimalStr("0");
  }
  const obi = bidDepth
    .minus(askDepth)
    .dividedBy(denom)
    .toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
  return toCanonicalDecimalStr(obi);
}

function selectWallForSide(params: {
  readonly levels: readonly ParsedBookLevel[];
  readonly inWallRange: (price: InstanceType<typeof SafeDecimal>) => boolean;
  readonly bandStep: InstanceType<typeof SafeDecimal>;
  readonly mid: InstanceType<typeof SafeDecimal>;
  readonly priceTick: DecimalStr;
  readonly fallbackPrice: InstanceType<typeof SafeDecimal>;
  readonly quoteScale: number;
}): { readonly wallPrice: DecimalStr; readonly wallNotional: DecimalStr } {
  const buckets = new Map<string, WallBucket>();

  for (const level of params.levels) {
    if (!params.inWallRange(level.price)) {
      continue;
    }
    const bucketIdx = level.price.dividedToIntegerBy(params.bandStep);
    const key = bucketIdx.toFixed();
    const levelNotional = level.price.times(level.qty);
    const existing = buckets.get(key);
    if (existing) {
      existing.qty = existing.qty.plus(level.qty);
      existing.notional = existing.notional.plus(levelNotional);
    } else {
      buckets.set(key, {
        qty: level.qty,
        notional: levelNotional,
      });
    }
  }

  if (buckets.size === 0) {
    return {
      wallPrice: toCanonicalDecimalStr(params.fallbackPrice),
      wallNotional: assertDecimalStr("0"),
    };
  }

  let bestBucket: WallBucket | null = null;
  let bestDistance = ZERO_DEC;

  for (const bucket of buckets.values()) {
    const vwap = bucket.notional.dividedBy(bucket.qty);
    const distance = vwap.minus(params.mid).abs();
    if (!bestBucket) {
      bestBucket = bucket;
      bestDistance = distance;
      continue;
    }
    const notionalCmp = bucket.notional.comparedTo(bestBucket.notional);
    if (notionalCmp > 0 || (notionalCmp === 0 && distance.lessThan(bestDistance))) {
      bestBucket = bucket;
      bestDistance = distance;
    }
  }

  const chosen = bestBucket!;
  const rawVwap = toCanonicalDecimalStr(chosen.notional.dividedBy(chosen.qty));
  const alignedWallPrice = roundToTick(rawVwap, params.priceTick, "nearest");
  const roundedNotional = chosen.notional.toDecimalPlaces(
    params.quoteScale,
    Decimal.ROUND_HALF_UP,
  );
  return {
    wallPrice: alignedWallPrice,
    wallNotional: toCanonicalDecimalStr(roundedNotional),
  };
}

export type OrderBookRejectionReason =
  | "empty_bids"
  | "empty_asks"
  | "empty_both"
  | "crossed_book";

export interface OrderBookRejectionDetail {
  readonly reason: OrderBookRejectionReason;
  readonly instrumentId: string;
  readonly tsEvent: number;
  readonly tsAvailable: number;
  readonly bestBid?: DecimalStr;
  readonly bestAsk?: DecimalStr;
  readonly message: string;
}

export type OrderBookSummaryResult =
  | { readonly ok: true; readonly summary: OrderBookSummaryRecord }
  | { readonly ok: false; readonly rejection: OrderBookRejectionDetail };

export interface ExtractOrderBookSummaryParams {
  readonly instrument: Instrument;
  readonly bids: readonly (readonly [unknown, unknown])[];
  readonly asks: readonly (readonly [unknown, unknown])[];
  readonly tsEvent: number;
  readonly tsAvailable: number;
  readonly wallBandPct?: DecimalStr;
  readonly convertContractSize?: boolean;
  readonly revision?: number;
  readonly onReject?: (rejection: OrderBookRejectionDetail) => void;
  readonly health?: HealthReporter;
}

function emitOrderBookRejection(
  params: ExtractOrderBookSummaryParams,
  rejection: OrderBookRejectionDetail,
): OrderBookSummaryResult {
  params.onReject?.(rejection);
  if (params.health) {
    const venue =
      params.instrument.venue || extractVenueFromInstrumentId(params.instrument.instrumentId);
    params.health.reportAnomaly({
      code: "DATA_BOOK_CROSSED_OR_EMPTY",
      category: "data_integrity",
      severity: "error",
      sourceLayer: "data-foundation",
      ...(venue ? { venue } : {}),
      instrumentId: params.instrument.instrumentId,
      streamKey: `ob:${params.instrument.instrumentId}`,
      ts: params.tsAvailable,
      message: rejection.message,
      metadata: {
        reason: rejection.reason,
        tsEvent: rejection.tsEvent,
        tsAvailable: rejection.tsAvailable,
        ...(rejection.bestBid !== undefined ? { bestBid: rejection.bestBid } : {}),
        ...(rejection.bestAsk !== undefined ? { bestAsk: rejection.bestAsk } : {}),
      },
    });
  }
  return { ok: false, rejection };
}

/**
 * Deterministically extracts a compact BBO/depth/OBI/wall-bucketed `OrderBookSummaryRecord`
 * from raw L2 bid/ask levels using `decimal.js`, returning a structured rejection reason
 * (`DATA_BOOK_CROSSED_OR_EMPTY`) instead of silently dropping empty or crossed books.
 */
export function extractOrderBookSummaryWithReason(
  params: ExtractOrderBookSummaryParams,
): OrderBookSummaryResult {
  const { instrument, tsEvent, tsAvailable, convertContractSize = false, revision } = params;
  const wallBandPct = params.wallBandPct ?? DEFAULT_WALL_BAND_PCT;
  const wallBandPctDec = new SafeDecimal(assertDecimalStr(wallBandPct));
  if (wallBandPctDec.lte(ZERO_DEC)) {
    throw new RangeError(`wallBandPct must be positive, got: ${wallBandPct}`);
  }

  const bids = parseBookSide(params.bids, instrument, convertContractSize, true);
  const asks = parseBookSide(params.asks, instrument, convertContractSize, false);
  if (bids.length === 0 || asks.length === 0) {
    const reason: OrderBookRejectionReason =
      bids.length === 0 && asks.length === 0
        ? "empty_both"
        : bids.length === 0
          ? "empty_bids"
          : "empty_asks";
    return emitOrderBookRejection(params, {
      reason,
      instrumentId: instrument.instrumentId,
      tsEvent,
      tsAvailable,
      message: `Empty order book side (${reason}) for ${instrument.instrumentId}`,
    });
  }

  const bestBid = bids[0]!.price;
  const bestAsk = asks[0]!.price;
  if (bestAsk.lessThan(bestBid)) {
    const bestBidStr = toCanonicalDecimalStr(bestBid);
    const bestAskStr = toCanonicalDecimalStr(bestAsk);
    return emitOrderBookRejection(params, {
      reason: "crossed_book",
      instrumentId: instrument.instrumentId,
      tsEvent,
      tsAvailable,
      bestBid: bestBidStr,
      bestAsk: bestAskStr,
      message: `Crossed order book for ${instrument.instrumentId}: bestAsk (${bestAskStr}) < bestBid (${bestBidStr})`,
    });
  }

  const mid = bestBid.plus(bestAsk).dividedBy(TWO_DEC);
  const spreadBps = bestAsk
    .minus(bestBid)
    .dividedBy(mid)
    .times(TEN_THOUSAND_DEC)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

  const quoteScale = barQuoteScale(instrument);
  const minBid05 = mid.times(BAND_05_BID_FACTOR);
  const maxAsk05 = mid.times(BAND_05_ASK_FACTOR);
  const minBid20 = mid.times(BAND_20_BID_FACTOR);
  const maxAsk20 = mid.times(BAND_20_ASK_FACTOR);

  const bidDepth05 = sumBandNotional(bids, (p) => p.gte(minBid05), quoteScale);
  const askDepth05 = sumBandNotional(asks, (p) => p.lte(maxAsk05), quoteScale);
  const obi05Pct = computeObi(bidDepth05, askDepth05);

  const bidDepth20 = sumBandNotional(bids, (p) => p.gte(minBid20), quoteScale);
  const askDepth20 = sumBandNotional(asks, (p) => p.lte(maxAsk20), quoteScale);
  const obi20Pct = computeObi(bidDepth20, askDepth20);

  const priceTickDec = new SafeDecimal(instrument.priceTick);
  const rawBandStep = toCanonicalDecimalStr(mid.times(wallBandPctDec).dividedBy(HUNDRED_DEC));
  const roundedBandStep = new SafeDecimal(roundToTick(rawBandStep, instrument.priceTick, "nearest"));
  const bandStep = roundedBandStep.greaterThan(priceTickDec) ? roundedBandStep : priceTickDec;

  const bidWall = selectWallForSide({
    levels: bids,
    inWallRange: (p) => p.gte(minBid20) && p.lte(mid),
    bandStep,
    mid,
    priceTick: instrument.priceTick,
    fallbackPrice: bestBid,
    quoteScale,
  });

  const askWall = selectWallForSide({
    levels: asks,
    inWallRange: (p) => p.gte(mid) && p.lte(maxAsk20),
    bandStep,
    mid,
    priceTick: instrument.priceTick,
    fallbackPrice: bestAsk,
    quoteScale,
  });

  const summary = OrderBookSummaryRecordSchema.parse({
    instrumentId: instrument.instrumentId,
    tsEvent,
    tsAvailable,
    bestBid: toCanonicalDecimalStr(bestBid),
    bestAsk: toCanonicalDecimalStr(bestAsk),
    spreadBps: toCanonicalDecimalStr(spreadBps),
    bidDepth05Pct: toCanonicalDecimalStr(bidDepth05),
    askDepth05Pct: toCanonicalDecimalStr(askDepth05),
    obi05Pct,
    bidDepth20Pct: toCanonicalDecimalStr(bidDepth20),
    askDepth20Pct: toCanonicalDecimalStr(askDepth20),
    obi20Pct,
    wallBandPct: normalizeDecimalStr(wallBandPct),
    bidWallPrice: bidWall.wallPrice,
    bidWallNotional: bidWall.wallNotional,
    askWallPrice: askWall.wallPrice,
    askWallNotional: askWall.wallNotional,
    ...(revision !== undefined ? { revision } : {}),
  });
  return { ok: true, summary };
}

/**
 * Deterministically extracts a compact BBO/depth/OBI/wall-bucketed `OrderBookSummaryRecord`
 * from raw L2 bid/ask levels using `decimal.js` without any native IEEE-754 arithmetic.
 */
export function extractOrderBookSummary(
  params: ExtractOrderBookSummaryParams,
): OrderBookSummaryRecord | null {
  const res = extractOrderBookSummaryWithReason(params);
  return res.ok ? res.summary : null;
}
