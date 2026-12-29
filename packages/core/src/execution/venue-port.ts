import { randomUUID } from "node:crypto";
import {
  assertDecimalStr,
  type BarRecord,
  type DecimalStr,
  type DerivativeRecord,
  type ExecutionOrderStatus,
  type Instrument,
  type LeverageBracket,
  type MarginMode,
  type OrderPurpose,
  type OrderSide,
  type OrderType,
  type TradeDirection,
} from "@talaria/types";
import {
  bpsToRate,
  dec,
  fmtDec,
  resolveExecutionInstrumentSpec,
  roundPriceToTick,
  ZERO_DEC,
} from "./decimal-math.js";

export interface VenueSubmitOrderRequest {
  readonly subAccountId: string;
  readonly roundId: string;
  readonly instrument: Instrument;
  readonly clientOrderId: string;
  readonly side: OrderSide;
  readonly type: OrderType;
  readonly purpose: OrderPurpose;
  readonly qty: DecimalStr;
  readonly price?: DecimalStr;
  readonly stopPrice?: DecimalStr;
  readonly reduceOnly: boolean;
  readonly postOnly: boolean;
  readonly marginMode: MarginMode;
  readonly leverage: number;
  readonly attachStopLoss?: {
    readonly clientOrderId: string;
    readonly stopPrice: DecimalStr;
  };
  readonly tsUtc: number;
}

export interface VenueOrderAck {
  readonly clientOrderId: string;
  readonly exchangeOrderId?: string;
  readonly algoOrderId?: string;
  readonly attachStopAlgoOrderId?: string;
  readonly status: ExecutionOrderStatus;
  readonly filledQty: DecimalStr;
  readonly avgFillPrice?: DecimalStr;
  readonly fee: DecimalStr;
  readonly feeAsset: string;
  readonly isMaker: boolean;
  readonly slippageCost?: DecimalStr;
  readonly rejectReason?: string;
  /** True when replaceStopOrder confirmed the old stop was cancelled before the new stop failed. */
  readonly oldStopCancelled?: boolean;
  readonly tsUtc: number;
}

export interface VenueCancelAck {
  readonly clientOrderId: string;
  readonly cancelled: boolean;
  readonly orderSnapshot?: VenueOrderSnapshot;
  readonly tsUtc: number;
}

export interface VenueOrderSnapshot {
  readonly clientOrderId: string;
  readonly exchangeOrderId?: string;
  readonly algoOrderId?: string;
  readonly instrumentId: string;
  readonly symbol: string;
  readonly side: OrderSide;
  readonly type: OrderType;
  readonly isAlgo: boolean;
  readonly status: ExecutionOrderStatus;
  readonly qty: DecimalStr;
  readonly filledQty: DecimalStr;
  readonly price?: DecimalStr;
  readonly stopPrice?: DecimalStr;
  readonly avgFillPrice?: DecimalStr;
  readonly reduceOnly: boolean;
  readonly updatedTs: number;
}

export interface VenuePositionSnapshot {
  readonly instrumentId: string;
  readonly symbol: string;
  readonly direction: TradeDirection;
  readonly qty: DecimalStr;
  readonly entryAvgPrice: DecimalStr;
  readonly markPrice: DecimalStr;
  readonly unrealizedPnl: DecimalStr;
  readonly marginMode: MarginMode;
  readonly leverage: number;
  readonly marginRatio?: DecimalStr;
  readonly updatedTs: number;
}

export interface VenueBalanceSnapshot {
  readonly asset: string;
  readonly available: DecimalStr;
  readonly walletBalance: DecimalStr;
  readonly unrealizedPnl: DecimalStr;
}

export interface VenueFundingSnapshot {
  readonly fundingId: string;
  readonly instrumentId: string;
  readonly symbol: string;
  readonly amount: DecimalStr;
  readonly asset: string;
  readonly tsUtc: number;
}

export interface ExecutionVenuePort {
  readonly venue: string;
  readonly isLive: boolean;
  submitOrder(request: VenueSubmitOrderRequest): Promise<VenueOrderAck>;
  cancelOrder(params: {
    readonly instrument: Instrument;
    readonly clientOrderId: string;
    readonly exchangeOrderId?: string;
    readonly algoOrderId?: string;
    readonly isAlgo?: boolean;
  }): Promise<VenueCancelAck>;
  replaceStopOrder(params: {
    readonly subAccountId: string;
    readonly roundId: string;
    readonly instrument: Instrument;
    readonly oldClientOrderId?: string;
    readonly oldAlgoOrderId?: string;
    readonly newClientOrderId: string;
    readonly side: OrderSide;
    readonly qty: DecimalStr;
    readonly stopPrice: DecimalStr;
    readonly marginMode: MarginMode;
    readonly leverage: number;
    readonly tsUtc: number;
  }): Promise<VenueOrderAck>;
  queryOrder(params: {
    readonly instrument: Instrument;
    readonly clientOrderId: string;
    readonly exchangeOrderId?: string;
    readonly algoOrderId?: string;
    readonly isAlgo?: boolean;
  }): Promise<VenueOrderSnapshot | null>;
  queryOpenOrders(instrument?: Instrument): Promise<readonly VenueOrderSnapshot[]>;
  queryOpenAlgoOrders(instrument?: Instrument): Promise<readonly VenueOrderSnapshot[]>;
  queryPositions(instrument?: Instrument): Promise<readonly VenuePositionSnapshot[]>;
  queryBalances(): Promise<readonly VenueBalanceSnapshot[]>;
  queryFundingHistory?(sinceTs?: number): Promise<readonly VenueFundingSnapshot[]>;
  queryLeverageBrackets?(instrument: Instrument): Promise<readonly LeverageBracket[]>;
}

/** Query-only subset of `ExecutionVenuePort` exposed to reconciliation paths. */
export type ReadOnlyExecutionVenuePort = Pick<
  ExecutionVenuePort,
  | "venue"
  | "isLive"
  | "queryOrder"
  | "queryOpenOrders"
  | "queryOpenAlgoOrders"
  | "queryPositions"
  | "queryBalances"
  | "queryFundingHistory"
  | "queryLeverageBrackets"
>;

export interface PaperFillEvent {
  readonly clientOrderId: string;
  readonly subAccountId: string;
  readonly roundId: string;
  readonly instrumentId: string;
  readonly side: OrderSide;
  readonly purpose: OrderPurpose;
  readonly fillPrice: DecimalStr;
  readonly fillQty: DecimalStr;
  readonly fee: DecimalStr;
  readonly feeAsset: string;
  readonly isMaker: boolean;
  readonly slippageCost: DecimalStr;
  readonly tsUtc: number;
}

interface PaperPendingOrder {
  readonly request: VenueSubmitOrderRequest;
  remainingQty: DecimalStr;
}

export class PaperExecutionAdapter implements ExecutionVenuePort {
  readonly venue: string;
  readonly isLive = false;
  private readonly openOrders = new Map<string, PaperPendingOrder>();
  private readonly latestPriceByInstrument = new Map<string, DecimalStr>();
  private readonly latestMarkByInstrument = new Map<string, DecimalStr>();
  private readonly positionQtyByRound = new Map<string, ReturnType<typeof dec>>();
  private readonly slippageBps: DecimalStr;

  constructor(venue = "paper", slippageBps: DecimalStr = assertDecimalStr("5")) {
    this.venue = venue;
    this.slippageBps = slippageBps;
  }

  hydrateOpenOrders(orders: readonly VenueSubmitOrderRequest[]): void {
    this.openOrders.clear();
    this.positionQtyByRound.clear();
    for (const req of orders) {
      if (dec(req.qty).gt("0")) {
        this.openOrders.set(req.clientOrderId, {
          request: req,
          remainingQty: req.qty,
        });
        if (req.purpose === "HARD_STOP" || req.purpose === "TRAILING_STOP") {
          this.positionQtyByRound.set(req.roundId, dec(req.qty));
        }
      }
    }
  }

  updateMarketPrice(instrumentId: string, price: DecimalStr): void {
    this.latestPriceByInstrument.set(instrumentId, price);
  }

  updateMarkPrice(record: DerivativeRecord): void {
    if (record.kind === "mark_price") {
      this.latestMarkByInstrument.set(record.instrumentId, record.value);
    }
  }

  private computeSlippageRate(): ReturnType<typeof dec> {
    return bpsToRate(this.slippageBps);
  }

  private applySlippage(
    basePrice: DecimalStr,
    side: OrderSide,
    instrument: Instrument,
  ): { readonly fillPrice: DecimalStr; readonly slippageRate: ReturnType<typeof dec> } {
    const base = dec(basePrice);
    const rate = this.computeSlippageRate();
    const raw =
      side === "BUY" ? base.times(dec("1").plus(rate)) : base.times(dec("1").minus(rate));
    const fillPrice = roundPriceToTick(
      raw,
      instrument.priceTick,
      side === "BUY" ? "ceil" : "floor",
    );
    return { fillPrice, slippageRate: rate };
  }

  async submitOrder(request: VenueSubmitOrderRequest): Promise<VenueOrderAck> {
    const spec = resolveExecutionInstrumentSpec(request.instrument);
    const refPx =
      this.latestMarkByInstrument.get(request.instrument.instrumentId) ??
      this.latestPriceByInstrument.get(request.instrument.instrumentId) ??
      request.price ??
      request.stopPrice;

    if (request.type === "MARKET") {
      if (!refPx) {
        return {
          clientOrderId: request.clientOrderId,
          status: "REJECTED",
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: request.instrument.quoteAsset,
          isMaker: false,
          rejectReason: "NO_MARKET_PRICE",
          tsUtc: request.tsUtc,
        };
      }
      const { fillPrice } = this.applySlippage(refPx, request.side, request.instrument);
      const qtyDec = dec(request.qty);
      const notional = qtyDec.times(dec(fillPrice));
      const fee = fmtDec(notional.times(dec(spec.defaultTakerFeeRate)));
      const slipCost = fmtDec(dec(fillPrice).minus(dec(refPx)).abs().times(qtyDec));
      if (!request.reduceOnly) {
        const prev = this.positionQtyByRound.get(request.roundId) ?? dec("0");
        this.positionQtyByRound.set(request.roundId, prev.plus(qtyDec));
      } else {
        const prev = this.positionQtyByRound.get(request.roundId);
        if (prev) {
          const next = prev.minus(qtyDec);
          if (next.lte("0")) {
            this.positionQtyByRound.delete(request.roundId);
          } else {
            this.positionQtyByRound.set(request.roundId, next);
          }
        }
      }
      return {
        clientOrderId: request.clientOrderId,
        exchangeOrderId: `paper-ord-${randomUUID()}`,
        status: "FILLED",
        filledQty: request.qty,
        avgFillPrice: fillPrice,
        fee,
        feeAsset: request.instrument.quoteAsset,
        isMaker: false,
        slippageCost: slipCost,
        tsUtc: request.tsUtc,
      };
    }

    if (request.postOnly && request.price && refPx) {
      const lim = dec(request.price);
      const ref = dec(refPx);
      const wouldTake =
        request.side === "BUY" ? lim.gte(ref) : lim.lte(ref);
      if (wouldTake) {
        return {
          clientOrderId: request.clientOrderId,
          status: "REJECTED",
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: request.instrument.quoteAsset,
          isMaker: false,
          rejectReason: "POST_ONLY_WOULD_TAKE",
          tsUtc: request.tsUtc,
        };
      }
    }

    if (request.type === "STOP_MARKET" && !request.reduceOnly && request.stopPrice && refPx) {
      const stopPx = dec(request.stopPrice);
      const ref = dec(refPx);
      const wouldTrigger =
        request.side === "BUY" ? stopPx.lte(ref) : stopPx.gte(ref);
      if (wouldTrigger) {
        return {
          clientOrderId: request.clientOrderId,
          status: "REJECTED",
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: request.instrument.quoteAsset,
          isMaker: false,
          rejectReason: "STOP_WOULD_IMMEDIATELY_TRIGGER",
          tsUtc: request.tsUtc,
        };
      }
    }

    this.openOrders.set(request.clientOrderId, {
      request,
      remainingQty: request.qty,
    });
    return {
      clientOrderId: request.clientOrderId,
      exchangeOrderId: `paper-ord-${randomUUID()}`,
      status: "OPEN",
      filledQty: ZERO_DEC,
      fee: ZERO_DEC,
      feeAsset: request.instrument.quoteAsset,
      isMaker: request.type === "LIMIT" || request.type === "POST_ONLY",
      tsUtc: request.tsUtc,
    };
  }

  async cancelOrder(params: {
    readonly instrument: Instrument;
    readonly clientOrderId: string;
  }): Promise<VenueCancelAck> {
    const existed = this.openOrders.delete(params.clientOrderId);
    return {
      clientOrderId: params.clientOrderId,
      cancelled: existed,
      tsUtc: Date.now(),
    };
  }

  async replaceStopOrder(params: {
    readonly subAccountId: string;
    readonly roundId: string;
    readonly instrument: Instrument;
    readonly oldClientOrderId?: string;
    readonly newClientOrderId: string;
    readonly side: OrderSide;
    readonly qty: DecimalStr;
    readonly stopPrice: DecimalStr;
    readonly marginMode: MarginMode;
    readonly leverage: number;
    readonly tsUtc: number;
  }): Promise<VenueOrderAck> {
    let oldStopDeleted = false;
    if (params.oldClientOrderId) {
      oldStopDeleted = this.openOrders.delete(params.oldClientOrderId);
    }
    try {
      const ack = await this.submitOrder({
        subAccountId: params.subAccountId,
        roundId: params.roundId,
        instrument: params.instrument,
        clientOrderId: params.newClientOrderId,
        side: params.side,
        type: "STOP_MARKET",
        purpose: "HARD_STOP",
        qty: params.qty,
        stopPrice: params.stopPrice,
        reduceOnly: true,
        postOnly: false,
        marginMode: params.marginMode,
        leverage: params.leverage,
        tsUtc: params.tsUtc,
      });
      if (
        oldStopDeleted &&
        (ack.status === "REJECTED" ||
          ack.status === "CANCELLED" ||
          ack.status === "EXPIRED" ||
          ack.status === "UNKNOWN")
      ) {
        return { ...ack, oldStopCancelled: true };
      }
      return ack;
    } catch (error) {
      if (oldStopDeleted && error && typeof error === "object") {
        (error as { oldStopCancelled?: boolean }).oldStopCancelled = true;
      }
      throw error;
    }
  }

  onMarketBar(bar: BarRecord, tsUtc: number): readonly PaperFillEvent[] {
    this.latestPriceByInstrument.set(bar.instrumentId, bar.close);
    const mark = this.latestMarkByInstrument.get(bar.instrumentId) ?? bar.close;
    const fills: PaperFillEvent[] = [];
    const closedRoundsThisBar = new Set<string>();
    const remainingQtyByRound = new Map<string, ReturnType<typeof dec>>();

    for (const [roundId, posQty] of this.positionQtyByRound.entries()) {
      if (posQty.gt("0")) {
        remainingQtyByRound.set(roundId, posQty);
      }
    }

    // Process protective stops BEFORE take profits / limit entries on same tick (pessimistic order)
    const entries = Array.from(this.openOrders.entries()).sort(([, a], [, b]) => {
      const rank = (p: OrderPurpose) =>
        p === "HARD_STOP" || p === "TRAILING_STOP" ? 0 : p === "TAKE_PROFIT" ? 1 : 2;
      return rank(a.request.purpose) - rank(b.request.purpose);
    });

    for (const [, item] of entries) {
      const req = item.request;
      if (
        req.instrument.instrumentId === bar.instrumentId &&
        (req.purpose === "HARD_STOP" || req.purpose === "TRAILING_STOP")
      ) {
        const stopQty = dec(item.remainingQty);
        if (stopQty.gt("0")) {
          remainingQtyByRound.set(req.roundId, stopQty);
        }
      }
    }

    const closeRoundOnBar = (roundId: string): void => {
      closedRoundsThisBar.add(roundId);
      this.positionQtyByRound.delete(roundId);
      remainingQtyByRound.delete(roundId);
      for (const [otherCid, otherItem] of this.openOrders.entries()) {
        if (otherItem.request.roundId === roundId && otherItem.request.reduceOnly) {
          this.openOrders.delete(otherCid);
        }
      }
    };

    const consumeReduceOnlyQty = (
      roundId: string,
      requestedQtyStr: DecimalStr,
      clientOrderId: string,
    ): DecimalStr | null => {
      const requestedQty = dec(requestedQtyStr);
      const rem = remainingQtyByRound.get(roundId);
      if (rem === undefined) {
        return requestedQtyStr;
      }
      if (rem.lte("0")) {
        this.openOrders.delete(clientOrderId);
        return null;
      }
      const actualQty = requestedQty.gt(rem) ? rem : requestedQty;
      const nextRem = rem.minus(actualQty);
      remainingQtyByRound.set(roundId, nextRem);
      if (this.positionQtyByRound.has(roundId)) {
        if (nextRem.lte("0")) {
          this.positionQtyByRound.delete(roundId);
        } else {
          this.positionQtyByRound.set(roundId, nextRem);
        }
      }
      if (nextRem.lte("0")) {
        closeRoundOnBar(roundId);
      }
      return fmtDec(actualQty);
    };

    for (const [clientOrderId, item] of entries) {
      if (!this.openOrders.has(clientOrderId)) {
        continue;
      }
      const req = item.request;
      if (req.instrument.instrumentId !== bar.instrumentId) {
        continue;
      }
      if (tsUtc < req.tsUtc) {
        continue;
      }
      if (req.reduceOnly && closedRoundsThisBar.has(req.roundId)) {
        continue;
      }

      const spec = resolveExecutionInstrumentSpec(req.instrument);
      const startedBeforeOrder = bar.tsEvent < req.tsUtc;
      const effOpenStr = startedBeforeOrder ? bar.close : bar.open;
      const barHigh = dec(startedBeforeOrder ? bar.close : bar.high);
      const barLow = dec(startedBeforeOrder ? bar.close : bar.low);
      const barOpen = dec(effOpenStr);
      const markDec = dec(mark);

      if (req.type === "STOP_MARKET" && req.stopPrice) {
        const stopPx = dec(req.stopPrice);
        const isEntryOrder = !req.reduceOnly && (req.purpose === "ENTRY" || req.purpose === "ADD_ON");
        const triggered = isEntryOrder
          ? req.side === "BUY"
            ? barHigh.gte(stopPx)
            : barLow.lte(stopPx)
          : req.side === "SELL"
            ? barLow.lte(stopPx) || markDec.lte(stopPx)
            : barHigh.gte(stopPx) || markDec.gte(stopPx);
        if (triggered) {
          this.openOrders.delete(clientOrderId);
          if (isEntryOrder) {
            const prev = this.positionQtyByRound.get(req.roundId) ?? dec("0");
            this.positionQtyByRound.set(req.roundId, prev.plus(dec(item.remainingQty)));
          } else {
            closeRoundOnBar(req.roundId);
          }
          // Gap-through handling: if bar opens past stop, settle at effOpen + slippage
          const gapThrough =
            req.side === "SELL" ? barOpen.lt(stopPx) : barOpen.gt(stopPx);
          const refBase = gapThrough ? effOpenStr : req.stopPrice;
          const { fillPrice } = this.applySlippage(refBase, req.side, req.instrument);
          const qtyDec = dec(item.remainingQty);
          const fee = fmtDec(qtyDec.times(dec(fillPrice)).times(dec(spec.defaultTakerFeeRate)));
          const slipCost = fmtDec(
            dec(fillPrice).minus(isEntryOrder ? dec(refBase) : stopPx).abs().times(qtyDec),
          );
          fills.push({
            clientOrderId,
            subAccountId: req.subAccountId,
            roundId: req.roundId,
            instrumentId: req.instrument.instrumentId,
            side: req.side,
            purpose: req.purpose,
            fillPrice,
            fillQty: item.remainingQty,
            fee,
            feeAsset: req.instrument.quoteAsset,
            isMaker: false,
            slippageCost: slipCost,
            tsUtc,
          });
        }
      } else if (req.type === "TAKE_PROFIT_MARKET" && req.stopPrice) {
        const tpPx = dec(req.stopPrice);
        const triggered =
          req.side === "SELL" ? barHigh.gte(tpPx) : barLow.lte(tpPx);
        if (triggered) {
          this.openOrders.delete(clientOrderId);
          const fillQtyStr = req.reduceOnly
            ? consumeReduceOnlyQty(req.roundId, item.remainingQty, clientOrderId)
            : item.remainingQty;
          if (!fillQtyStr) {
            continue;
          }
          const { fillPrice } = this.applySlippage(req.stopPrice, req.side, req.instrument);
          const qtyDec = dec(fillQtyStr);
          const fee = fmtDec(qtyDec.times(dec(fillPrice)).times(dec(spec.defaultTakerFeeRate)));
          const slipCost = fmtDec(dec(fillPrice).minus(tpPx).abs().times(qtyDec));
          fills.push({
            clientOrderId,
            subAccountId: req.subAccountId,
            roundId: req.roundId,
            instrumentId: req.instrument.instrumentId,
            side: req.side,
            purpose: req.purpose,
            fillPrice,
            fillQty: fillQtyStr,
            fee,
            feeAsset: req.instrument.quoteAsset,
            isMaker: false,
            slippageCost: slipCost,
            tsUtc,
          });
        }
      } else if ((req.type === "LIMIT" || req.type === "POST_ONLY") && req.price) {
        const limitPx = dec(req.price);
        // Require strict cross-through for honest limit fills
        const crossed =
          req.side === "BUY" ? barLow.lt(limitPx) : barHigh.gt(limitPx);
        if (crossed) {
          this.openOrders.delete(clientOrderId);
          const fillQtyStr = req.reduceOnly
            ? consumeReduceOnlyQty(req.roundId, item.remainingQty, clientOrderId)
            : item.remainingQty;
          if (!fillQtyStr) {
            continue;
          }
          const gapFavor =
            req.side === "BUY" ? barOpen.lt(limitPx) : barOpen.gt(limitPx);
          const fillPrice = gapFavor ? effOpenStr : req.price;
          const qtyDec = dec(fillQtyStr);
          if (!req.reduceOnly) {
            const prev = this.positionQtyByRound.get(req.roundId) ?? dec("0");
            this.positionQtyByRound.set(req.roundId, prev.plus(qtyDec));
          }
          const fee = fmtDec(qtyDec.times(dec(fillPrice)).times(dec(spec.defaultMakerFeeRate)));
          fills.push({
            clientOrderId,
            subAccountId: req.subAccountId,
            roundId: req.roundId,
            instrumentId: req.instrument.instrumentId,
            side: req.side,
            purpose: req.purpose,
            fillPrice,
            fillQty: fillQtyStr,
            fee,
            feeAsset: req.instrument.quoteAsset,
            isMaker: true,
            slippageCost: ZERO_DEC,
            tsUtc,
          });
        }
      }
    }

    return fills;
  }

  async queryOrder(params: {
    readonly instrument: Instrument;
    readonly clientOrderId: string;
  }): Promise<VenueOrderSnapshot | null> {
    const item = this.openOrders.get(params.clientOrderId);
    if (!item) return null;
    const r = item.request;
    return {
      clientOrderId: r.clientOrderId,
      instrumentId: r.instrument.instrumentId,
      symbol: r.instrument.symbol,
      side: r.side,
      type: r.type,
      isAlgo: r.type === "STOP_MARKET" || r.type === "TAKE_PROFIT_MARKET",
      status: "OPEN",
      qty: r.qty,
      filledQty: ZERO_DEC,
      ...(r.price ? { price: r.price } : {}),
      ...(r.stopPrice ? { stopPrice: r.stopPrice } : {}),
      reduceOnly: r.reduceOnly,
      updatedTs: r.tsUtc,
    };
  }

  async queryOpenOrders(instrument?: Instrument): Promise<readonly VenueOrderSnapshot[]> {
    const out: VenueOrderSnapshot[] = [];
    for (const item of this.openOrders.values()) {
      const r = item.request;
      if (instrument && r.instrument.instrumentId !== instrument.instrumentId) continue;
      if (r.type === "STOP_MARKET" || r.type === "TAKE_PROFIT_MARKET") continue;
      out.push({
        clientOrderId: r.clientOrderId,
        instrumentId: r.instrument.instrumentId,
        symbol: r.instrument.symbol,
        side: r.side,
        type: r.type,
        isAlgo: false,
        status: "OPEN",
        qty: r.qty,
        filledQty: ZERO_DEC,
        ...(r.price ? { price: r.price } : {}),
        reduceOnly: r.reduceOnly,
        updatedTs: r.tsUtc,
      });
    }
    return out;
  }

  async queryOpenAlgoOrders(instrument?: Instrument): Promise<readonly VenueOrderSnapshot[]> {
    const out: VenueOrderSnapshot[] = [];
    for (const item of this.openOrders.values()) {
      const r = item.request;
      if (instrument && r.instrument.instrumentId !== instrument.instrumentId) continue;
      if (r.type !== "STOP_MARKET" && r.type !== "TAKE_PROFIT_MARKET") continue;
      out.push({
        clientOrderId: r.clientOrderId,
        instrumentId: r.instrument.instrumentId,
        symbol: r.instrument.symbol,
        side: r.side,
        type: r.type,
        isAlgo: true,
        status: "OPEN",
        qty: r.qty,
        filledQty: ZERO_DEC,
        ...(r.stopPrice ? { stopPrice: r.stopPrice } : {}),
        reduceOnly: r.reduceOnly,
        updatedTs: r.tsUtc,
      });
    }
    return out;
  }

  async queryPositions(): Promise<readonly VenuePositionSnapshot[]> {
    return [];
  }

  async queryBalances(): Promise<readonly VenueBalanceSnapshot[]> {
    return [];
  }
}
