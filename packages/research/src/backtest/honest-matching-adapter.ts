import {
  assertDecimalStr,
  type BacktestSlippageModel,
  type BarRecord,
  type DecimalStr,
  type ExecutionOrder,
  type Instrument,
  type OrderBookSummaryRecord,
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

export class BacktestMatchingAdapter {
  private readonly slippageModel: BacktestSlippageModel;
  private readonly makerFeeRateOverride?: DecimalStr;
  private readonly takerFeeRateOverride?: DecimalStr;
  private readonly prng: SeededPrng;
  private readonly pendingOrders: BacktestPendingOrder[] = [];
  private latestOrderBook: OrderBookSummaryRecord | null = null;
  private totalMatchedBars = 0;
  private orderBookCoveredBars = 0;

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
      useOrderBookSummaryWhenAvailable: false,
    };
    this.makerFeeRateOverride = options.makerFeeRate;
    this.takerFeeRateOverride = options.takerFeeRate;
    this.prng = createSeededPrng(options.seed ?? 42);
  }

  getOrderBookCoveragePct(): DecimalStr {
    if (this.totalMatchedBars === 0) {
      return ZERO_DEC;
    }
    return fmtDec(
      dec(String(this.orderBookCoveredBars))
        .dividedBy(dec(String(this.totalMatchedBars)))
        .times(dec("100")),
    );
  }

  updateOrderBookSummary(ob: OrderBookSummaryRecord | null): void {
    if (ob) {
      this.latestOrderBook = ob;
    }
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
    obRecord: OrderBookSummaryRecord | null,
  ): ReturnType<typeof dec> {
    const fixedRate = bpsToRate(this.slippageModel.fixedBps);
    const barRange = dec(bar.high).minus(dec(bar.low)).abs();
    const closeDec = dec(bar.close);
    const rangeRatio = closeDec.gt("0") ? barRange.dividedBy(closeDec) : dec("0");
    const notional = dec(qty).times(dec(refPrice));
    const barQuoteVol = bar.quoteVolume
      ? dec(bar.quoteVolume)
      : dec(bar.volume).times(closeDec);
    const volShare = barQuoteVol.gt("0") ? notional.dividedBy(barQuoteVol) : dec("0");
    const impactFactor = dec(this.slippageModel.impactFactor ?? assertDecimalStr("0.1"));

    if (
      (this.slippageModel.mode === "orderbook_enhanced" ||
        this.slippageModel.useOrderBookSummaryWhenAvailable) &&
      obRecord &&
      obRecord.tsEvent <= bar.tsEvent
    ) {
      const halfSpreadRate = bpsToRate(obRecord.spreadBps).dividedBy(dec("2"));
      const depth = dec(obRecord.askDepth05Pct).plus(dec(obRecord.bidDepth05Pct)).dividedBy(dec("2"));
      const depthImpact = depth.gt("0") ? notional.dividedBy(depth).times(bpsToRate(assertDecimalStr("20"))) : dec("0");
      const baseRate = halfSpreadRate.gt(fixedRate) ? halfSpreadRate : fixedRate;
      return baseRate.plus(depthImpact);
    }

    if (this.slippageModel.mode === "fixed_bps") {
      return fixedRate;
    }

    return fixedRate.plus(impactFactor.times(rangeRatio.plus(volShare)));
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
    readonly orderBookSummary?: OrderBookSummaryRecord | null;
  }): {
    readonly fills: readonly BacktestSimulatedFill[];
    readonly rejections: readonly BacktestRejectedOrder[];
  } {
    const { bar, barCloseTs, instrument } = params;
    const ob = params.orderBookSummary ?? this.latestOrderBook;
    this.totalMatchedBars += 1;
    if (ob && ob.tsEvent <= bar.tsEvent) {
      this.orderBookCoveredBars += 1;
    }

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
      // Enforce Dual Latency Wall: order cannot execute before eligibleTs
      if (barCloseTs < item.eligibleTs) {
        continue;
      }
      if (closedRoundsThisBar.has(order.roundId) && order.reduceOnly) {
        continue;
      }

      const idx = this.pendingOrders.indexOf(item);
      if (idx < 0) continue;

      if (order.type === "MARKET") {
        this.pendingOrders.splice(idx, 1);
        const arrivalBeforeSlip = bar.open;
        const slipRate = this.computeDynamicSlippageRate(
          bar,
          order.requestedQty,
          arrivalBeforeSlip,
          ob,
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
          tsUtc: barCloseTs,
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
        const triggeredByBar =
          order.side === "SELL" ? barLow.lte(stopPx) : barHigh.gte(stopPx);
        const triggeredByMark =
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
            ob,
          );
          const fillPrice = this.applyAdverseSlippage(beforeSlip, order.side, slipRate, instrument);
          const qtyDec = dec(order.requestedQty);
          const fee = fmtDec(qtyDec.times(dec(fillPrice)).times(takerRate));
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
            ob,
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
}
