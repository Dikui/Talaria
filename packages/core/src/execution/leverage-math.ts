import type { DecimalStr, LeverageBracket, TradeDirection } from "@talaria/types";
import { dec, fmtDec, intDec, ZERO_DEC } from "./decimal-math.js";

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
    const raw = entry.times(qty).minus(locked).minus(cum).dividedBy(denom).toDecimalPlaces(10);
    return raw.gt("0") ? fmtDec(raw) : ZERO_DEC;
  }

  const denom = qty.times(dec("1").plus(mmr).plus(liqFee));
  const raw = entry.times(qty).plus(locked).plus(cum).dividedBy(denom).toDecimalPlaces(10);
  return raw.gt("0") ? fmtDec(raw) : ZERO_DEC;
}

/**
 * Highest integer isolated-margin order leverage whose estimated liquidation price stays beyond the
 * stop loss by at least `liqSafetyBufferPct` (percent of the larger of entry / reference mark price).
 * Order leverage only decides how much margin is locked; account-level exposure is governed separately
 * by the composite leverage redline and R-unit sizing.
 */
export function resolveMaxSafeIsolatedLeverage(params: {
  readonly direction: TradeDirection;
  readonly entryPrice: DecimalStr;
  readonly stopLossPrice: DecimalStr;
  readonly qty: DecimalStr;
  readonly brackets: readonly LeverageBracket[];
  readonly liquidationFeeRate: DecimalStr;
  readonly leverageCap: number;
  readonly liqSafetyBufferPct: DecimalStr;
  readonly referencePrice?: DecimalStr;
}): number {
  const cap = Math.max(1, Math.floor(params.leverageCap));
  const qty = dec(params.qty);
  if (qty.lte("0")) {
    return cap;
  }
  const entry = dec(params.entryPrice);
  const stop = dec(params.stopLossPrice);
  const reference =
    params.referencePrice !== undefined && dec(params.referencePrice).gt(entry)
      ? dec(params.referencePrice)
      : entry;
  const buffer = dec(params.liqSafetyBufferPct);
  const notional = entry.times(qty);
  for (let leverage = cap; leverage >= 1; leverage -= 1) {
    const liq = dec(
      calculateIsolatedLiquidationPrice({
        direction: params.direction,
        entryPrice: params.entryPrice,
        qty: params.qty,
        lockedMargin: fmtDec(notional.dividedBy(intDec(leverage))),
        brackets: params.brackets,
        liquidationFeeRate: params.liquidationFeeRate,
      }),
    );
    if (liq.lte("0")) {
      return leverage;
    }
    const stopFirst = params.direction === "long" ? stop.gt(liq) : stop.lt(liq);
    if (!stopFirst) {
      continue;
    }
    const bufferPct = stop.minus(liq).abs().dividedBy(reference).times(dec("100"));
    if (bufferPct.gte(buffer)) {
      return leverage;
    }
  }
  return 1;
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
