import { createHmac } from "node:crypto";
import {
  assertDecimalStr,
  type DecimalStr,
  type ExecutionOrderStatus,
  type Instrument,
  type LeverageBracket,
  type MarginMode,
  type OrderSide,
  type OrderType,
} from "@talaria/types";
import {
  dec,
  fmtDec,
  normalizeApiDecimalStr,
  ZERO_DEC,
} from "./decimal-math.js";
import type {
  ExecutionVenuePort,
  VenueBalanceSnapshot,
  VenueCancelAck,
  VenueFundingSnapshot,
  VenueOrderAck,
  VenueOrderSnapshot,
  VenuePositionSnapshot,
  VenueSubmitOrderRequest,
} from "./venue-port.js";

export interface BinanceFuturesAdapterOptions {
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly recvWindow?: number;
  readonly timeoutMs?: number;
  readonly symbolToInstrumentId?: (symbol: string) => string;
}

export interface BinancePrivateStreamEvent {
  readonly kind: "ORDER_TRADE_UPDATE" | "ALGO_UPDATE" | "ACCOUNT_UPDATE" | "UNKNOWN";
  readonly tsUtc: number;
  readonly orderUpdate?: {
    readonly clientOrderId: string;
    readonly exchangeOrderId?: string;
    readonly algoOrderId?: string;
    readonly symbol: string;
    readonly side: OrderSide;
    readonly status: ExecutionOrderStatus;
    readonly avgPrice: DecimalStr;
    readonly lastFilledQty: DecimalStr;
    readonly cumFilledQty: DecimalStr;
    readonly fee: DecimalStr;
    readonly feeAsset: string;
    readonly realizedPnl: DecimalStr;
    readonly isMaker: boolean;
  };
  readonly accountUpdate?: {
    readonly balances: readonly { readonly asset: string; readonly walletBalance: DecimalStr }[];
    readonly positions: readonly {
      readonly symbol: string;
      readonly qty: DecimalStr;
      readonly entryPrice: DecimalStr;
      readonly unrealizedPnl: DecimalStr;
    }[];
  };
}

function toBinanceRawSymbol(instrument: Instrument): string {
  return `${instrument.baseAsset}${instrument.quoteAsset}`.toUpperCase();
}

function mapBinanceOrderStatus(raw: string): ExecutionOrderStatus {
  switch (raw.toUpperCase()) {
    case "NEW":
    case "ACTIVE":
      return "OPEN";
    case "PARTIALLY_FILLED":
      return "PARTIALLY_FILLED";
    case "FILLED":
    case "TRIGGERED":
      return "FILLED";
    case "CANCELED":
    case "CANCELLED":
      return "CANCELLED";
    case "REJECTED":
      return "REJECTED";
    case "EXPIRED":
    case "EXPIRED_IN_MATCH":
      return "EXPIRED";
    default:
      return "UNKNOWN";
  }
}

export function parseBinancePrivateStreamEvent(raw: unknown): BinancePrivateStreamEvent {
  if (!raw || typeof raw !== "object") {
    return { kind: "UNKNOWN", tsUtc: 0 };
  }
  const msg = raw as Record<string, unknown>;
  const eventType = String(msg.e ?? "");
  const tsUtc = typeof msg.E === "number" ? msg.E : 0;

  if (eventType === "ORDER_TRADE_UPDATE") {
    const o = (msg.o ?? {}) as Record<string, unknown>;
    return {
      kind: "ORDER_TRADE_UPDATE",
      tsUtc,
      orderUpdate: {
        clientOrderId: String(o.c ?? ""),
        exchangeOrderId: o.i !== undefined ? String(o.i) : undefined,
        symbol: String(o.s ?? ""),
        side: String(o.S ?? "BUY") === "SELL" ? "SELL" : "BUY",
        status: mapBinanceOrderStatus(String(o.X ?? "")),
        avgPrice: normalizeApiDecimalStr(o.ap ?? o.L ?? "0"),
        lastFilledQty: normalizeApiDecimalStr(o.l ?? "0"),
        cumFilledQty: normalizeApiDecimalStr(o.z ?? "0"),
        fee: normalizeApiDecimalStr(o.n ?? "0"),
        feeAsset: String(o.N ?? "USDT"),
        realizedPnl: normalizeApiDecimalStr(o.rp ?? "0"),
        isMaker: o.m === true,
      },
    };
  }

  if (eventType === "ALGO_UPDATE") {
    const o = (msg.o ?? {}) as Record<string, unknown>;
    return {
      kind: "ALGO_UPDATE",
      tsUtc,
      orderUpdate: {
        clientOrderId: String(o.caid ?? o.c ?? ""),
        algoOrderId: o.aid !== undefined ? String(o.aid) : undefined,
        exchangeOrderId: o.actualOrderId !== undefined ? String(o.actualOrderId) : undefined,
        symbol: String(o.s ?? ""),
        side: String(o.S ?? "SELL") === "BUY" ? "BUY" : "SELL",
        status: mapBinanceOrderStatus(String(o.X ?? o.algoStatus ?? "NEW")),
        avgPrice: normalizeApiDecimalStr(o.ap ?? o.tp ?? "0"),
        lastFilledQty: normalizeApiDecimalStr(o.q ?? "0"),
        cumFilledQty: normalizeApiDecimalStr(o.aq ?? "0"),
        fee: ZERO_DEC,
        feeAsset: "USDT",
        realizedPnl: ZERO_DEC,
        isMaker: false,
      },
    };
  }

  if (eventType === "ACCOUNT_UPDATE") {
    const a = (msg.a ?? {}) as Record<string, unknown>;
    const rawBalances = Array.isArray(a.B) ? (a.B as Record<string, unknown>[]) : [];
    const rawPositions = Array.isArray(a.P) ? (a.P as Record<string, unknown>[]) : [];
    return {
      kind: "ACCOUNT_UPDATE",
      tsUtc,
      accountUpdate: {
        balances: rawBalances.map((b) => ({
          asset: String(b.a ?? "USDT"),
          walletBalance: normalizeApiDecimalStr(b.wb ?? "0"),
        })),
        positions: rawPositions.map((p) => ({
          symbol: String(p.s ?? ""),
          qty: normalizeApiDecimalStr(p.pa ?? "0"),
          entryPrice: normalizeApiDecimalStr(p.ep ?? "0"),
          unrealizedPnl: normalizeApiDecimalStr(p.up ?? "0"),
        })),
      },
    };
  }

  return { kind: "UNKNOWN", tsUtc };
}

export class BinanceFuturesExecutionAdapter implements ExecutionVenuePort {
  readonly venue = "binance";
  readonly isLive = true;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly recvWindow: number;
  private readonly timeoutMs: number;
  private readonly symbolToInstrumentId: (symbol: string) => string;

  constructor(options: BinanceFuturesAdapterOptions) {
    this.apiKey = options.apiKey;
    this.apiSecret = options.apiSecret;
    this.baseUrl = (options.baseUrl ?? "https://fapi.binance.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.recvWindow = options.recvWindow ?? 5000;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.symbolToInstrumentId =
      options.symbolToInstrumentId ??
      ((symbol) => {
        if (symbol.endsWith("USDT")) {
          const base = symbol.slice(0, symbol.length - 4);
          return `BINANCE:${base}-USDT-PERP`;
        }
        return `BINANCE:${symbol}`;
      });
  }

  private signQuery(params: Record<string, string>): string {
    const qs = new URLSearchParams(params).toString();
    const signature = createHmac("sha256", this.apiSecret).update(qs).digest("hex");
    return `${qs}&signature=${signature}`;
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "DELETE",
    endpoint: string,
    params: Record<string, string> = {},
  ): Promise<T> {
    const signedParams = {
      ...params,
      timestamp: String(this.now()),
      recvWindow: String(this.recvWindow),
    };
    const signedQuery = this.signQuery(signedParams);
    const url =
      method === "POST"
        ? `${this.baseUrl}${endpoint}`
        : `${this.baseUrl}${endpoint}?${signedQuery}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method,
        headers: {
          "X-MBX-APIKEY": this.apiKey,
          ...(method === "POST"
            ? { "Content-Type": "application/x-www-form-urlencoded" }
            : {}),
        },
        ...(method === "POST" ? { body: signedQuery } : {}),
        signal: controller.signal,
      });
      const text = await response.text();
      let json: unknown;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = { msg: text };
      }
      if (!response.ok) {
        const msg =
          typeof (json as { msg?: unknown })?.msg === "string"
            ? (json as { msg: string }).msg
            : `HTTP ${response.status}`;
        const err = new Error(`Binance ${endpoint} failed (${response.status}): ${msg}`) as Error & {
          status?: number;
          definiteReject?: boolean;
        };
        err.status = response.status;
        err.definiteReject = response.status >= 400 && response.status < 500 && response.status !== 429 && response.status !== 418;
        throw err;
      }
      return json as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async ensureMarginAndLeverage(
    instrument: Instrument,
    marginMode: MarginMode,
    leverage: number,
  ): Promise<void> {
    const symbol = toBinanceRawSymbol(instrument);
    try {
      await this.requestJson("POST", "/fapi/v1/marginType", {
        symbol,
        marginType: marginMode === "cross" ? "CROSSED" : "ISOLATED",
      });
    } catch {
      // Binance returns -4046 "No need to change margin type." when already set
    }
    await this.requestJson("POST", "/fapi/v1/leverage", {
      symbol,
      leverage: String(leverage),
    });
  }

  async submitOrder(request: VenueSubmitOrderRequest): Promise<VenueOrderAck> {
    const symbol = toBinanceRawSymbol(request.instrument);
    const isConditional =
      request.type === "STOP_MARKET" || request.type === "TAKE_PROFIT_MARKET";

    if (isConditional) {
      // Strictly route conditional orders to Binance Algo Order Service (/fapi/v1/algoOrder)
      // to prevent -4120 STOP_ORDER_SWITCH_ALGO error on /fapi/v1/order.
      const res = await this.requestJson<Record<string, unknown>>("POST", "/fapi/v1/algoOrder", {
        algoType: "CONDITIONAL",
        symbol,
        side: request.side,
        positionSide: "BOTH",
        type: request.type,
        quantity: request.qty,
        triggerPrice: request.stopPrice ?? request.price ?? ZERO_DEC,
        workingType: request.reduceOnly ? "MARK_PRICE" : "CONTRACT_PRICE",
        reduceOnly: request.reduceOnly ? "true" : "false",
        clientAlgoId: request.clientOrderId,
      });
      return {
        clientOrderId: String(res.clientAlgoId ?? request.clientOrderId),
        algoOrderId: res.algoId !== undefined ? String(res.algoId) : undefined,
        status: mapBinanceOrderStatus(String(res.algoStatus ?? "NEW")),
        filledQty: ZERO_DEC,
        fee: ZERO_DEC,
        feeAsset: request.instrument.quoteAsset,
        isMaker: false,
        tsUtc: this.now(),
      };
    }

    const params: Record<string, string> = {
      symbol,
      side: request.side,
      positionSide: "BOTH",
      type: request.type === "POST_ONLY" ? "LIMIT" : request.type,
      quantity: request.qty,
      newClientOrderId: request.clientOrderId,
      newOrderRespType: "RESULT",
      ...(request.reduceOnly ? { reduceOnly: "true" } : {}),
    };
    if (request.type === "LIMIT" || request.type === "POST_ONLY") {
      params.price = request.price ?? ZERO_DEC;
      params.timeInForce = request.postOnly || request.type === "POST_ONLY" ? "GTX" : "GTC";
    }
    const res = await this.requestJson<Record<string, unknown>>("POST", "/fapi/v1/order", params);
    const status = mapBinanceOrderStatus(String(res.status ?? "NEW"));
    const filledQty = normalizeApiDecimalStr(res.executedQty ?? "0");
    const avgFillPrice =
      res.avgPrice && dec(normalizeApiDecimalStr(res.avgPrice)).gt("0")
        ? normalizeApiDecimalStr(res.avgPrice)
        : undefined;
    return {
      clientOrderId: String(res.clientOrderId ?? request.clientOrderId),
      exchangeOrderId: res.orderId !== undefined ? String(res.orderId) : undefined,
      status,
      filledQty,
      ...(avgFillPrice ? { avgFillPrice } : {}),
      fee: ZERO_DEC,
      feeAsset: request.instrument.quoteAsset,
      isMaker: request.postOnly || request.type === "POST_ONLY",
      tsUtc: typeof res.updateTime === "number" ? res.updateTime : this.now(),
    };
  }

  async cancelOrder(params: {
    readonly instrument: Instrument;
    readonly clientOrderId: string;
    readonly exchangeOrderId?: string;
    readonly algoOrderId?: string;
    readonly isAlgo?: boolean;
  }): Promise<VenueCancelAck> {
    const symbol = toBinanceRawSymbol(params.instrument);
    if (params.isAlgo || params.algoOrderId) {
      await this.requestJson("DELETE", "/fapi/v1/algoOrder", {
        symbol,
        ...(params.algoOrderId
          ? { algoId: params.algoOrderId }
          : { clientAlgoId: params.clientOrderId }),
      });
    } else {
      await this.requestJson("DELETE", "/fapi/v1/order", {
        symbol,
        ...(params.exchangeOrderId
          ? { orderId: params.exchangeOrderId }
          : { origClientOrderId: params.clientOrderId }),
      });
    }
    return {
      clientOrderId: params.clientOrderId,
      cancelled: true,
      tsUtc: this.now(),
    };
  }

  async replaceStopOrder(params: {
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
  }): Promise<VenueOrderAck> {
    // Binance algo orders do not support in-place stop price modification -> cancel & recreate
    if (params.oldAlgoOrderId || params.oldClientOrderId) {
      try {
        await this.cancelOrder({
          instrument: params.instrument,
          clientOrderId: params.oldClientOrderId ?? "",
          algoOrderId: params.oldAlgoOrderId,
          isAlgo: true,
        });
      } catch {
        // Ignore if already triggered or absent
      }
    }
    return this.submitOrder({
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
  }

  async queryOrder(params: {
    readonly instrument: Instrument;
    readonly clientOrderId: string;
    readonly isAlgo?: boolean;
  }): Promise<VenueOrderSnapshot | null> {
    const symbol = toBinanceRawSymbol(params.instrument);
    try {
      if (params.isAlgo) {
        const res = await this.requestJson<Record<string, unknown>>("GET", "/fapi/v1/algoOrder", {
          symbol,
          clientAlgoId: params.clientOrderId,
        });
        return {
          clientOrderId: String(res.clientAlgoId ?? params.clientOrderId),
          algoOrderId: res.algoId !== undefined ? String(res.algoId) : undefined,
          instrumentId: params.instrument.instrumentId,
          symbol: params.instrument.symbol,
          side: String(res.side ?? "SELL") === "BUY" ? "BUY" : "SELL",
          type: (String(res.orderType ?? res.type ?? "STOP_MARKET") as OrderType),
          isAlgo: true,
          status: mapBinanceOrderStatus(String(res.algoStatus ?? "NEW")),
          qty: normalizeApiDecimalStr(res.quantity ?? "0"),
          filledQty: normalizeApiDecimalStr(res.executedQty ?? "0"),
          stopPrice: normalizeApiDecimalStr(res.triggerPrice ?? "0"),
          reduceOnly: res.reduceOnly === true || res.reduceOnly === "true",
          updatedTs: typeof res.updateTime === "number" ? res.updateTime : this.now(),
        };
      }
      const res = await this.requestJson<Record<string, unknown>>("GET", "/fapi/v1/order", {
        symbol,
        origClientOrderId: params.clientOrderId,
      });
      return {
        clientOrderId: String(res.clientOrderId ?? params.clientOrderId),
        exchangeOrderId: res.orderId !== undefined ? String(res.orderId) : undefined,
        instrumentId: params.instrument.instrumentId,
        symbol: params.instrument.symbol,
        side: String(res.side ?? "BUY") === "SELL" ? "SELL" : "BUY",
        type: String(res.type ?? "LIMIT") as OrderType,
        isAlgo: false,
        status: mapBinanceOrderStatus(String(res.status ?? "NEW")),
        qty: normalizeApiDecimalStr(res.origQty ?? "0"),
        filledQty: normalizeApiDecimalStr(res.executedQty ?? "0"),
        ...(res.price ? { price: normalizeApiDecimalStr(res.price) } : {}),
        ...(res.avgPrice ? { avgFillPrice: normalizeApiDecimalStr(res.avgPrice) } : {}),
        reduceOnly: res.reduceOnly === true || res.reduceOnly === "true",
        updatedTs: typeof res.updateTime === "number" ? res.updateTime : this.now(),
      };
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status === 400 || status === 404) {
        return null;
      }
      throw error;
    }
  }

  async queryOpenOrders(instrument?: Instrument): Promise<readonly VenueOrderSnapshot[]> {
    const params: Record<string, string> = instrument
      ? { symbol: toBinanceRawSymbol(instrument) }
      : {};
    const rows = await this.requestJson<Record<string, unknown>[]>("GET", "/fapi/v1/openOrders", params);
    if (!Array.isArray(rows)) {
      throw new Error("Invalid Binance /fapi/v1/openOrders response");
    }
    return rows.map((res) => {
      const rawSym = String(res.symbol ?? "");
      return {
        clientOrderId: String(res.clientOrderId ?? ""),
        exchangeOrderId: res.orderId !== undefined ? String(res.orderId) : undefined,
        instrumentId: instrument?.instrumentId ?? this.symbolToInstrumentId(rawSym),
        symbol: instrument?.symbol ?? rawSym,
        side: String(res.side ?? "BUY") === "SELL" ? "SELL" : "BUY",
        type: String(res.type ?? "LIMIT") as OrderType,
        isAlgo: false,
        status: mapBinanceOrderStatus(String(res.status ?? "NEW")),
        qty: normalizeApiDecimalStr(res.origQty ?? "0"),
        filledQty: normalizeApiDecimalStr(res.executedQty ?? "0"),
        ...(res.price ? { price: normalizeApiDecimalStr(res.price) } : {}),
        reduceOnly: res.reduceOnly === true || res.reduceOnly === "true",
        updatedTs: typeof res.updateTime === "number" ? res.updateTime : this.now(),
      };
    });
  }

  async queryOpenAlgoOrders(instrument?: Instrument): Promise<readonly VenueOrderSnapshot[]> {
    const params: Record<string, string> = instrument
      ? { symbol: toBinanceRawSymbol(instrument) }
      : {};
    const rows = await this.requestJson<Record<string, unknown>[]>(
      "GET",
      "/fapi/v1/openAlgoOrders",
      params,
    );
    if (!Array.isArray(rows)) {
      throw new Error("Invalid Binance /fapi/v1/openAlgoOrders response");
    }
    return rows.map((res) => {
      const rawSym = String(res.symbol ?? "");
      return {
        clientOrderId: String(res.clientAlgoId ?? ""),
        algoOrderId: res.algoId !== undefined ? String(res.algoId) : undefined,
        instrumentId: instrument?.instrumentId ?? this.symbolToInstrumentId(rawSym),
        symbol: instrument?.symbol ?? rawSym,
        side: String(res.side ?? "SELL") === "BUY" ? "BUY" : "SELL",
        type: String(res.orderType ?? res.type ?? "STOP_MARKET") as OrderType,
        isAlgo: true,
        status: mapBinanceOrderStatus(String(res.algoStatus ?? "NEW")),
        qty: normalizeApiDecimalStr(res.quantity ?? "0"),
        filledQty: ZERO_DEC,
        stopPrice: normalizeApiDecimalStr(res.triggerPrice ?? "0"),
        reduceOnly: res.reduceOnly === true || res.reduceOnly === "true",
        updatedTs: typeof res.updateTime === "number" ? res.updateTime : this.now(),
      };
    });
  }

  async queryPositions(instrument?: Instrument): Promise<readonly VenuePositionSnapshot[]> {
    const params: Record<string, string> = instrument
      ? { symbol: toBinanceRawSymbol(instrument) }
      : {};
    const rows = await this.requestJson<Record<string, unknown>[]>(
      "GET",
      "/fapi/v2/positionRisk",
      params,
    );
    if (!Array.isArray(rows)) {
      throw new Error("Invalid Binance /fapi/v2/positionRisk response");
    }
    const out: VenuePositionSnapshot[] = [];
    for (const row of rows) {
      if (row.positionAmt === undefined) {
        throw new Error("Binance positionRisk row missing required positionAmt");
      }
      const amt = normalizeApiDecimalStr(row.positionAmt);
      const amtDec = dec(amt);
      if (amtDec.isZero()) {
        continue;
      }
      const rawSym = String(row.symbol ?? "");
      out.push({
        instrumentId: instrument?.instrumentId ?? this.symbolToInstrumentId(rawSym),
        symbol: instrument?.symbol ?? rawSym,
        direction: amtDec.gt("0") ? "long" : "short",
        qty: fmtDec(amtDec.abs()),
        entryAvgPrice: normalizeApiDecimalStr(row.entryPrice ?? "0"),
        markPrice: normalizeApiDecimalStr(row.markPrice ?? "0"),
        unrealizedPnl: normalizeApiDecimalStr(row.unRealizedProfit ?? "0"),
        marginMode: String(row.marginType ?? "isolated").toLowerCase() === "cross" ? "cross" : "isolated",
        leverage: Number.parseInt(String(row.leverage ?? "1"), 10) || 1,
        updatedTs: typeof row.updateTime === "number" ? row.updateTime : this.now(),
      });
    }
    return out;
  }

  async queryBalances(): Promise<readonly VenueBalanceSnapshot[]> {
    const rows = await this.requestJson<Record<string, unknown>[]>("GET", "/fapi/v2/balance");
    if (!Array.isArray(rows)) {
      throw new Error("Invalid Binance /fapi/v2/balance response");
    }
    return rows.map((row) => ({
      asset: String(row.asset ?? "USDT"),
      available: normalizeApiDecimalStr(row.availableBalance ?? "0"),
      walletBalance: normalizeApiDecimalStr(row.balance ?? "0"),
      unrealizedPnl: normalizeApiDecimalStr(row.crossUnPnl ?? "0"),
    }));
  }

  async queryFundingHistory(sinceTs?: number): Promise<readonly VenueFundingSnapshot[]> {
    const params: Record<string, string> = {
      incomeType: "FUNDING_FEE",
      limit: "100",
      ...(sinceTs !== undefined ? { startTime: String(sinceTs) } : {}),
    };
    const rows = await this.requestJson<Record<string, unknown>[]>("GET", "/fapi/v1/income", params);
    if (!Array.isArray(rows)) {
      throw new Error("Invalid Binance /fapi/v1/income response");
    }
    return rows.map((row) => {
      const rawSym = String(row.symbol ?? "");
      return {
        fundingId: String(row.tranId ?? `${rawSym}-${row.time}`),
        instrumentId: this.symbolToInstrumentId(rawSym),
        symbol: rawSym,
        amount: normalizeApiDecimalStr(row.income ?? "0"),
        asset: String(row.asset ?? "USDT"),
        tsUtc: typeof row.time === "number" ? row.time : this.now(),
      };
    });
  }

  async queryLeverageBrackets(instrument: Instrument): Promise<readonly LeverageBracket[]> {
    const symbol = toBinanceRawSymbol(instrument);
    const rows = await this.requestJson<Record<string, unknown>[]>(
      "GET",
      "/fapi/v1/leverageBracket",
      { symbol },
    );
    const first = Array.isArray(rows) ? rows[0] : undefined;
    const rawBrackets = Array.isArray(first?.brackets)
      ? (first.brackets as Record<string, unknown>[])
      : [];
    return rawBrackets.map((b) => ({
      bracket: Number.parseInt(String(b.bracket ?? "1"), 10),
      initialLeverage: Number.parseInt(String(b.initialLeverage ?? "20"), 10),
      notionalFloor: normalizeApiDecimalStr(b.notionalFloor ?? "0"),
      notionalCap: normalizeApiDecimalStr(b.notionalCap ?? "50000"),
      maintMarginRatio: normalizeApiDecimalStr(b.maintMarginRatio ?? "0.004"),
      cum: normalizeApiDecimalStr(b.cum ?? "0"),
    }));
  }
}
