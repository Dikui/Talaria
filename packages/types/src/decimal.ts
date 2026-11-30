import { Decimal } from "decimal.js";

/**
 * Branded decimal string type enforced across financial, price, quantity, and margin paths.
 * Never represented as native IEEE-754 JS `number`.
 */
export type DecimalStr = string & { readonly __brand: "DecimalStr" };

/**
 * Convenience alias matching architecture documentation (`DecimalStr` / `DecimalValue`).
 */
export type DecimalValue = DecimalStr;

export type TickRoundingMode = "nearest" | "down" | "up" | "floor" | "ceil";

const DECIMAL_STR_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const ROUNDING_MODE_MAP: Record<TickRoundingMode, Decimal.Rounding> = {
  nearest: Decimal.ROUND_HALF_UP,
  down: Decimal.ROUND_DOWN,
  up: Decimal.ROUND_UP,
  floor: Decimal.ROUND_FLOOR,
  ceil: Decimal.ROUND_CEIL,
};

function toFinDecimal(value: DecimalStr): InstanceType<typeof FinDecimal> {
  assertDecimalStr(value);
  return new FinDecimal(value);
}

function formatFinDecimal(value: InstanceType<typeof FinDecimal>): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite decimal computation result: ${value.toString()}`);
  }
  const normalized = value.isZero() ? "0" : value.toFixed();
  return normalized as DecimalStr;
}

/**
 * Validates and brands a plain decimal string (finite, base-10, no scientific notation,
 * no leading/trailing whitespace, no redundant leading integer zeros).
 */
export function assertDecimalStr(raw: unknown): DecimalStr {
  if (typeof raw !== "string" || !DECIMAL_STR_PATTERN.test(raw)) {
    throw new TypeError(`Invalid DecimalStr: ${String(raw)}`);
  }
  const parsed = new FinDecimal(raw);
  if (!parsed.isFinite()) {
    throw new RangeError(`Non-finite DecimalStr: ${raw}`);
  }
  return raw as DecimalStr;
}

/**
 * Normalizes a valid decimal string (e.g. "-0.00" -> "0", "1.50" -> "1.5").
 */
export function normalizeDecimalStr(raw: string): DecimalStr {
  return formatFinDecimal(toFinDecimal(assertDecimalStr(raw)));
}

export function addDec(a: DecimalStr, b: DecimalStr): DecimalStr {
  return formatFinDecimal(toFinDecimal(a).plus(toFinDecimal(b)));
}

export function subDec(a: DecimalStr, b: DecimalStr): DecimalStr {
  return formatFinDecimal(toFinDecimal(a).minus(toFinDecimal(b)));
}

export function mulDec(a: DecimalStr, b: DecimalStr): DecimalStr {
  return formatFinDecimal(toFinDecimal(a).times(toFinDecimal(b)));
}

export function divDec(a: DecimalStr, b: DecimalStr): DecimalStr {
  const divisor = toFinDecimal(b);
  if (divisor.isZero()) {
    throw new RangeError("Division by zero in divDec");
  }
  return formatFinDecimal(toFinDecimal(a).dividedBy(divisor));
}

export function cmpDec(a: DecimalStr, b: DecimalStr): -1 | 0 | 1 {
  const result = toFinDecimal(a).comparedTo(toFinDecimal(b));
  if (result < 0) return -1;
  if (result > 0) return 1;
  return 0;
}

export function absDec(a: DecimalStr): DecimalStr {
  return formatFinDecimal(toFinDecimal(a).abs());
}

function extremeDec(
  pickCandidate: (
    candidate: InstanceType<typeof FinDecimal>,
    current: InstanceType<typeof FinDecimal>,
  ) => boolean,
  first: DecimalStr,
  rest: readonly DecimalStr[],
): DecimalStr {
  let current = toFinDecimal(first);
  for (const item of rest) {
    const candidate = toFinDecimal(item);
    if (pickCandidate(candidate, current)) {
      current = candidate;
    }
  }
  return formatFinDecimal(current);
}

export function minDec(first: DecimalStr, ...rest: readonly DecimalStr[]): DecimalStr {
  return extremeDec((candidate, current) => candidate.lessThan(current), first, rest);
}

export function maxDec(first: DecimalStr, ...rest: readonly DecimalStr[]): DecimalStr {
  return extremeDec((candidate, current) => candidate.greaterThan(current), first, rest);
}

/**
 * Aligns a decimal value to a positive step/tick size using the requested rounding mode.
 */
export function roundToTick(
  value: DecimalStr,
  tickSize: DecimalStr,
  mode: TickRoundingMode = "nearest",
): DecimalStr {
  const decValue = toFinDecimal(value);
  const decTick = toFinDecimal(tickSize);
  if (decTick.lte(0)) {
    throw new RangeError(`tickSize must be positive, got: ${tickSize}`);
  }
  const rounding = ROUNDING_MODE_MAP[mode];
  const steps = decValue.dividedBy(decTick).toDecimalPlaces(0, rounding);
  return formatFinDecimal(steps.times(decTick));
}
