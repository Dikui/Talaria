import type { DecimalStr, LeverageBracket, TradeDirection } from "@talaria/types";
import { dec, fmtDec, ZERO_DEC } from "./decimal-math.js";

export function findLeverageBracket(
  brackets: readonly LeverageBracket[],
  notional: DecimalStr,
): LeverageBracket {
  if (brackets.length === 0) {
    throw new Error("Leverage bracket list cannot be empty");
  }
  const notionalDec = dec(notional);
  let selected = brackets[brackets.length - 1]!;
  for (const bracket of brackets) {
    const floor = dec(bracket.notionalFloor);
    const cap = dec(bracket.notionalCap);
    if (notionalDec.gte(floor) && notionalDec.lte(cap)) {
      selected = bracket;
      break;
    }
  }
  return selected;
}

export function calculateMaintenanceMargin(
  brackets: readonly LeverageBracket[],
  notional: DecimalStr,
): DecimalStr {
  const n = dec(notional);
  if (n.lte("0")) {
    return ZERO_DEC;
  }
  const bracket = findLeverageBracket(brackets, notional);
  const mm = n.times(dec(bracket.maintMarginRatio)).minus(dec(bracket.cum));
  return mm.gt("0") ? fmtDec(mm) : ZERO_DEC;
}

export function calculateUnrealizedPnl(params: {
  readonly direction: TradeDirection;
  readonly entryAvgPrice: DecimalStr;
  readonly currentQty: DecimalStr;
  readonly markPrice: DecimalStr;
}): DecimalStr {
  const qty = dec(params.currentQty);
  if (qty.lte("0")) {
    return ZERO_DEC;
  }
  const entry = dec(params.entryAvgPrice);
  const mark = dec(params.markPrice);
  const diff = params.direction === "long" ? mark.minus(entry) : entry.minus(mark);
  return fmtDec(diff.times(qty));
}

export function calculateIsolatedLiquidationPrice(params: {
  readonly direction: TradeDirection;
  readonly entryPrice: DecimalStr;
  readonly qty: DecimalStr;
  readonly lockedMargin: DecimalStr;
  readonly brackets: readonly LeverageBracket[];
  readonly liquidationFeeRate: DecimalStr;
}): DecimalStr {
  const qty = dec(params.qty);
  if (qty.lte("0")) {
    return ZERO_DEC;
  }
  const entry = dec(params.entryPrice);
  const locked = dec(params.lockedMargin);
  const notional = fmtDec(entry.times(qty));
  const bracket = findLeverageBracket(params.brackets, notional);
  const mmr = dec(bracket.maintMarginRatio);
  const cum = dec(bracket.cum);
  const liqFee = dec(params.liquidationFeeRate);

  if (params.direction === "long") {
    const denom = qty.times(dec("1").minus(mmr).minus(liqFee));
    if (denom.lte("0")) {
      return ZERO_DEC;
    }
    const raw = entry.times(qty).minus(locked).minus(cum).dividedBy(denom);
    return raw.gt("0") ? fmtDec(raw) : ZERO_DEC;
  }

  const denom = qty.times(dec("1").plus(mmr).plus(liqFee));
  const raw = entry.times(qty).plus(locked).plus(cum).dividedBy(denom);
  return raw.gt("0") ? fmtDec(raw) : ZERO_DEC;
}

export function shouldTriggerIsolatedLiquidation(params: {
  readonly direction: TradeDirection;
  readonly markPrice: DecimalStr;
  readonly liquidationPrice: DecimalStr;
}): boolean {
  const mark = dec(params.markPrice);
  const liq = dec(params.liquidationPrice);
  if (params.direction === "long") {
    return liq.gt("0") && mark.lte(liq);
  }
  return liq.gt("0") && mark.gte(liq);
}

export function calculateCrossMarginRatio(params: {
  readonly totalEquity: DecimalStr;
  readonly positions: readonly {
    readonly notional: DecimalStr;
    readonly brackets: readonly LeverageBracket[];
    readonly liquidationFeeRate: DecimalStr;
  }[];
}): DecimalStr {
  if (params.positions.length === 0) {
    return ZERO_DEC;
  }
  const equity = dec(params.totalEquity);
  let totalMaint = dec("0");
  for (const pos of params.positions) {
    const mm = dec(calculateMaintenanceMargin(pos.brackets, pos.notional));
    const liqFee = dec(pos.notional).times(dec(pos.liquidationFeeRate));
    totalMaint = totalMaint.plus(mm).plus(liqFee);
  }
  if (equity.lte("0")) {
    return dec("999").gt(totalMaint) ? fmtDec(dec("999")) : fmtDec(totalMaint);
  }
  return fmtDec(totalMaint.dividedBy(equity));
}
