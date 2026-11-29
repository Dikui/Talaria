import { Decimal } from "decimal.js";
import { assertDecimalStr, type DecimalStr } from "@talaria/types";

export const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

export type FinDecimalInstance = InstanceType<typeof FinDecimal>;

export const ZERO_DECIMAL = assertDecimalStr("0");
export const HUNDRED_STR = "100";
export const TWO_STR = "2";

export function toFinDecimal(value: DecimalStr | string): FinDecimalInstance {
  return new FinDecimal(assertDecimalStr(value));
}

export function formatFinDecimal(value: FinDecimalInstance): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite decimal computation result: ${value.toString()}`);
  }
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

export function computeRatio(numerator: number, denominator: number): DecimalStr {
  if (denominator <= 0 || numerator <= 0) {
    return ZERO_DECIMAL;
  }
  return formatFinDecimal(new FinDecimal(String(numerator)).dividedBy(new FinDecimal(String(denominator))));
}

export function computeMean(values: readonly DecimalStr[]): DecimalStr {
  if (values.length === 0) {
    return ZERO_DECIMAL;
  }
  let total = new FinDecimal("0");
  for (const val of values) {
    total = total.plus(toFinDecimal(val));
  }
  return formatFinDecimal(total.dividedBy(new FinDecimal(String(values.length))));
}

export function computeMedian(values: readonly DecimalStr[]): DecimalStr {
  if (values.length === 0) {
    return ZERO_DECIMAL;
  }
  const sorted = values.map((v) => toFinDecimal(v)).sort((a, b) => a.comparedTo(b));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return formatFinDecimal(sorted[mid]!);
  }
  const sum = sorted[mid - 1]!.plus(sorted[mid]!);
  return formatFinDecimal(sum.dividedBy(TWO_STR));
}

export function computePctExcursion(
  favorableDelta: FinDecimalInstance,
  entryPrice: FinDecimalInstance,
): DecimalStr {
  if (entryPrice.lte("0") || favorableDelta.lte("0")) {
    return ZERO_DECIMAL;
  }
  return formatFinDecimal(favorableDelta.dividedBy(entryPrice).times(HUNDRED_STR));
}

export function interpolateLinePrice(
  startTs: number,
  startPrice: DecimalStr,
  endTs: number,
  endPrice: DecimalStr,
  targetTs: number,
  extendRight: boolean,
  priceScaleMode: "linear" | "log" = "linear",
): DecimalStr | null {
  if (targetTs < startTs) {
    return null;
  }
  if (!extendRight && targetTs > endTs) {
    return null;
  }
  if (endTs === startTs) {
    return targetTs === startTs || extendRight ? startPrice : null;
  }

  const pStart = toFinDecimal(startPrice);
  const pEnd = toFinDecimal(endPrice);
  const dx = new FinDecimal(String(endTs - startTs));
  const dt = new FinDecimal(String(targetTs - startTs));

  let price: FinDecimalInstance;
  if (priceScaleMode === "log" && pStart.gt("0") && pEnd.gt("0")) {
    const lnStart = pStart.ln();
    const lnEnd = pEnd.ln();
    price = lnStart.plus(lnEnd.minus(lnStart).times(dt).dividedBy(dx)).exp();
  } else {
    price = pStart.plus(pEnd.minus(pStart).times(dt).dividedBy(dx));
  }
  return formatFinDecimal(price);
}
