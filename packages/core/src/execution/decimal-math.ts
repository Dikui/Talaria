import { Decimal } from "decimal.js";
import {
  assertDecimalStr,
  type DecimalStr,
  type Instrument,
  type LeverageBracket,
  type MarginMode,
  type PositionMode,
  type TradeDirection,
} from "@talaria/types";

export const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

export type FinDecimalValue = InstanceType<typeof FinDecimal>;

export const ZERO_DEC = assertDecimalStr("0");
export const ONE_DEC = assertDecimalStr("1");
export const TWO_DEC = assertDecimalStr("2");
export const HUNDRED_DEC = assertDecimalStr("100");
export const BPS_DIVISOR_DEC = assertDecimalStr("10000");

export function dec(value: DecimalStr | string | FinDecimalValue): FinDecimalValue {
  if (value instanceof FinDecimal) {
    return value;
  }
  if (typeof value === "string") {
    assertDecimalStr(value);
    return new FinDecimal(value);
  }
  throw new TypeError(`Expected DecimalStr, received ${typeof value}`);
}

export function intDec(value: number): FinDecimalValue {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`Expected safe integer for intDec, got ${value}`);
  }
  return new FinDecimal(String(value));
}

export function fmtDec(value: FinDecimalValue): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite decimal calculation result: ${value.toString()}`);
  }
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

const EXCHANGE_DECIMAL_PATTERN = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function normalizeApiDecimalStr(raw: unknown, fallback: DecimalStr = ZERO_DEC): DecimalStr {
  if (raw === undefined || raw === null) {
    return fallback;
  }
  const str = typeof raw === "string" ? raw.trim() : String(raw).trim();
  if (str.length === 0 || !EXCHANGE_DECIMAL_PATTERN.test(str)) {
    throw new TypeError(`Invalid exchange decimal value: ${str}`);
  }
  return fmtDec(new FinDecimal(str));
}

export function clampDec(
  value: FinDecimalValue,
  minVal: FinDecimalValue,
  maxVal: FinDecimalValue,
): FinDecimalValue {
  if (value.lt(minVal)) return minVal;
  if (value.gt(maxVal)) return maxVal;
  return value;
}

export function roundDownToStep(value: FinDecimalValue, step: DecimalStr): DecimalStr {
  const stepDec = dec(step);
  if (stepDec.lte("0")) {
    throw new RangeError(`Step must be positive, got ${step}`);
  }
  const steps = value.dividedBy(stepDec).toDecimalPlaces(0, Decimal.ROUND_FLOOR);
  return fmtDec(steps.times(stepDec));
}

export function roundPriceToTick(
  value: FinDecimalValue,
  priceTick: DecimalStr,
  mode: "nearest" | "floor" | "ceil" = "nearest",
): DecimalStr {
  const tickDec = dec(priceTick);
  if (tickDec.lte("0")) {
    throw new RangeError(`priceTick must be positive, got ${priceTick}`);
  }
  const rounding =
    mode === "floor"
      ? Decimal.ROUND_FLOOR
      : mode === "ceil"
        ? Decimal.ROUND_CEIL
        : Decimal.ROUND_HALF_UP;
  const steps = value.dividedBy(tickDec).toDecimalPlaces(0, rounding);
  return fmtDec(steps.times(tickDec));
}

export function bpsToRate(bps: DecimalStr): FinDecimalValue {
  return dec(bps).dividedBy(dec(BPS_DIVISOR_DEC));
}

export function pctToRate(pct: DecimalStr): FinDecimalValue {
  return dec(pct).dividedBy(dec(HUNDRED_DEC));
}

export function directionSign(direction: TradeDirection): FinDecimalValue {
  return direction === "long" ? dec(ONE_DEC) : dec("-1");
}

export interface CoreResolvedInstrumentSpec {
  readonly minQty: DecimalStr;
  readonly maxQty: DecimalStr;
  readonly minNotional: DecimalStr;
  readonly maxLeverage: number;
  readonly leverageBrackets: readonly LeverageBracket[];
  readonly defaultMakerFeeRate: DecimalStr;
  readonly defaultTakerFeeRate: DecimalStr;
  readonly liquidationFeeRate: DecimalStr;
  readonly supportedPositionModes: readonly PositionMode[];
  readonly supportedMarginModes: readonly MarginMode[];
}

const DEFAULT_CORE_BINANCE_BRACKETS: readonly LeverageBracket[] = [
  {
    bracket: 1,
    initialLeverage: 125,
    notionalFloor: assertDecimalStr("0"),
    notionalCap: assertDecimalStr("50000"),
    maintMarginRatio: assertDecimalStr("0.004"),
    cum: assertDecimalStr("0"),
  },
  {
    bracket: 2,
    initialLeverage: 100,
    notionalFloor: assertDecimalStr("50000"),
    notionalCap: assertDecimalStr("250000"),
    maintMarginRatio: assertDecimalStr("0.005"),
    cum: assertDecimalStr("50"),
  },
  {
    bracket: 3,
    initialLeverage: 50,
    notionalFloor: assertDecimalStr("250000"),
    notionalCap: assertDecimalStr("1000000"),
    maintMarginRatio: assertDecimalStr("0.01"),
    cum: assertDecimalStr("1300"),
  },
  {
    bracket: 4,
    initialLeverage: 20,
    notionalFloor: assertDecimalStr("1000000"),
    notionalCap: assertDecimalStr("5000000"),
    maintMarginRatio: assertDecimalStr("0.025"),
    cum: assertDecimalStr("16300"),
  },
];

const DEFAULT_CORE_OKX_BRACKETS: readonly LeverageBracket[] = [
  {
    bracket: 1,
    initialLeverage: 100,
    notionalFloor: assertDecimalStr("0"),
    notionalCap: assertDecimalStr("100000"),
    maintMarginRatio: assertDecimalStr("0.005"),
    cum: assertDecimalStr("0"),
  },
  {
    bracket: 2,
    initialLeverage: 50,
    notionalFloor: assertDecimalStr("100000"),
    notionalCap: assertDecimalStr("1000000"),
    maintMarginRatio: assertDecimalStr("0.01"),
    cum: assertDecimalStr("500"),
  },
  {
    bracket: 3,
    initialLeverage: 20,
    notionalFloor: assertDecimalStr("1000000"),
    notionalCap: assertDecimalStr("5000000"),
    maintMarginRatio: assertDecimalStr("0.025"),
    cum: assertDecimalStr("15500"),
  },
];

export function resolveExecutionInstrumentSpec(
  instrument: Instrument,
): CoreResolvedInstrumentSpec {
  const isSpot = instrument.contractType === "spot" || instrument.contractType === "equity";
  const defaultBrackets =
    instrument.venue === "okx" ? DEFAULT_CORE_OKX_BRACKETS : DEFAULT_CORE_BINANCE_BRACKETS;
  return {
    minQty: instrument.minQty ?? instrument.qtyStep,
    maxQty: instrument.maxQty ?? assertDecimalStr("1000000"),
    minNotional: instrument.minNotional ?? assertDecimalStr(instrument.venue === "okx" ? "1" : "5"),
    maxLeverage: instrument.maxLeverage ?? (isSpot ? 1 : instrument.venue === "okx" ? 100 : 125),
    leverageBrackets:
      instrument.leverageBrackets && instrument.leverageBrackets.length > 0
        ? instrument.leverageBrackets
        : isSpot
          ? [
              {
                bracket: 1,
                initialLeverage: 1,
                notionalFloor: assertDecimalStr("0"),
                notionalCap: assertDecimalStr("100000000"),
                maintMarginRatio: assertDecimalStr("0"),
                cum: assertDecimalStr("0"),
              },
            ]
          : defaultBrackets,
    defaultMakerFeeRate:
      instrument.defaultMakerFeeRate ?? assertDecimalStr(isSpot ? "0.001" : "0.0002"),
    defaultTakerFeeRate:
      instrument.defaultTakerFeeRate ?? assertDecimalStr(isSpot ? "0.001" : "0.0005"),
    liquidationFeeRate:
      instrument.liquidationFeeRate ?? assertDecimalStr(isSpot ? "0" : "0.005"),
    supportedPositionModes: instrument.supportedPositionModes ?? ["one_way"],
    supportedMarginModes:
      instrument.supportedMarginModes ?? (isSpot ? ["isolated"] : ["isolated", "cross"]),
  };
}
