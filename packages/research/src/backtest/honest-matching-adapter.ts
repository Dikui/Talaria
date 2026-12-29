import {
  assertDecimalStr,
  type BacktestSlippageModel,
  type BarRecord,
  type DecimalStr,
  type ExecutionOrder,
  type Instrument,
  type OrderPurpose,
  type OrderSide,
} from "@talaria/types";
import {
  bpsToRate,
  dec,
  fmtDec,
  resolveExecutionInstrumentSpec,
  roundPriceToTick,
  ZERO_DEC,
} from "@talaria/core";
import { createSeededPrng, type SeededPrng } from "../synthetic-noise.js";

export interface BacktestPendingOrder {
  readonly order: ExecutionOrder;
  readonly eligibleTs: number; // Dual latency wall: order only arrives at venue after this ts
  readonly signalRefPrice: DecimalStr;
  readonly pendingTransferId?: string;
  readonly expiresAtTs?: number;
}

export interface BacktestSimulatedFill {
  readonly order: ExecutionOrder;
  readonly fillPrice: DecimalStr;
  readonly fillQty: DecimalStr;
  readonly fee: DecimalStr;
  readonly feeAsset: string;
  readonly isMaker: boolean;
  readonly slippageCost: DecimalStr;
  readonly latencyDriftCost: DecimalStr;
  readonly refExitPrice?: DecimalStr;
  readonly tsUtc: number;
}

export interface BacktestRejectedOrder {
  readonly order: ExecutionOrder;
  readonly reason: string;
  readonly pendingTransferId?: string;
  readonly tsUtc: number;
}

function timeframeToMinutes(tf: BarRecord["timeframe"]): number {
  switch (tf) {
    case "1m":
      return 1;
    case "3m":
      return 3;
    case "5m":
      return 5;
    case "15m":
      return 15;
    case "30m":
      return 30;
    case "1h":
      return 60;
    case "2h":
      return 120;
    case "4h":
      return 240;
    case "6h":
      return 360;
    case "8h":
      return 480;
    case "12h":
      return 720;
    case "1d":
      return 1440;
    case "3d":
      return 4320;
    case "1w":
      return 10080;
    case "1M":
      return 43200;
  }
}

export class BacktestMatchingAdapter {
  private readonly slippageModel: BacktestSlippageModel;
  private readonly makerFeeRateOverride?: DecimalStr;
  private readonly takerFeeRateOverride?: DecimalStr;
  private readonly prng: SeededPrng;
  private readonly pendingOrders: BacktestPendingOrder[] = [];

  constructor(options: {
    readonly slippageModel?: BacktestSlippageModel;
    readonly makerFeeRate?: DecimalStr;
    readonly takerFeeRate?: DecimalStr;
    readonly seed?: number;
  }) {
    this.slippageModel = options.slippageModel ?? {
      mode: "impact",
      fixedBps: assertDecimalStr("5"),
      impactFactor: assertDecimalStr("0.1"),
    };
    this.makerFeeRateOverride = options.makerFeeRate;
    this.takerFeeRateOverride = options.takerFeeRate;
    this.prng = createSeededPrng(options.seed ?? 42);
  }

  submitOrder(entry: BacktestPendingOrder): void {
    this.pendingOrders.push(entry);
  }

  cancelOrdersForRound(roundId: string, purposes?: readonly OrderPurpose[]): readonly BacktestPendingOrder[] {
    const cancelled: BacktestPendingOrder[] = [];
    for (let i = this.pendingOrders.length - 1; i >= 0; i -= 1) {
      const item = this.pendingOrders[i]!;
      if (item.order.roundId !== roundId) continue;
      if (purposes && !purposes.includes(item.order.purpose)) continue;
      cancelled.push(item);
      this.pendingOrders.splice(i, 1);
    }
    return cancelled;
  }

  listOpenOrders(roundId?: string): readonly BacktestPendingOrder[] {
    return roundId
      ? this.pendingOrders.filter((p) => p.order.roundId === roundId)
      : [...this.pendingOrders];
  }

  private computeDynamicSlippageRate(
    bar: BarRecord,
    qty: DecimalStr,
    refPrice: DecimalStr,
  ): ReturnType<typeof dec> {
    const fixedRate = bpsToRate(this.slippageModel.fixedBps);
    const barRange = dec(bar.high).minus(dec(bar.low)).abs();
    const closeDec = dec(bar.close);
    const rangeRatio = closeDec.gt("0") ? barRange.dividedBy(closeDec) : dec("0");
    const notional = dec(qty).times(dec(refPrice));
    const barQuoteVol = bar.quoteVolume
      ? dec(bar.quoteVolume)
      : dec(bar.volume).times(closeDec);
    const barMinutes = timeframeToMinutes(bar.timeframe);
    const effectiveRangeRatio =
      barMinutes > 1 ? rangeRatio.dividedBy(dec(String(barMinutes)).sqrt()) : rangeRatio;
    const effectiveQuoteVol =
      barMinutes > 1 ? barQuoteVol.dividedBy(dec(String(barMinutes))) : barQuoteVol;
    const volShare = effectiveQuoteVol.gt("0") ? notional.dividedBy(effectiveQuoteVol) : dec("0");
    const impactFactor = dec(this.slippageModel.impactFactor ?? assertDecimalStr("0.1"));

    if (this.slippageModel.mode === "fixed_bps") {
      return fixedRate;
    }

    return fixedRate.plus(impactFactor.times(effectiveRangeRatio.plus(volShare)));
  }

  private applyAdverseSlippage(
    basePrice: DecimalStr,
    side: OrderSide,
    slipRate: ReturnType<typeof dec>,
    instrument: Instrument,
  ): DecimalStr {
    const base = dec(basePrice);
    const raw =
      side === "BUY" ? base.times(dec("1").plus(slipRate)) : base.times(dec("1").minus(slipRate));
    return roundPriceToTick(raw, instrument.priceTick, side === "BUY" ? "ceil" : "floor");
  }

  processExecutionBar(params: {
    readonly bar: BarRecord;
    readonly barCloseTs: number;
    readonly instrument: Instrument;
    readonly markPrice?: DecimalStr;
  }): {
    readonly fills: readonly BacktestSimulatedFill[];
    readonly rejections: readonly BacktestRejectedOrder[];
  } {
    const { bar, barCloseTs, instrument } = params;

    const fills: BacktestSimulatedFill[] = [];
    const rejections: BacktestRejectedOrder[] = [];
    const spec = resolveExecutionInstrumentSpec(instrument);
    const makerRate = dec(this.makerFeeRateOverride ?? spec.defaultMakerFeeRate);
    const takerRate = dec(this.takerFeeRateOverride ?? spec.defaultTakerFeeRate);

    // Pessimistic order inside a single 1m bar:
    // 1. HARD_STOP / TRAILING_STOP checked FIRST
    // 2. TAKE_PROFIT checked SECOND
    // 3. ENTRY / ADD_ON / TIME_STOP / INTERVENTION checked LAST
    const rank = (p: OrderPurpose): number => {
      if (p === "HARD_STOP" || p === "TRAILING_STOP") return 0;
      if (p === "TAKE_PROFIT") return 1;
      return 2;
    };
    const sorted = [...this.pendingOrders].sort(
      (a, b) => rank(a.order.purpose) - rank(b.order.purpose) || a.eligibleTs - b.eligibleTs,
    );

    const closedRoundsThisBar = new Set<string>();
    const barOpen = dec(bar.open);
    const barHigh = dec(bar.high);
    const barLow = dec(bar.low);
    const markDec = params.markPrice ? dec(params.markPrice) : null;

    for (const item of sorted) {
      const { order } = item;
      if (order.instrumentId !== instrument.instrumentId) {
        continue;
      }
      // Enforce Dual Latency Wall: mid-bar arrivals cannot fill at pre-arrival open or extremes.
      if (bar.tsEvent < item.eligibleTs) {
        continue;
      }
      if (closedRoundsThisBar.has(order.roundId) && order.reduceOnly) {
        continue;
      }

      const idx = this.pendingOrders.indexOf(item);
      if (idx < 0) continue;

      if (item.expiresAtTs !== undefined && bar.tsEvent >= item.expiresAtTs) {
        this.pendingOrders.splice(idx, 1);
        rejections.push({
          order,
          reason: "ORDER_EXPIRED",
          ...(item.pendingTransferId ? { pendingTransferId: item.pendingTransferId } : {}),
          tsUtc: item.expiresAtTs,
        });
        continue;
      }

      if (order.type === "MARKET") {
        this.pendingOrders.splice(idx, 1);
        const arrivalBeforeSlip = bar.open;
        const slipRate = this.computeDynamicSlippageRate(
          bar,
          order.requestedQty,
          arrivalBeforeSlip,
        );
        const fillPrice = this.applyAdverseSlippage(
          arrivalBeforeSlip,
          order.side,
          slipRate,
          instrument,
        );
        const qtyDec = dec(order.requestedQty);
        const fee = fmtDec(qtyDec.times(dec(fillPrice)).times(takerRate));
        const slipCost = fmtDec(dec(fillPrice).minus(dec(arrivalBeforeSlip)).abs().times(qtyDec));
        const dirSign = order.side === "BUY" ? dec("1") : dec("-1");
        const isEntryOrder = order.purpose === "ENTRY" || order.purpose === "ADD_ON";
        const isInterventionExit =
          order.purpose === "INTERVENTION_REDUCE" || order.purpose === "INTERVENTION_CLOSE";
        const latencyDrift =
          isEntryOrder || isInterventionExit
            ? dec(arrivalBeforeSlip).minus(dec(item.signalRefPrice)).times(qtyDec).times(dirSign)
            : dec("0");

        fills.push({
          order,
          fillPrice,
          fillQty: order.requestedQty,
          fee,
          feeAsset: instrument.quoteAsset,
          isMaker: false,
          slippageCost: slipCost,
          latencyDriftCost: fmtDec(latencyDrift),
          ...(order.purpose === "TIME_STOP" ? { refExitPrice: arrivalBeforeSlip } : {}),
          ...(isInterventionExit ? { refExitPrice: item.signalRefPrice } : {}),
          tsUtc: isEntryOrder ? Math.max(bar.tsEvent, item.eligibleTs) : barCloseTs,
        });
        if (order.reduceOnly) {
          closedRoundsThisBar.add(order.roundId);
        }
        continue;
      }

      if ((order.type === "POST_ONLY" || order.type === "LIMIT") && order.price) {
        const lim = dec(order.price);
        if (order.type === "POST_ONLY") {
          const wouldCrossOnArrival =
            order.side === "BUY" ? lim.gte(barOpen) : lim.lte(barOpen);
          if (wouldCrossOnArrival && bar.tsEvent >= item.eligibleTs - 60_000) {
            this.pendingOrders.splice(idx, 1);
            rejections.push({
              order,
              reason: "POST_ONLY_WOULD_TAKE",
              pendingTransferId: item.pendingTransferId,
              tsUtc: barCloseTs,
            });
            continue;
          }
        }

        const strictCross = order.side === "BUY" ? barLow.lt(lim) : barHigh.gt(lim);
        const exactTouch = order.side === "BUY" ? barLow.eq(lim) : barHigh.eq(lim);
        let filled = strictCross;
        if (!filled && exactTouch && this.slippageModel.probFillOnLimit !== undefined) {
          const prob = dec(this.slippageModel.probFillOnLimit);
          if (dec(String(this.prng.next())).lte(prob)) {
            filled = true;
          }
        }
        if (filled) {
          this.pendingOrders.splice(idx, 1);
          const favorableGap = order.side === "BUY" ? barOpen.lt(lim) : barOpen.gt(lim);
          const fillPrice = favorableGap ? bar.open : order.price;
          const qtyDec = dec(order.requestedQty);
          const fee = fmtDec(qtyDec.times(dec(fillPrice)).times(makerRate));
          const dirSign = order.side === "BUY" ? dec("1") : dec("-1");
          const latencyDrift =
            order.purpose === "ENTRY" || order.purpose === "ADD_ON"
              ? dec(fillPrice).minus(dec(item.signalRefPrice)).times(qtyDec).times(dirSign)
              : dec("0");
          fills.push({
            order,
            fillPrice,
            fillQty: order.requestedQty,
            fee,
            feeAsset: instrument.quoteAsset,
            isMaker: true,
            slippageCost: ZERO_DEC,
            latencyDriftCost: fmtDec(latencyDrift),
            tsUtc: barCloseTs,
          });
        }
        continue;
      }

      if (order.type === "STOP_MARKET" && order.stopPrice) {
        const stopPx = dec(order.stopPrice);
        const isEntryOrder =
          !order.reduceOnly && (order.purpose === "ENTRY" || order.purpose === "ADD_ON");
        const triggeredByBar = isEntryOrder
          ? order.side === "BUY"
            ? barHigh.gte(stopPx)
            : barLow.lte(stopPx)
          : order.side === "SELL"
            ? barLow.lte(stopPx)
            : barHigh.gte(stopPx);
        const triggeredByMark =
          !isEntryOrder &&
          markDec !== null &&
          (order.side === "SELL" ? markDec.lte(stopPx) : markDec.gte(stopPx));
        if (triggeredByBar || triggeredByMark) {
          this.pendingOrders.splice(idx, 1);
          // Gap-through rule: if bar opens past stop, settle at barOpen + adverse slippage
          const gapThrough =
            order.side === "SELL" ? barOpen.lt(stopPx) : barOpen.gt(stopPx);
          const beforeSlip = gapThrough ? bar.open : order.stopPrice;
          const slipRate = this.computeDynamicSlippageRate(
            bar,
            order.requestedQty,
            beforeSlip,
          );
          const fillPrice = this.applyAdverseSlippage(beforeSlip, order.side, slipRate, instrument);
          const qtyDec = dec(order.requestedQty);
          const fee = fmtDec(qtyDec.times(dec(fillPrice)).times(takerRate));
          if (isEntryOrder) {
            const dirSign = order.side === "BUY" ? dec("1") : dec("-1");
            const slipCost = fmtDec(dec(fillPrice).minus(dec(beforeSlip)).abs().times(qtyDec));
            const latencyDrift = dec(beforeSlip)
              .minus(dec(item.signalRefPrice))
              .times(qtyDec)
              .times(dirSign);
            fills.push({
              order,
              fillPrice,
              fillQty: order.requestedQty,
              fee,
              feeAsset: instrument.quoteAsset,
              isMaker: false,
              slippageCost: slipCost,
              latencyDriftCost: fmtDec(latencyDrift),
              tsUtc: Math.max(bar.tsEvent, item.eligibleTs),
            });
          } else {
            // Closed round direction is opposite of exit order side
            const posDirSign = order.side === "SELL" ? dec("1") : dec("-1");
            // exit ideal = order.stopPrice, beforeSlip = gap open or stopPrice
            const gapDrift = stopPx.minus(dec(beforeSlip)).times(qtyDec).times(posDirSign);
            const slipCost = dec(beforeSlip).minus(dec(fillPrice)).times(qtyDec).times(posDirSign);

            fills.push({
              order,
              fillPrice,
              fillQty: order.requestedQty,
              fee,
              feeAsset: instrument.quoteAsset,
              isMaker: false,
              slippageCost: fmtDec(slipCost),
              latencyDriftCost: fmtDec(gapDrift),
              refExitPrice: order.stopPrice,
              tsUtc: barCloseTs,
            });
            closedRoundsThisBar.add(order.roundId);
          }
        }
        continue;
      }

      if (order.type === "TAKE_PROFIT_MARKET" && order.stopPrice) {
        const tpPx = dec(order.stopPrice);
        const triggered = order.side === "SELL" ? barHigh.gte(tpPx) : barLow.lte(tpPx);
        if (triggered) {
          this.pendingOrders.splice(idx, 1);
          const favorableGap = order.side === "SELL" ? barOpen.gt(tpPx) : barOpen.lt(tpPx);
          const beforeSlip = favorableGap ? bar.open : order.stopPrice;
          const slipRate = this.computeDynamicSlippageRate(
            bar,
            order.requestedQty,
            beforeSlip,
          );
          const fillPrice = this.applyAdverseSlippage(beforeSlip, order.side, slipRate, instrument);
          const qtyDec = dec(order.requestedQty);
          const fee = fmtDec(qtyDec.times(dec(fillPrice)).times(takerRate));
          const posDirSign = order.side === "SELL" ? dec("1") : dec("-1");
          const gapDrift = tpPx.minus(dec(beforeSlip)).times(qtyDec).times(posDirSign);
          const slipCost = dec(beforeSlip).minus(dec(fillPrice)).times(qtyDec).times(posDirSign);

          fills.push({
            order,
            fillPrice,
            fillQty: order.requestedQty,
            fee,
            feeAsset: instrument.quoteAsset,
            isMaker: false,
            slippageCost: fmtDec(slipCost),
            latencyDriftCost: fmtDec(gapDrift),
            refExitPrice: order.stopPrice,
            tsUtc: barCloseTs,
          });
          closedRoundsThisBar.add(order.roundId);
        }
      }
    }

    return { fills, rejections };
  }

  /**
   * Rechecks only the newly armed protective stop order(s) for a specific round against the
   * original native coarse bar without mutating OHLC copies or re-matching unrelated orders.
   */
  evaluateNewlyArmedStopOnBar(params: {
    readonly roundId: string;
    readonly bar: BarRecord;
    readonly barCloseTs: number;
    readonly instrument: Instrument;
    readonly markPrice?: DecimalStr;
    readonly purposes?: readonly ("HARD_STOP" | "TRAILING_STOP")[];
    readonly assumeMidBarArmed?: boolean;
    readonly triggerOnCloseOnly?: boolean;
  }): BacktestSimulatedFill | null {
    const {
      roundId,
      bar,
      barCloseTs,
      instrument,
      purposes = ["HARD_STOP", "TRAILING_STOP"],
      assumeMidBarArmed = false,
      triggerOnCloseOnly = false,
    } = params;
    const spec = resolveExecutionInstrumentSpec(instrument);
    const takerRate = dec(this.takerFeeRateOverride ?? spec.defaultTakerFeeRate);
    const barOpen = dec(bar.open);
    const barHigh = dec(bar.high);
    const barLow = dec(bar.low);
    const barClose = dec(bar.close);
    const markDec = params.markPrice ? dec(params.markPrice) : null;

    const candidate = this.pendingOrders.find(
      (item) =>
        item.order.roundId === roundId &&
        item.order.instrumentId === instrument.instrumentId &&
        item.order.type === "STOP_MARKET" &&
        item.order.reduceOnly &&
        Boolean(item.order.stopPrice) &&
        (purposes as readonly OrderPurpose[]).includes(item.order.purpose) &&
        barCloseTs >= item.eligibleTs,
    );
    if (!candidate || !candidate.order.stopPrice) {
      return null;
    }

    const { order } = candidate;
    const stopPx = dec(order.stopPrice!);
    const triggeredByBar = triggerOnCloseOnly
      ? order.side === "SELL"
        ? barClose.lte(stopPx)
        : barClose.gte(stopPx)
      : order.side === "SELL"
        ? barLow.lte(stopPx)
        : barHigh.gte(stopPx);
    const triggeredByMark =
      !triggerOnCloseOnly &&
      markDec !== null &&
      (order.side === "SELL" ? markDec.lte(stopPx) : markDec.gte(stopPx));

    if (!triggeredByBar && !triggeredByMark) {
      return null;
    }

    const idx = this.pendingOrders.indexOf(candidate);
    if (idx >= 0) {
      this.pendingOrders.splice(idx, 1);
    }

    const gapThrough =
      !assumeMidBarArmed &&
      (order.side === "SELL" ? barOpen.lt(stopPx) : barOpen.gt(stopPx));
    const beforeSlip = gapThrough ? bar.open : order.stopPrice!;
    const slipRate = this.computeDynamicSlippageRate(bar, order.requestedQty, beforeSlip);
    const fillPrice = this.applyAdverseSlippage(beforeSlip, order.side, slipRate, instrument);
    const qtyDec = dec(order.requestedQty);
    const fee = fmtDec(qtyDec.times(dec(fillPrice)).times(takerRate));
    const posDirSign = order.side === "SELL" ? dec("1") : dec("-1");
    const gapDrift = stopPx.minus(dec(beforeSlip)).times(qtyDec).times(posDirSign);
    const slipCost = dec(beforeSlip).minus(dec(fillPrice)).times(qtyDec).times(posDirSign);

    return {
      order,
      fillPrice,
      fillQty: order.requestedQty,
      fee,
      feeAsset: instrument.quoteAsset,
      isMaker: false,
      slippageCost: fmtDec(slipCost),
      latencyDriftCost: fmtDec(gapDrift),
      refExitPrice: order.stopPrice!,
      tsUtc: barCloseTs,
    };
  }
}
