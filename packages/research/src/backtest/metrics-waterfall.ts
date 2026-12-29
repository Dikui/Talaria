import type {
  BacktestEquityPoint,
  BacktestPerformanceMetrics,
  BacktestTradeRecord,
  DecimalStr,
  SixDimCostWaterfall,
} from "@talaria/types";
import { dec, fmtDec, ZERO_DEC } from "@talaria/core";

export class WaterfallIdentityError extends Error {
  readonly code = "WATERFALL_IDENTITY_VIOLATED" as const;
  readonly residual: DecimalStr;
  constructor(message: string, residual: DecimalStr) {
    super(message);
    this.name = "WaterfallIdentityError";
    this.residual = residual;
  }
}

export function computeSixDimWaterfall(params: {
  readonly initialCapital: DecimalStr;
  readonly finalEquity: DecimalStr;
  readonly trades: readonly BacktestTradeRecord[];
  readonly netFundingTotal: DecimalStr;
  readonly tradingFeesTotal: DecimalStr;
  readonly liquidationPenaltyTotal: DecimalStr;
  readonly slippageCostTotal: DecimalStr;
  readonly latencyDriftTotal: DecimalStr;
  readonly grossTheoreticalPnlTotal: DecimalStr;
}): SixDimCostWaterfall {
  const actualNetPnl = dec(params.finalEquity).minus(dec(params.initialCapital));
  const grossTheo = dec(params.grossTheoreticalPnlTotal);
  const latencyDrift = dec(params.latencyDriftTotal);
  const slippage = dec(params.slippageCostTotal);
  const fees = dec(params.tradingFeesTotal);
  const netFunding = dec(params.netFundingTotal);
  const liqPenalty = dec(params.liquidationPenaltyTotal);

  const reconstructed = grossTheo
    .minus(latencyDrift)
    .minus(slippage)
    .minus(fees)
    .plus(netFunding)
    .minus(liqPenalty);
  const rawResidual = actualNetPnl.minus(reconstructed);
  if (!rawResidual.isZero()) {
    const residualStr = fmtDec(rawResidual);
    throw new WaterfallIdentityError(
      `Six-dimension cost waterfall identity violated: residual=${residualStr} (actualNetPnl=${fmtDec(actualNetPnl)}, reconstructed=${fmtDec(reconstructed)})`,
      residualStr,
    );
  }

  return {
    grossTheoreticalPnl: fmtDec(grossTheo),
    latencyDriftCost: fmtDec(latencyDrift),
    slippageCost: fmtDec(slippage),
    tradingFees: fmtDec(fees),
    netFunding: fmtDec(netFunding),
    liquidationPenalty: fmtDec(liqPenalty),
    netPnl: fmtDec(actualNetPnl),
    identityResidual: fmtDec(rawResidual),
  };
}

export function computeBacktestMetrics(params: {
  readonly initialCapital: DecimalStr;
  readonly finalEquity: DecimalStr;
  readonly startTs: number;
  readonly endTs: number;
  readonly trades: readonly BacktestTradeRecord[];
  readonly equityCurve: readonly BacktestEquityPoint[];
  readonly waterfall: SixDimCostWaterfall;
  readonly buyHoldFirstClose: DecimalStr;
  readonly buyHoldLastClose: DecimalStr;
  readonly turnoverNotional: DecimalStr;
}): BacktestPerformanceMetrics {
  const initCap = dec(params.initialCapital);
  const finalEq = dec(params.finalEquity);
  const netPnl = finalEq.minus(initCap);
  const netReturnPct = initCap.gt("0") ? netPnl.dividedBy(initCap).times(dec("100")) : dec("0");

  // CAGR based on actual simulation window
  const spanDays = Math.max(1, (params.endTs - params.startTs) / 86_400_000);
  const years = spanDays / 365.25;
  const totalRatio = initCap.gt("0") ? finalEq.dividedBy(initCap) : dec("1");
  const cagrPctNum =
    totalRatio.gt("0") && years > 0
      ? (Math.pow(Number(totalRatio.toFixed(12)), 1 / years) - 1) * 100
      : 0;
  const cagrPct = dec(Number.isFinite(cagrPctNum) ? cagrPctNum.toFixed(6) : "0");

  // Max drawdown & underwater duration
  let peak = initCap;
  let maxDd = dec("0");
  let maxDdPct = dec("0");
  let peakTs = params.startTs;
  let maxUnderwaterMs = 0;
  const periodReturns: number[] = [];

  for (let i = 0; i < params.equityCurve.length; i += 1) {
    const pt = params.equityCurve[i]!;
    const eq = dec(pt.equity);
    if (eq.gte(peak)) {
      peak = eq;
      peakTs = pt.tsEvent;
    } else {
      const dd = peak.minus(eq);
      const ddPct = peak.gt("0") ? dd.dividedBy(peak).times(dec("100")) : dec("0");
      if (dd.gt(maxDd)) maxDd = dd;
      if (ddPct.gt(maxDdPct)) maxDdPct = ddPct;
      const underwater = Math.max(0, pt.tsEvent - peakTs);
      if (underwater > maxUnderwaterMs) {
        maxUnderwaterMs = underwater;
      }
    }
    if (i > 0) {
      const prevEq = dec(params.equityCurve[i - 1]!.equity);
      if (prevEq.gt("0")) {
        periodReturns.push(Number(eq.minus(prevEq).dividedBy(prevEq).toFixed(12)));
      }
    }
  }

  let sharpeNum = 0;
  let sortinoNum = 0;
  if (periodReturns.length >= 2) {
    const mean = periodReturns.reduce((a, b) => a + b, 0) / periodReturns.length;
    const variance =
      periodReturns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (periodReturns.length - 1);
    const std = Math.sqrt(variance);
    const downsideSquares = periodReturns.map((r) => (r < 0 ? r * r : 0));
    const downsideVar =
      downsideSquares.reduce((a, b) => a + b, 0) / Math.max(1, periodReturns.length - 1);
    const downsideStd = Math.sqrt(downsideVar);
    const periodsPerYear = Math.max(1, (periodReturns.length / spanDays) * 365.25);
    const annFactor = Math.sqrt(periodsPerYear);
    if (std > 0) sharpeNum = (mean / std) * annFactor;
    if (downsideStd > 0) sortinoNum = (mean / downsideStd) * annFactor;
  }

  const calmar = maxDdPct.gt("0") ? cagrPct.dividedBy(maxDdPct) : dec("0");

  let wins = 0;
  let losses = 0;
  let even = 0;
  let grossWin = dec("0");
  let grossLoss = dec("0");
  let sumR = dec("0");
  let sumMfe = dec("0");
  let sumMae = dec("0");
  let sumHoldMs = 0;
  let curConsecLoss = 0;
  let maxConsecLoss = 0;
  const rValues: number[] = [];

  for (const t of params.trades) {
    const pnl = dec(t.netPnl);
    if (pnl.gt("0")) {
      wins += 1;
      grossWin = grossWin.plus(pnl);
      curConsecLoss = 0;
    } else if (pnl.lt("0")) {
      losses += 1;
      grossLoss = grossLoss.plus(pnl.abs());
      curConsecLoss += 1;
      if (curConsecLoss > maxConsecLoss) maxConsecLoss = curConsecLoss;
    } else {
      even += 1;
      curConsecLoss = 0;
    }
    const rVal = dec(t.rMultiple);
    sumR = sumR.plus(rVal);
    rValues.push(Number(rVal.toFixed(8)));
    sumMfe = sumMfe.plus(dec(t.mfePct));
    sumMae = sumMae.plus(dec(t.maePct));
    sumHoldMs += t.holdingMs;
  }

  const totalRounds = params.trades.length;
  const winRatePct =
    totalRounds > 0
      ? dec(String(wins)).dividedBy(dec(String(totalRounds))).times(dec("100"))
      : dec("0");
  const avgWin = wins > 0 ? grossWin.dividedBy(dec(String(wins))) : dec("0");
  const avgLoss = losses > 0 ? grossLoss.dividedBy(dec(String(losses))) : dec("0");
  const payoffRatio = avgLoss.gt("0") ? avgWin.dividedBy(avgLoss) : dec("0");
  const profitFactor = grossLoss.gt("0")
    ? grossWin.dividedBy(grossLoss)
    : grossWin.gt("0")
      ? dec("999")
      : dec("0");
  const meanR = totalRounds > 0 ? sumR.dividedBy(dec(String(totalRounds))) : dec("0");

  let medianR = dec("0");
  if (rValues.length > 0) {
    const sortedR = [...rValues].sort((a, b) => a - b);
    const mid = Math.floor(sortedR.length / 2);
    const rawMed =
      sortedR.length % 2 === 1 ? sortedR[mid]! : (sortedR[mid - 1]! + sortedR[mid]!) / 2;
    medianR = dec(rawMed.toFixed(8));
  }

  const meanMfePct = totalRounds > 0 ? sumMfe.dividedBy(dec(String(totalRounds))) : dec("0");
  const meanMaePct = totalRounds > 0 ? sumMae.dividedBy(dec(String(totalRounds))) : dec("0");
  const meanHoldingMs = totalRounds > 0 ? Math.round(sumHoldMs / totalRounds) : 0;

  const totalCost = dec(params.waterfall.latencyDriftCost)
    .plus(dec(params.waterfall.slippageCost))
    .plus(dec(params.waterfall.tradingFees))
    .plus(dec(params.waterfall.liquidationPenalty));
  const grossTheoAbs = dec(params.waterfall.grossTheoreticalPnl).abs();
  const costToGrossRatio = grossTheoAbs.gt("0") ? totalCost.dividedBy(grossTheoAbs) : dec("0");

  const firstClose = dec(params.buyHoldFirstClose);
  const lastClose = dec(params.buyHoldLastClose);
  const buyHoldReturnPct = firstClose.gt("0")
    ? lastClose.minus(firstClose).dividedBy(firstClose).times(dec("100"))
    : dec("0");
  const buyHoldPnl = initCap.times(buyHoldReturnPct.dividedBy(dec("100")));
  const outperformancePct = netReturnPct.minus(buyHoldReturnPct);

  return {
    netPnl: fmtDec(netPnl),
    netReturnPct: fmtDec(netReturnPct),
    cagrPct: fmtDec(cagrPct),
    maxDrawdown: fmtDec(maxDd),
    maxDrawdownPct: fmtDec(maxDdPct),
    maxUnderwaterMs,
    calmarRatio: fmtDec(calmar),
    sharpeRatio: fmtDec(dec(Number.isFinite(sharpeNum) ? sharpeNum.toFixed(6) : "0")),
    sortinoRatio: fmtDec(dec(Number.isFinite(sortinoNum) ? sortinoNum.toFixed(6) : "0")),
    profitFactor: fmtDec(profitFactor),
    totalRounds,
    wins,
    losses,
    even,
    winRatePct: fmtDec(winRatePct),
    payoffRatio: fmtDec(payoffRatio),
    meanR: fmtDec(meanR),
    medianR: fmtDec(medianR),
    maxConsecutiveLosses: maxConsecLoss,
    meanMfePct: fmtDec(meanMfePct),
    meanMaePct: fmtDec(meanMaePct),
    meanHoldingMs,
    costToGrossRatio: fmtDec(costToGrossRatio),
    turnoverNotional: params.turnoverNotional ?? ZERO_DEC,
    buyHoldReturnPct: fmtDec(buyHoldReturnPct),
    buyHoldPnl: fmtDec(buyHoldPnl),
    outperformancePct: fmtDec(outperformancePct),
  };
}
