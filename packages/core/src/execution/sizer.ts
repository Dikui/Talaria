import type {
  DecimalStr,
  Instrument,
  SizingDecision,
  SizingPreviewRequest,
  SubAccountConfig,
} from "@talaria/types";
import { assertDecimalStr } from "@talaria/types";
import {
  bpsToRate,
  dec,
  fmtDec,
  intDec,
  pctToRate,
  resolveExecutionInstrumentSpec,
  roundDownToStep,
  ZERO_DEC,
} from "./decimal-math.js";
import {
  calculateIsolatedLiquidationPrice,
  findLeverageBracket,
  resolveMaxSafeIsolatedLeverage,
} from "./leverage-math.js";

export interface PreviewSizingInput {
  readonly request: SizingPreviewRequest;
  readonly instrument: Instrument;
  readonly accountEquity: DecimalStr;
  readonly subAccount: SubAccountConfig;
  readonly currentOpenNotional?: DecimalStr;
  /** Current mark price; auto leverage measures the liquidation buffer against max(entry, mark). */
  readonly referenceMarkPrice?: DecimalStr;
}

export function previewSizing(input: PreviewSizingInput): SizingDecision {
  const { request, instrument, accountEquity, subAccount } = input;
  const equityDec = dec(accountEquity);
  if (equityDec.lte("0")) {
    throw new RangeError(`Account equity must be positive, got ${accountEquity}`);
  }
  const entry = dec(request.entryPrice);
  const stop = dec(request.stopLossPrice);
  if (entry.lte("0") || stop.lte("0")) {
    throw new RangeError("entryPrice and stopLossPrice must be positive");
  }
  if (request.direction === "long" && stop.gte(entry)) {
    throw new RangeError("Long position requires stopLossPrice < entryPrice");
  }
  if (request.direction === "short" && stop.lte(entry)) {
    throw new RangeError("Short position requires stopLossPrice > entryPrice");
  }

  const spec = resolveExecutionInstrumentSpec(instrument);

  let volDownshift = dec("1");
  if (
    request.volatilityPercentile !== undefined &&
    dec(request.volatilityPercentile).gte(dec(subAccount.highVolPercentileThreshold))
  ) {
    volDownshift = dec(subAccount.highVolRiskScale);
  }

  let probeRatio = dec("1");
  if (request.probeRatio !== undefined) {
    const pr = dec(request.probeRatio);
    if (pr.lte("0") || pr.gt("1")) {
      throw new RangeError(`probeRatio must be in (0, 1], got ${request.probeRatio}`);
    }
    probeRatio = pr;
  }

  const baseRUnitPct = dec(request.rUnitPct ?? subAccount.defaultRUnitPct);
  const rUnitPctEffective = baseRUnitPct.times(volDownshift);

  const entryFeeRate = request.makerEntry
    ? dec(spec.defaultMakerFeeRate)
    : dec(spec.defaultTakerFeeRate);
  const exitFeeRate = dec(spec.defaultTakerFeeRate);
  const slippageRate = bpsToRate(request.slippageBps ?? assertDecimalStr("5"));

  const stopDistance = entry.minus(stop).abs();
  const unitEntryFriction = entry.times(entryFeeRate.plus(slippageRate));
  const unitExitFriction = stop.times(exitFeeRate.plus(slippageRate));
  const riskPerUnit = stopDistance.plus(unitEntryFriction).plus(unitExitFriction);

  let rawQty = dec("0");
  if (request.sizingMode === "r_unit") {
    const targetRiskBudget = equityDec
      .times(rUnitPctEffective.dividedBy(dec("100")))
      .times(probeRatio);
    rawQty = targetRiskBudget.dividedBy(riskPerUnit);
  } else if (request.sizingMode === "fixed_notional") {
    const fixedNotional = dec(request.fixedNotional ?? "0");
    if (fixedNotional.lte("0")) {
      throw new RangeError("fixed_notional mode requires positive fixedNotional");
    }
    rawQty = fixedNotional.times(probeRatio).dividedBy(entry);
  } else {
    const fixedQty = dec(request.fixedQty ?? "0");
    if (fixedQty.lte("0")) {
      throw new RangeError("fixed_qty mode requires positive fixedQty");
    }
    rawQty = fixedQty.times(probeRatio);
  }

  const maxCompositeLev = dec(subAccount.maxCompositeLeverage).times(volDownshift);
  const maxTotalNotional = equityDec.times(maxCompositeLev);
  const currentNotional = dec(input.currentOpenNotional ?? ZERO_DEC);
  const remainingNotionalCap = maxTotalNotional.minus(currentNotional);
  const clampedByLeverageRedline =
    remainingNotionalCap.lte("0") || rawQty.times(entry).gt(remainingNotionalCap);
  if (remainingNotionalCap.lte("0")) {
    rawQty = dec("0");
  } else if (rawQty.times(entry).gt(remainingNotionalCap)) {
    rawQty = remainingNotionalCap.dividedBy(entry);
  }

  const maxSpecQty = dec(spec.maxQty);
  if (rawQty.gt(maxSpecQty)) {
    rawQty = maxSpecQty;
  }

  const qty = rawQty.gt("0") ? roundDownToStep(rawQty, instrument.qtyStep) : ZERO_DEC;
  const qtyDec = dec(qty);
  const notionalDec = qtyDec.times(entry);

  // Order leverage: explicit (manual) or derived from the stop distance (auto). Either way it is
  // capped by the sub-account, the instrument, and the venue bracket for this notional.
  const bracketCap = qtyDec.gt("0")
    ? findLeverageBracket(spec.leverageBrackets, fmtDec(notionalDec)).initialLeverage
    : spec.maxLeverage;
  const leverageCap = Math.max(1, Math.min(subAccount.maxLeverage, spec.maxLeverage, bracketCap));
  const leverageMode: "auto" | "manual" = request.leverage === undefined ? "auto" : "manual";
  const appliedLeverage =
    request.leverage !== undefined
      ? Math.max(1, Math.min(request.leverage, leverageCap))
      : resolveMaxSafeIsolatedLeverage({
          direction: request.direction,
          entryPrice: fmtDec(entry),
          stopLossPrice: fmtDec(stop),
          qty,
          brackets: spec.leverageBrackets,
          liquidationFeeRate: spec.liquidationFeeRate,
          leverageCap,
          liqSafetyBufferPct: subAccount.liqSafetyBufferPct,
          ...(input.referenceMarkPrice !== undefined
            ? { referencePrice: input.referenceMarkPrice }
            : {}),
        });
  const initialMarginDec = notionalDec.dividedBy(intDec(appliedLeverage)).toDecimalPlaces(12);
  const slippageBufferDec = notionalDec.times(slippageRate).plus(
    qtyDec.times(stop).times(slippageRate),
  );
  const feeReserveDec = notionalDec
    .times(entryFeeRate)
    .plus(qtyDec.times(stop).times(exitFeeRate))
    .plus(slippageBufferDec);
  const riskAmountDec = qtyDec.times(riskPerUnit);
  const estimatedLevDec = notionalDec.gt("0")
    ? notionalDec.dividedBy(equityDec)
    : dec("0");

  const estLiqPrice = qtyDec.gt("0")
    ? calculateIsolatedLiquidationPrice({
        direction: request.direction,
        entryPrice: request.entryPrice,
        qty,
        lockedMargin: fmtDec(initialMarginDec),
        brackets: spec.leverageBrackets,
        liquidationFeeRate: spec.liquidationFeeRate,
      })
    : ZERO_DEC;

  const liqDistPct =
    qtyDec.gt("0") && dec(estLiqPrice).gt("0")
      ? stop.minus(dec(estLiqPrice)).abs().dividedBy(entry).times(dec("100"))
      : dec("100");

  let grossRR: DecimalStr | undefined;
  let netRR: DecimalStr | undefined;
  if (request.takeProfitPrice !== undefined) {
    const tp = dec(request.takeProfitPrice);
    const rewardPerUnit =
      request.direction === "long" ? tp.minus(entry) : entry.minus(tp);
    if (stopDistance.gt("0") && rewardPerUnit.gt("0")) {
      grossRR = fmtDec(rewardPerUnit.dividedBy(stopDistance));
      const tpExitFriction = tp.times(exitFeeRate.plus(slippageRate));
      const netRewardPerUnit = rewardPerUnit.minus(unitEntryFriction).minus(tpExitFriction);
      netRR = fmtDec(
        netRewardPerUnit.gt("0")
          ? netRewardPerUnit.dividedBy(riskPerUnit)
          : dec("0"),
      );
    } else {
      grossRR = ZERO_DEC;
      netRR = ZERO_DEC;
    }
  }

  return {
    instrumentId: instrument.instrumentId,
    direction: request.direction,
    sizingMode: request.sizingMode,
    entryPrice: fmtDec(entry),
    stopLossPrice: fmtDec(stop),
    qty,
    notional: fmtDec(notionalDec),
    initialMargin: fmtDec(initialMarginDec),
    feeReserve: fmtDec(feeReserveDec),
    slippageBuffer: fmtDec(slippageBufferDec),
    riskAmount: fmtDec(riskAmountDec),
    rUnitPctEffective: fmtDec(rUnitPctEffective),
    volatilityDownshiftFactor: fmtDec(volDownshift),
    probeRatioApplied: fmtDec(probeRatio),
    estimatedLeverage: fmtDec(estimatedLevDec),
    appliedLeverage,
    leverageMode,
    estimatedLiquidationPrice: estLiqPrice,
    liquidationSafetyDistancePct: fmtDec(liqDistPct),
    ...(grossRR !== undefined ? { grossRR } : {}),
    ...(netRR !== undefined ? { netRR } : {}),
    clampedByLeverageRedline,
  };
}
