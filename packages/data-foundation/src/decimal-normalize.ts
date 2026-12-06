import { Decimal } from "decimal.js";
import {
  assertDecimalStr,
  normalizeDecimalStr,
  roundToTick,
  type DecimalStr,
  type DerivativeKind,
  type Instrument,
  type Timeframe,
} from "@talaria/types";

const SafeDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const TIMEFRAME_MS_MAP: Record<Timeframe, number> = {
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "2h": 7_200_000,
  "4h": 14_400_000,
  "6h": 21_600_000,
  "8h": 28_800_000,
  "12h": 43_200_000,
  "1d": 86_400_000,
  "3d": 259_200_000,
  "1w": 604_800_000,
  "1M": 2_592_000_000,
};

/**
 * Converts a raw exchange scalar (string or finite number, including scientific notation)
 * into a canonical base-10 DecimalStr without IEEE-754 coercion helpers.
 */
export function normalizeExchangeDecimal(raw: unknown): DecimalStr {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new RangeError(`Non-finite exchange numeric value: ${String(raw)}`);
    }
    const fixed = new SafeDecimal(raw.toString()).toFixed();
    return normalizeDecimalStr(assertDecimalStr(fixed));
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      throw new TypeError("Empty string cannot be converted to DecimalStr");
    }
    const parsed = new SafeDecimal(trimmed);
    if (!parsed.isFinite()) {
      throw new RangeError(`Non-finite exchange string value: ${raw}`);
    }
    return normalizeDecimalStr(assertDecimalStr(parsed.toFixed()));
  }
  throw new TypeError(`Unsupported exchange decimal value: ${typeof raw}`);
}

export function multiplyExchangeDecimal(raw: unknown, factor: DecimalStr): DecimalStr {
  const base = normalizeExchangeDecimal(raw);
  const res = new SafeDecimal(base).times(new SafeDecimal(factor));
  if (!res.isFinite()) {
    throw new RangeError(`Non-finite multiplied decimal: ${base} * ${factor}`);
  }
  return normalizeDecimalStr(assertDecimalStr(res.toFixed()));
}

export function divideExchangeDecimal(numerator: DecimalStr, denominator: DecimalStr): DecimalStr {
  const den = new SafeDecimal(denominator);
  if (den.isZero()) {
    throw new RangeError("Division by zero in divideExchangeDecimal");
  }
  const res = new SafeDecimal(numerator).dividedBy(den);
  return normalizeDecimalStr(assertDecimalStr(res.toFixed()));
}

export function subtractExchangeDecimal(a: DecimalStr, b: DecimalStr): DecimalStr {
  const res = new SafeDecimal(a).minus(new SafeDecimal(b));
  return normalizeDecimalStr(assertDecimalStr(res.toFixed()));
}

export function addExchangeDecimal(a: DecimalStr, b: DecimalStr): DecimalStr {
  const res = new SafeDecimal(a).plus(new SafeDecimal(b));
  return normalizeDecimalStr(assertDecimalStr(res.toFixed()));
}

export function alignPriceToTick(raw: unknown, priceTick: DecimalStr): DecimalStr {
  return roundToTick(normalizeExchangeDecimal(raw), priceTick, "nearest");
}

export function alignQtyToStep(raw: unknown, qtyStep: DecimalStr): DecimalStr {
  return roundToTick(normalizeExchangeDecimal(raw), qtyStep, "nearest");
}

export function bigintToSafeInt(value: unknown, label: string): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`Unsafe integer for ${label}: ${String(value)}`);
    }
    return value;
  }
  if (typeof value === "bigint") {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError(`Out-of-range bigint for ${label}: ${value.toString()}`);
    }
    return Number.parseInt(value.toString(), 10);
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isSafeInteger(parsed)) {
      throw new RangeError(`Unsafe integer string for ${label}: ${value}`);
    }
    return parsed;
  }
  throw new TypeError(`Invalid integer value for ${label}: ${String(value)}`);
}

export function timeframeToMs(timeframe: Timeframe): number {
  return TIMEFRAME_MS_MAP[timeframe];
}

/**
 * Computes the exact UTC bar close timestamp (exclusive upper bound of the candle).
 * Uses UTC calendar month boundaries for `"1M"` so 31-day months never close early.
 */
export function barCloseTs(tsOpen: number, timeframe: Timeframe): number {
  if (timeframe === "1M") {
    const d = new Date(tsOpen);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  return tsOpen + TIMEFRAME_MS_MAP[timeframe];
}

export function barQuoteScale(instrument: Instrument): number {
  return Math.min(6, Math.max(2, instrument.priceScale + instrument.qtyScale));
}

export const BAR_QUOTE_STORAGE_SCALE = 12;

export function barQuoteStorageScale(instrument: Instrument): number {
  return Math.max(BAR_QUOTE_STORAGE_SCALE, barQuoteScale(instrument));
}

/**
 * Aligns a DecimalStr to a fixed scale using ROUND_HALF_UP (matching DuckDB DECIMAL casts).
 */
export function alignDecimalToScale(value: DecimalStr, scale: number): DecimalStr {
  const rounded = new SafeDecimal(value).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  return normalizeDecimalStr(assertDecimalStr(rounded.isZero() ? "0" : rounded.toFixed()));
}

export function derivativeScaleForKind(instrument: Instrument, kind: DerivativeKind): number {
  switch (kind) {
    case "funding_rate":
    case "premium_index":
      return 8;
    case "mark_price":
    case "index_price":
      return Math.max(instrument.priceScale, 8);
    case "open_interest":
    case "taker_buy_volume":
    case "taker_sell_volume":
      return Math.max(instrument.qtyScale, 4);
    case "open_interest_value":
      return Math.max(barQuoteScale(instrument), 2);
    case "top_long_short_position_ratio":
    case "top_long_short_account_ratio":
    case "global_long_short_ratio":
      return 6;
  }
}

export function utcMonthKey(tsEvent: number): string {
  const date = new Date(tsEvent);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}
