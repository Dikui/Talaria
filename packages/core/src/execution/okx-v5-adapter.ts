import { createHmac } from "node:crypto";
import {
  assertDecimalStr,
  type DecimalStr,
  type ExecutionOrderStatus,
  type Instrument,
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

export interface OkxV5AdapterOptions {
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly passphrase: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly simulated?: boolean;
  readonly symbolToInstrumentId?: (instId: string) => string;
}

export interface OkxPrivateStreamEvent {
  readonly channel: "orders" | "orders-algo" | "positions" | "account" | "unknown";
  readonly tsUtc: number;
  readonly orders?: readonly {
    readonly clientOrderId: string;
    readonly exchangeOrderId?: string;
    readonly algoOrderId?: string;
    readonly instId: string;
    readonly side: OrderSide;
    readonly status: ExecutionOrderStatus;
    readonly fillPrice: DecimalStr;
    readonly fillQtyContracts: DecimalStr;
    readonly fee: DecimalStr;
    readonly feeAsset: string;
    readonly realizedPnl: DecimalStr;
  }[];
  readonly positions?: readonly {
    readonly instId: string;
    readonly contracts: DecimalStr;
    readonly avgPrice: DecimalStr;
    readonly markPrice: DecimalStr;
    readonly mgnRatio: DecimalStr;
    readonly fundingFee: DecimalStr;
    readonly unrealizedPnl: DecimalStr;
  }[];
  readonly account?: {
    readonly totalEq: DecimalStr;
    readonly details: readonly {
      readonly ccy: string;
      readonly availBal: DecimalStr;
      readonly eq: DecimalStr;
    }[];
  };
}

function toOkxInstId(instrument: Instrument): string {
  const base = instrument.baseAsset.toUpperCase();
  const quote = instrument.quoteAsset.toUpperCase();
  return instrument.contractType === "perpetual"
    ? `${base}-${quote}-SWAP`
    : `${base}-${quote}`;
}

function parseOkxAlgoRowFields(
  row: Record<string, unknown>,
  orderRef: string,
  nowTs: number,
): {
  readonly side: OrderSide;
  readonly qtyContracts: DecimalStr;
  readonly stopPrice: DecimalStr;
  readonly type: OrderType;
  readonly reduceOnly: boolean;
  readonly updatedTs: number;
} {
  const rawSide = typeof row.side === "string" ? row.side.trim().toUpperCase() : "";
  if (rawSide !== "BUY" && rawSide !== "SELL") {
    throw new Error(
      `OKX algo order row has missing or invalid side '${String(row.side ?? "")}' for ${orderRef}`,
    );
  }
  if (row.sz === undefined || row.sz === null || String(row.sz).trim() === "") {
    throw new Error(`OKX algo order row missing sz for ${orderRef}`);
  }
  const qtyContracts = normalizeApiDecimalStr(row.sz);
  if (!dec(qtyContracts).gt("0")) {
    throw new Error(`OKX algo order row has non-positive sz=${qtyContracts} for ${orderRef}`);
  }
  const hasTriggerPx =
    row.triggerPx !== undefined && row.triggerPx !== null && String(row.triggerPx).trim() !== "";
  const hasSlPx =
    row.slTriggerPx !== undefined &&
    row.slTriggerPx !== null &&
    String(row.slTriggerPx).trim() !== "";
  const hasTpPx =
    row.tpTriggerPx !== undefined &&
    row.tpTriggerPx !== null &&
    String(row.tpTriggerPx).trim() !== "";
  const rawTrigger = hasTriggerPx
    ? row.triggerPx
    : hasSlPx
      ? row.slTriggerPx
      : hasTpPx
        ? row.tpTriggerPx
        : undefined;
  if (rawTrigger === undefined) {
    throw new Error(`OKX algo order row missing trigger price for ${orderRef}`);
  }
  const stopPrice = normalizeApiDecimalStr(rawTrigger);
  if (!dec(stopPrice).gt("0")) {
    throw new Error(
      `OKX algo order row has non-positive trigger price=${stopPrice} for ${orderRef}`,
    );
  }
  const ordTypeLower = typeof row.ordType === "string" ? row.ordType.trim().toLowerCase() : "";
  if (ordTypeLower !== "" && ordTypeLower !== "conditional" && ordTypeLower !== "trigger") {
    throw new Error(
      `OKX algo order row has unsupported ordType='${String(row.ordType)}' for ${orderRef}`,
    );
  }
  const type: OrderType =
    hasTpPx && !hasSlPx && !hasTriggerPx ? "TAKE_PROFIT_MARKET" : "STOP_MARKET";
  const updatedTs = row.uTime ? Number.parseInt(String(row.uTime), 10) : nowTs;
  return {
    side: rawSide,
    qtyContracts,
    stopPrice,
    type,
    reduceOnly: row.reduceOnly === true || row.reduceOnly === "true",
    updatedTs: Number.isFinite(updatedTs) ? updatedTs : nowTs,
  };
}

function parseRequiredNonNegDecimal(
  raw: unknown,
  fieldName: string,
  orderLabel: string,
): DecimalStr {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    throw new Error(
      `OKX order query missing required ${fieldName} for ${orderLabel}; treating as ambiguous`,
    );
  }
  const parsed = normalizeApiDecimalStr(raw);
  if (dec(parsed).lt("0")) {
    throw new Error(
      `OKX order query returned negative ${fieldName}=${parsed} for ${orderLabel}; treating as ambiguous`,
    );
  }
  return parsed;
}

function validateOkxSizeStateInvariants(params: {
  readonly label: string;
  readonly orderRef: string;
  readonly status: ExecutionOrderStatus;
  readonly qtyContracts: DecimalStr;
  readonly filledContracts: DecimalStr;
}): void {
  const { label, orderRef, status, qtyContracts, filledContracts } = params;
  if (!dec(qtyContracts).gt("0")) {
    throw new Error(
      `OKX ${label} query returned non-positive sz (${qtyContracts}) for ${orderRef}`,
    );
  }
  if (dec(filledContracts).gt(dec(qtyContracts))) {
    throw new Error(
      `OKX ${label} query returned filledQty (${filledContracts}) > sz (${qtyContracts}) for ${orderRef}`,
    );
  }
  if (status === "OPEN" && dec(filledContracts).gt("0")) {
    throw new Error(
      `OKX ${label} query returned inconsistent state=OPEN with filledQty=${filledContracts} for ${orderRef}`,
    );
  }
  if (status === "FILLED" && !dec(filledContracts).eq(dec(qtyContracts))) {
    throw new Error(
      `OKX ${label} query returned inconsistent state=FILLED with filledQty=${filledContracts} != sz=${qtyContracts} for ${orderRef}`,
    );
  }
  if (
    status === "PARTIALLY_FILLED" &&
    (!dec(filledContracts).gt("0") || !dec(filledContracts).lt(dec(qtyContracts)))
  ) {
    throw new Error(
      `OKX ${label} query returned inconsistent state=PARTIALLY_FILLED with filledQty=${filledContracts} for sz=${qtyContracts} (${orderRef})`,
    );
  }
}

function parseAndValidateOkxAlgoStateAndFills(params: {
  readonly row: Record<string, unknown>;
  readonly orderRef: string;
  readonly qtyContracts: DecimalStr;
  readonly instrument?: Instrument;
  readonly label: string;
  readonly statusOverride?: ExecutionOrderStatus;
}): {
  readonly status: ExecutionOrderStatus;
  readonly filledQty: DecimalStr;
  readonly avgFillPrice?: DecimalStr;
} {
  const { row, orderRef, qtyContracts, instrument, label } = params;
  let status: ExecutionOrderStatus;
  if (params.statusOverride !== undefined) {
    status = params.statusOverride;
  } else {
    if (typeof row.state !== "string" || row.state.trim() === "") {
      throw new Error(
        `OKX ${label} row missing required state for ${orderRef}; treating as ambiguous`,
      );
    }
    status = mapOkxState(row.state.trim());
    if (status === "UNKNOWN") {
      throw new Error(
        `OKX ${label} row has unrecognized state='${row.state}' for ${orderRef}; treating as ambiguous`,
      );
    }
  }
  const rawAlgoFill = row.actualSz ?? row.accFillSz ?? row.fillSz;
  const hasFillField =
    rawAlgoFill !== undefined && rawAlgoFill !== null && String(rawAlgoFill).trim() !== "";
  const filledContracts = hasFillField
    ? parseRequiredNonNegDecimal(rawAlgoFill, "actualSz/accFillSz/fillSz", orderRef)
    : ZERO_DEC;
  validateOkxSizeStateInvariants({
    label,
    orderRef,
    status,
    qtyContracts,
    filledContracts,
  });
  const filledQty = okxContractsToCoins(filledContracts, instrument);
  let avgFillPrice: DecimalStr | undefined;
  if (
    status === "FILLED" ||
    status === "PARTIALLY_FILLED" ||
    dec(filledQty).gt("0")
  ) {
    if (!dec(filledQty).gt("0")) {
      throw new Error(
        `OKX ${label} returned non-positive filledQty (${filledQty}) for state=${status} (${orderRef})`,
      );
    }
    const rawAvgPx = row.actualPx ?? row.avgPx ?? row.fillPx;
    const parsedPx = parseRequiredNonNegDecimal(rawAvgPx, "actualPx/avgPx/fillPx", orderRef);
    if (!dec(parsedPx).gt("0")) {
      throw new Error(
        `OKX ${label} returned non-positive avgPx (${parsedPx}) for state=${status} (${orderRef})`,
      );
    }
    avgFillPrice = parsedPx;
  }
  return {
    status,
    filledQty,
    ...(avgFillPrice ? { avgFillPrice } : {}),
  };
}

function mapOkxState(state: string): ExecutionOrderStatus {
  switch (state.toLowerCase()) {
    case "live":
    case "effective":
      return "OPEN";
    case "partially_filled":
    case "partially_effective":
      return "PARTIALLY_FILLED";
    case "filled":
      return "FILLED";
    case "canceled":
    case "cancelled":
      return "CANCELLED";
    case "order_failed":
    case "pause":
      return "REJECTED";
    default:
      return "UNKNOWN";
  }
}

export function coinsToOkxContracts(qtyCoins: DecimalStr, instrument: Instrument): DecimalStr {
  const ctVal = dec(instrument.contractSize ?? "1");
  return fmtDec(dec(qtyCoins).dividedBy(ctVal));
}

export function okxContractsToCoins(contracts: DecimalStr, instrument?: Instrument): DecimalStr {
  const ctVal = dec(instrument?.contractSize ?? "1");
  return fmtDec(dec(contracts).times(ctVal));
}

export function parseOkxPrivateStreamEvent(raw: unknown): OkxPrivateStreamEvent {
  if (!raw || typeof raw !== "object") {
    return { channel: "unknown", tsUtc: 0 };
  }
  const msg = raw as Record<string, unknown>;
  const arg = (msg.arg ?? {}) as Record<string, unknown>;
  const channel = String(arg.channel ?? "");
  const rows = Array.isArray(msg.data) ? (msg.data as Record<string, unknown>[]) : [];

  if (channel === "orders" || channel === "orders-algo") {
    return {
      channel,
      tsUtc: rows[0]?.uTime ? Number.parseInt(String(rows[0].uTime), 10) : 0,
      orders: rows.map((r) => ({
        clientOrderId: String(r.clOrdId ?? r.algoClOrdId ?? ""),
        exchangeOrderId: r.ordId !== undefined ? String(r.ordId) : undefined,
        algoOrderId: r.algoId !== undefined ? String(r.algoId) : undefined,
        instId: String(r.instId ?? ""),
        side: String(r.side ?? "buy").toUpperCase() === "SELL" ? "SELL" : "BUY",
        status: mapOkxState(String(r.state ?? "live")),
        fillPrice: normalizeApiDecimalStr(r.fillPx ?? r.avgPx ?? "0"),
        fillQtyContracts: normalizeApiDecimalStr(r.accFillSz ?? r.sz ?? "0"),
        fee: normalizeApiDecimalStr(r.fee ?? "0"),
        feeAsset: String(r.feeCcy ?? "USDT"),
        realizedPnl: normalizeApiDecimalStr(r.pnl ?? "0"),
      })),
    };
  }

  if (channel === "positions") {
    return {
      channel: "positions",
      tsUtc: rows[0]?.uTime ? Number.parseInt(String(rows[0].uTime), 10) : 0,
      positions: rows.map((r) => ({
        instId: String(r.instId ?? ""),
        contracts: normalizeApiDecimalStr(r.pos ?? "0"),
        avgPrice: normalizeApiDecimalStr(r.avgPx ?? "0"),
        markPrice: normalizeApiDecimalStr(r.markPx ?? "0"),
        mgnRatio: normalizeApiDecimalStr(r.mgnRatio ?? "0"),
        fundingFee: normalizeApiDecimalStr(r.fundingFee ?? "0"),
        unrealizedPnl: normalizeApiDecimalStr(r.upl ?? "0"),
      })),
    };
  }

  if (channel === "account") {
    const first = rows[0] ?? {};
    const details = Array.isArray(first.details)
      ? (first.details as Record<string, unknown>[])
      : [];
    return {
      channel: "account",
      tsUtc: first.uTime ? Number.parseInt(String(first.uTime), 10) : 0,
      account: {
        totalEq: normalizeApiDecimalStr(first.totalEq ?? "0"),
        details: details.map((d) => ({
          ccy: String(d.ccy ?? "USDT"),
          availBal: normalizeApiDecimalStr(d.availBal ?? "0"),
          eq: normalizeApiDecimalStr(d.eq ?? "0"),
        })),
      },
    };
  }

  return { channel: "unknown", tsUtc: 0 };
}

export class OkxV5ExecutionAdapter implements ExecutionVenuePort {
  readonly venue = "okx";
  readonly isLive = true;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly passphrase: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly simulated: boolean;
  private readonly symbolToInstrumentId: (instId: string) => string;

  constructor(options: OkxV5AdapterOptions) {
    this.apiKey = options.apiKey;
    this.apiSecret = options.apiSecret;
    this.passphrase = options.passphrase;
    this.baseUrl = (options.baseUrl ?? "https://www.okx.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.simulated = options.simulated === true;
    this.symbolToInstrumentId =
      options.symbolToInstrumentId ??
      ((instId) => {
        if (instId.endsWith("-SWAP")) {
          const core = instId.slice(0, instId.length - 5);
          return `OKX:${core}-PERP`;
        }
        return `OKX:${instId}-SPOT`;
      });
  }

  private sign(timestampIso: string, method: string, pathWithQuery: string, body: string): string {
    const prehash = `${timestampIso}${method.toUpperCase()}${pathWithQuery}${body}`;
    return createHmac("sha256", this.apiSecret).update(prehash).digest("base64");
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    pathWithQuery: string,
    bodyObj?: unknown,
  ): Promise<T> {
    const timestampIso = new Date(this.now()).toISOString();
    const body = bodyObj !== undefined ? JSON.stringify(bodyObj) : "";
    const signature = this.sign(timestampIso, method, pathWithQuery, body);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${pathWithQuery}`, {
        method,
        headers: {
          "OK-ACCESS-KEY": this.apiKey,
          "OK-ACCESS-SIGN": signature,
          "OK-ACCESS-TIMESTAMP": timestampIso,
          "OK-ACCESS-PASSPHRASE": this.passphrase,
          "Content-Type": "application/json",
          ...(this.simulated ? { "x-simulated-trading": "1" } : {}),
        },
        ...(method === "POST" ? { body } : {}),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!text.trim()) {
        const err = new Error(`OKX ${pathWithQuery} returned empty response body`) as Error & {
          status?: number;
        };
        err.status = response.status;
        throw err;
      }
      const parsed = JSON.parse(text) as {
        code?: string;
        msg?: string;
        data?: T;
      };
      if (!response.ok || (parsed.code !== undefined && parsed.code !== "0")) {
        const err = new Error(
          `OKX ${pathWithQuery} failed (${response.status}/${parsed.code ?? "?"}): ${parsed.msg ?? "error"}`,
        ) as Error & { status?: number; okxCode?: string; definiteReject?: boolean };
        err.status = response.status;
        if (parsed.code !== undefined) {
          err.okxCode = String(parsed.code);
        }
        err.definiteReject = response.status >= 400 && response.status < 500 && response.status !== 429;
        throw err;
      }
      if (parsed.data === undefined || parsed.data === null) {
        throw new Error(`OKX ${pathWithQuery} response missing required data field`);
      }
      return parsed.data;
    } finally {
      clearTimeout(timer);
    }
  }

  async submitOrder(request: VenueSubmitOrderRequest): Promise<VenueOrderAck> {
    const instId = toOkxInstId(request.instrument);
    const sz = coinsToOkxContracts(request.qty, request.instrument);
    const tdMode = request.instrument.contractType === "spot" ? "cash" : request.marginMode;

    if (request.type === "STOP_MARKET" || request.type === "TAKE_PROFIT_MARKET") {
      const isTp = request.type === "TAKE_PROFIT_MARKET";
      const isEntryTrigger = request.type === "STOP_MARKET" && !request.reduceOnly;
      const rows = await this.requestJson<Record<string, unknown>[]>(
        "POST",
        "/api/v5/trade/order-algo",
        isEntryTrigger
          ? {
              instId,
              tdMode,
              side: request.side.toLowerCase(),
              posSide: "net",
              ordType: "trigger",
              sz,
              reduceOnly: false,
              algoClOrdId: request.clientOrderId,
              triggerPx: request.stopPrice ?? request.price ?? ZERO_DEC,
              orderPx: "-1",
              triggerPxType: "last",
            }
          : {
              instId,
              tdMode,
              side: request.side.toLowerCase(),
              posSide: "net",
              ordType: "conditional",
              sz,
              reduceOnly: request.reduceOnly,
              algoClOrdId: request.clientOrderId,
              ...(isTp
                ? {
                    tpTriggerPx: request.stopPrice ?? request.price ?? ZERO_DEC,
                    tpOrdPx: "-1",
                    tpTriggerPxType: "mark",
                  }
                : {
                    slTriggerPx: request.stopPrice ?? request.price ?? ZERO_DEC,
                    slOrdPx: "-1",
                    slTriggerPxType: "mark",
                  }),
            },
      );
      if (!Array.isArray(rows) || rows.length === 0 || !rows[0]) {
        throw new Error("OKX order-algo response missing required data row");
      }
      const first = rows[0];
      if (first.sCode === undefined || first.sCode === null || String(first.sCode).trim() === "") {
        throw new Error("OKX order-algo response missing required sCode");
      }
      const sCodeStr = String(first.sCode);
      const ok = sCodeStr === "0";
      return {
        clientOrderId: String(first.algoClOrdId ?? request.clientOrderId),
        algoOrderId: first.algoId !== undefined ? String(first.algoId) : undefined,
        status: ok ? "OPEN" : "REJECTED",
        filledQty: ZERO_DEC,
        fee: ZERO_DEC,
        feeAsset: request.instrument.quoteAsset,
        isMaker: false,
        ...(!ok ? { rejectReason: String(first.sMsg || `sCode=${sCodeStr}`) } : {}),
        tsUtc: this.now(),
      };
    }

    const ordType =
      request.type === "MARKET"
        ? "market"
        : request.postOnly || request.type === "POST_ONLY"
          ? "post_only"
          : "limit";

    const payload: Record<string, unknown> = {
      instId,
      tdMode,
      side: request.side.toLowerCase(),
      posSide: "net",
      ordType,
      sz,
      clOrdId: request.clientOrderId,
      reduceOnly: request.reduceOnly,
      ...(ordType !== "market" ? { px: request.price ?? ZERO_DEC } : {}),
      ...(request.attachStopLoss
        ? {
            attachAlgoOrds: [
              {
                attachAlgoClOrdId: request.attachStopLoss.clientOrderId,
                slTriggerPx: request.attachStopLoss.stopPrice,
                slOrdPx: "-1",
                slTriggerPxType: "mark",
              },
            ],
          }
        : {}),
    };

    const rows = await this.requestJson<Record<string, unknown>[]>(
      "POST",
      "/api/v5/trade/order",
      payload,
    );
    if (!Array.isArray(rows) || rows.length === 0 || !rows[0]) {
      throw new Error("OKX trade/order response missing required data row");
    }
    const first = rows[0];
    if (first.sCode === undefined || first.sCode === null || String(first.sCode).trim() === "") {
      throw new Error("OKX trade/order response missing required sCode");
    }
    const sCodeStr = String(first.sCode);
    const ok = sCodeStr === "0";
    if (!ok) {
      return {
        clientOrderId: String(first.clOrdId ?? request.clientOrderId),
        exchangeOrderId: first.ordId !== undefined ? String(first.ordId) : undefined,
        attachStopAlgoOrderId:
          first.attachAlgoId !== undefined ? String(first.attachAlgoId) : undefined,
        status: "REJECTED",
        filledQty: ZERO_DEC,
        fee: ZERO_DEC,
        feeAsset: request.instrument.quoteAsset,
        isMaker: ordType === "post_only" || ordType === "limit",
        rejectReason: String(first.sMsg || `sCode=${sCodeStr}`),
        tsUtc: this.now(),
      };
    }

    if (request.type === "MARKET") {
      const rawAvgPx = first.avgPx ?? first.fillPx;
      if (rawAvgPx === undefined || rawAvgPx === null || String(rawAvgPx).trim() === "") {
        throw new Error(
          "OKX MARKET order ack missing avgFillPrice; refusing fake FILLED ack pending reconciliation",
        );
      }
      const avgFillPrice = normalizeApiDecimalStr(rawAvgPx);
      if (dec(avgFillPrice).lte("0")) {
        throw new Error(
          `OKX MARKET order ack returned non-positive avgFillPrice (${avgFillPrice}); pending reconciliation`,
        );
      }
      const rawFilledContracts = first.accFillSz ?? first.fillSz;
      if (
        rawFilledContracts === undefined ||
        rawFilledContracts === null ||
        String(rawFilledContracts).trim() === ""
      ) {
        throw new Error(
          "OKX MARKET order ack missing accFillSz/fillSz; refusing fake FILLED ack pending reconciliation",
        );
      }
      const filledQty = okxContractsToCoins(
        normalizeApiDecimalStr(rawFilledContracts),
        request.instrument,
      );
      if (dec(filledQty).lte("0")) {
        const stateStr = String(first.state ?? "").toLowerCase();
        if (stateStr === "filled" || stateStr === "partially_filled") {
          throw new Error(
            `OKX MARKET order ack returned non-positive filledQty (${filledQty}) for state=${stateStr}; pending reconciliation`,
          );
        }
        return {
          clientOrderId: String(first.clOrdId ?? request.clientOrderId),
          exchangeOrderId: first.ordId !== undefined ? String(first.ordId) : undefined,
          attachStopAlgoOrderId:
            first.attachAlgoId !== undefined ? String(first.attachAlgoId) : undefined,
          status: "OPEN",
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: request.instrument.quoteAsset,
          isMaker: false,
          tsUtc: this.now(),
        };
      }
      const filledStatus = dec(filledQty).lt(dec(request.qty)) ? "PARTIALLY_FILLED" : "FILLED";
      return {
        clientOrderId: String(first.clOrdId ?? request.clientOrderId),
        exchangeOrderId: first.ordId !== undefined ? String(first.ordId) : undefined,
        attachStopAlgoOrderId:
          first.attachAlgoId !== undefined ? String(first.attachAlgoId) : undefined,
        status: filledStatus,
        filledQty,
        avgFillPrice,
        fee: ZERO_DEC,
        feeAsset: request.instrument.quoteAsset,
        isMaker: false,
        tsUtc: this.now(),
      };
    }

    return {
      clientOrderId: String(first.clOrdId ?? request.clientOrderId),
      exchangeOrderId: first.ordId !== undefined ? String(first.ordId) : undefined,
      attachStopAlgoOrderId:
        first.attachAlgoId !== undefined ? String(first.attachAlgoId) : undefined,
      status: "OPEN",
      filledQty: ZERO_DEC,
      fee: ZERO_DEC,
      feeAsset: request.instrument.quoteAsset,
      isMaker: ordType === "post_only" || ordType === "limit",
      tsUtc: this.now(),
    };
  }

  async cancelOrder(params: {
    readonly instrument: Instrument;
    readonly clientOrderId: string;
    readonly exchangeOrderId?: string;
    readonly algoOrderId?: string;
    readonly isAlgo?: boolean;
  }): Promise<VenueCancelAck> {
    const instId = toOkxInstId(params.instrument);
    const isAlgo = Boolean(params.isAlgo || params.algoOrderId);
    const rows = isAlgo
      ? await this.requestJson<Record<string, unknown>[]>("POST", "/api/v5/trade/cancel-algos", [
          {
            instId,
            ...(params.algoOrderId
              ? { algoId: params.algoOrderId }
              : { algoClOrdId: params.clientOrderId }),
          },
        ])
      : await this.requestJson<Record<string, unknown>[]>("POST", "/api/v5/trade/cancel-order", {
          instId,
          ...(params.exchangeOrderId
            ? { ordId: params.exchangeOrderId }
            : { clOrdId: params.clientOrderId }),
        });
    if (!Array.isArray(rows) || rows.length === 0 || !rows[0]) {
      throw new Error(
        `OKX ${isAlgo ? "cancel-algos" : "cancel-order"} response missing required data row for ${params.clientOrderId}`,
      );
    }
    const first = rows[0];
    if (first.sCode === undefined || first.sCode === null || String(first.sCode).trim() === "") {
      throw new Error(
        `OKX ${isAlgo ? "cancel-algos" : "cancel-order"} response missing required sCode for ${params.clientOrderId}`,
      );
    }
    const sCodeStr = String(first.sCode);
    if (sCodeStr === "0") {
      return {
        clientOrderId: params.clientOrderId,
        cancelled: true,
        tsUtc: this.now(),
      };
    }
    // Non-zero sCode: verify against queryOrder before treating order as already gone.
    const verified = await this.queryOrder({
      instrument: params.instrument,
      clientOrderId: params.clientOrderId,
      ...(params.exchangeOrderId ? { exchangeOrderId: params.exchangeOrderId } : {}),
      ...(params.algoOrderId ? { algoOrderId: params.algoOrderId } : {}),
      isAlgo,
    });
    if (
      verified === null ||
      verified.status === "CANCELLED" ||
      verified.status === "FILLED" ||
      verified.status === "EXPIRED" ||
      verified.status === "REJECTED"
    ) {
      return {
        clientOrderId: params.clientOrderId,
        cancelled: verified === null || verified.status === "CANCELLED",
        ...(verified ? { orderSnapshot: verified } : {}),
        tsUtc: this.now(),
      };
    }
    const err = new Error(
      `OKX ${isAlgo ? "cancel-algos" : "cancel-order"} failed for ${params.clientOrderId} (sCode=${sCodeStr}): ${String(first.sMsg || "cancel rejected")}; order remains ${verified.status}`,
    ) as Error & { okxSCode?: string };
    err.okxSCode = sCodeStr;
    throw err;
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
    let oldStopCancelled = false;
    if (params.oldAlgoOrderId || params.oldClientOrderId) {
      // Do NOT swallow cancel errors or uncancelled results: block submitting a duplicate stop.
      const cancelRes = await this.cancelOrder({
        instrument: params.instrument,
        clientOrderId: params.oldClientOrderId ?? "",
        algoOrderId: params.oldAlgoOrderId,
        isAlgo: true,
      });
      if (!cancelRes.cancelled) {
        const err = new Error(
          `OLD_STOP_NOT_CANCELLED: old stop ${params.oldClientOrderId || params.oldAlgoOrderId} was not cancelled (likely ALREADY_FILLED); refusing duplicate stop ${params.newClientOrderId}`,
        ) as Error & { code?: string; definiteReject?: boolean; oldStopCancelled?: boolean };
        err.code = "OLD_STOP_NOT_CANCELLED";
        err.definiteReject = false;
        err.oldStopCancelled = false;
        throw err;
      }
      oldStopCancelled = true;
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
        oldStopCancelled &&
        (ack.status === "REJECTED" ||
          ack.status === "CANCELLED" ||
          ack.status === "EXPIRED" ||
          ack.status === "UNKNOWN")
      ) {
        return { ...ack, oldStopCancelled: true };
      }
      return ack;
    } catch (error) {
      if (oldStopCancelled && error && typeof error === "object") {
        (error as { oldStopCancelled?: boolean }).oldStopCancelled = true;
      }
      throw error;
    }
  }

  async queryOrder(params: {
    readonly instrument: Instrument;
    readonly clientOrderId: string;
    readonly exchangeOrderId?: string;
    readonly algoOrderId?: string;
    readonly isAlgo?: boolean;
  }): Promise<VenueOrderSnapshot | null> {
    const instId = toOkxInstId(params.instrument);

    const validateRowCommon = (
      first: Record<string, unknown>,
      isAlgo: boolean,
    ): {
      readonly venueId: string | undefined;
      readonly clientOrderId: string;
      readonly status: ExecutionOrderStatus;
    } | null => {
      if (first.sCode !== undefined && first.sCode !== null && String(first.sCode).trim() !== "") {
        const sCode = String(first.sCode).trim();
        if (sCode === "51603") {
          return null;
        }
        if (sCode !== "0") {
          throw new Error(
            `OKX ${isAlgo ? "order-algo" : "order"} query failed for ${params.clientOrderId} (sCode=${sCode}): ${String(first.sMsg ?? "unknown error")}`,
          );
        }
      }

      const returnedInstId =
        first.instId !== undefined && first.instId !== null ? String(first.instId).trim() : "";
      if (!returnedInstId || returnedInstId !== instId) {
        throw new Error(
          `OKX ${isAlgo ? "order-algo" : "order"} query instId mismatch for ${params.clientOrderId}: expected ${instId}, got ${returnedInstId || "<missing>"}`,
        );
      }

      const rawVenueId = isAlgo ? first.algoId : first.ordId;
      const venueId =
        rawVenueId !== undefined && rawVenueId !== null && String(rawVenueId).trim() !== ""
          ? String(rawVenueId).trim()
          : undefined;
      const rawClientId = isAlgo ? first.algoClOrdId : first.clOrdId;
      const returnedClientId =
        rawClientId !== undefined && rawClientId !== null && String(rawClientId).trim() !== ""
          ? String(rawClientId).trim()
          : undefined;
      const expectedVenueId = isAlgo ? params.algoOrderId?.trim() : params.exchangeOrderId?.trim();
      if (
        returnedClientId !== undefined &&
        params.clientOrderId.length > 0 &&
        returnedClientId !== params.clientOrderId
      ) {
        throw new Error(
          `OKX ${isAlgo ? "order-algo" : "order"} query identity mismatch: expected ${params.clientOrderId}, got ${returnedClientId}`,
        );
      }
      if (expectedVenueId && venueId !== undefined && venueId !== expectedVenueId) {
        throw new Error(
          `OKX ${isAlgo ? "order-algo" : "order"} query venue ID mismatch: expected ${expectedVenueId}, got ${venueId}`,
        );
      }
      const clientMatches =
        params.clientOrderId.length > 0 && returnedClientId === params.clientOrderId;
      const venueIdMatches =
        Boolean(expectedVenueId) && venueId !== undefined && venueId === expectedVenueId;
      if (!clientMatches && !venueIdMatches) {
        throw new Error(
          `OKX ${isAlgo ? "order-algo" : "order"} query row lacks exact clientOrderId or expected venue ID match for ${params.clientOrderId || expectedVenueId || "<empty>"}; treating as ambiguous`,
        );
      }

      if (typeof first.state !== "string" || first.state.trim() === "") {
        throw new Error(
          `OKX ${isAlgo ? "order-algo" : "order"} query row missing required state for ${params.clientOrderId}; treating as ambiguous`,
        );
      }
      const status = mapOkxState(first.state.trim());
      if (status === "UNKNOWN") {
        throw new Error(
          `OKX ${isAlgo ? "order-algo" : "order"} query row has unrecognized state='${first.state}' for ${params.clientOrderId}; treating as ambiguous`,
        );
      }
      return {
        venueId,
        clientOrderId: returnedClientId ?? params.clientOrderId,
        status,
      };
    };

    const validateSizeStateInvariants = (
      isAlgo: boolean,
      status: ExecutionOrderStatus,
      qtyContracts: DecimalStr,
      filledContracts: DecimalStr,
    ): void => {
      validateOkxSizeStateInvariants({
        label: isAlgo ? "order-algo" : "order",
        orderRef:
          params.clientOrderId ||
          (isAlgo ? params.algoOrderId : params.exchangeOrderId) ||
          "<empty>",
        status,
        qtyContracts,
        filledContracts,
      });
    };

    try {
      if (params.isAlgo) {
        const algoQuery =
          params.clientOrderId.length > 0
            ? `algoClOrdId=${encodeURIComponent(params.clientOrderId)}`
            : params.algoOrderId
              ? `algoId=${encodeURIComponent(params.algoOrderId)}`
              : `algoClOrdId=${encodeURIComponent(params.clientOrderId)}`;
        const rows = await this.requestJson<Record<string, unknown>[]>(
          "GET",
          `/api/v5/trade/order-algo?instId=${encodeURIComponent(instId)}&${algoQuery}`,
        );
        const first = rows[0];
        if (!first) {
          throw new Error(
            `OKX order-algo query returned empty data without explicit 51603 for ${params.clientOrderId}; treating as ambiguous`,
          );
        }
        const validated = validateRowCommon(first, true);
        if (validated === null) {
          return null;
        }
        const algoRef = params.clientOrderId || params.algoOrderId || "<empty>";
        const algoFields = parseOkxAlgoRowFields(first, algoRef, this.now());
        const qtyContracts = algoFields.qtyContracts;
        const validatedStateAndFills = parseAndValidateOkxAlgoStateAndFills({
          row: first,
          orderRef: algoRef,
          qtyContracts,
          instrument: params.instrument,
          label: "order-algo",
          statusOverride: validated.status,
        });
        return {
          clientOrderId: validated.clientOrderId,
          ...(validated.venueId ? { algoOrderId: validated.venueId } : {}),
          instrumentId: params.instrument.instrumentId,
          symbol: params.instrument.symbol,
          side: algoFields.side,
          type: algoFields.type,
          isAlgo: true,
          status: validatedStateAndFills.status,
          qty: okxContractsToCoins(qtyContracts, params.instrument),
          filledQty: validatedStateAndFills.filledQty,
          ...(validatedStateAndFills.avgFillPrice
            ? { avgFillPrice: validatedStateAndFills.avgFillPrice }
            : {}),
          stopPrice: algoFields.stopPrice,
          reduceOnly: algoFields.reduceOnly,
          updatedTs: algoFields.updatedTs,
        };
      }
      const orderQuery =
        params.clientOrderId.length > 0
          ? `clOrdId=${encodeURIComponent(params.clientOrderId)}`
          : params.exchangeOrderId
            ? `ordId=${encodeURIComponent(params.exchangeOrderId)}`
            : `clOrdId=${encodeURIComponent(params.clientOrderId)}`;
      const rows = await this.requestJson<Record<string, unknown>[]>(
        "GET",
        `/api/v5/trade/order?instId=${encodeURIComponent(instId)}&${orderQuery}`,
      );
      const first = rows[0];
      if (!first) {
        throw new Error(
          `OKX order query returned empty data without explicit 51603 for ${params.clientOrderId}; treating as ambiguous`,
        );
      }
      const validated = validateRowCommon(first, false);
      if (validated === null) {
        return null;
      }
      const rawFill = first.accFillSz ?? first.fillSz;
      const filledContracts = parseRequiredNonNegDecimal(rawFill, "accFillSz/fillSz", params.clientOrderId);
      const qtyContracts = parseRequiredNonNegDecimal(first.sz, "sz", params.clientOrderId);
      validateSizeStateInvariants(false, validated.status, qtyContracts, filledContracts);
      const filledQty = okxContractsToCoins(filledContracts, params.instrument);
      let avgFillPrice: DecimalStr | undefined;
      if (
        validated.status === "FILLED" ||
        validated.status === "PARTIALLY_FILLED" ||
        dec(filledQty).gt("0")
      ) {
        if (!dec(filledQty).gt("0")) {
          throw new Error(
            `OKX order query returned non-positive filledQty (${filledQty}) for state=${validated.status} (${params.clientOrderId})`,
          );
        }
        const rawAvgPx = first.avgPx ?? first.fillPx;
        const parsedPx = parseRequiredNonNegDecimal(rawAvgPx, "avgPx/fillPx", params.clientOrderId);
        if (!dec(parsedPx).gt("0")) {
          throw new Error(
            `OKX order query returned non-positive avgPx (${parsedPx}) for state=${validated.status} (${params.clientOrderId})`,
          );
        }
        avgFillPrice = parsedPx;
      } else if (first.avgPx !== undefined && first.avgPx !== null && String(first.avgPx).trim() !== "") {
        const candidatePx = normalizeApiDecimalStr(first.avgPx);
        if (dec(candidatePx).gt("0")) {
          avgFillPrice = candidatePx;
        }
      }
      const updatedTs = first.uTime ? Number.parseInt(String(first.uTime), 10) : this.now();
      return {
        clientOrderId: validated.clientOrderId,
        ...(validated.venueId ? { exchangeOrderId: validated.venueId } : {}),
        instrumentId: params.instrument.instrumentId,
        symbol: params.instrument.symbol,
        side: String(first.side ?? "buy").toUpperCase() === "SELL" ? "SELL" : "BUY",
        type: String(first.ordType ?? "limit").toUpperCase() === "MARKET" ? "MARKET" : "LIMIT",
        isAlgo: false,
        status: validated.status,
        qty: okxContractsToCoins(qtyContracts, params.instrument),
        filledQty,
        ...(first.px !== undefined && first.px !== null && String(first.px).trim() !== ""
          ? { price: normalizeApiDecimalStr(first.px) }
          : {}),
        ...(avgFillPrice ? { avgFillPrice } : {}),
        reduceOnly: first.reduceOnly === true || first.reduceOnly === "true",
        updatedTs: Number.isFinite(updatedTs) ? updatedTs : this.now(),
      };
    } catch (error) {
      const errObj = error as { readonly okxCode?: unknown; readonly okxSCode?: unknown } | null;
      if (errObj?.okxCode === "51603" || errObj?.okxSCode === "51603") {
        return null;
      }
      throw error;
    }
  }

  async queryOpenOrders(instrument?: Instrument): Promise<readonly VenueOrderSnapshot[]> {
    const query = instrument
      ? `?instId=${encodeURIComponent(toOkxInstId(instrument))}`
      : "";
    const rows = await this.requestJson<Record<string, unknown>[]>(
      "GET",
      `/api/v5/trade/orders-pending${query}`,
    );
    return rows.map((first) => {
      const instId = String(first.instId ?? "");
      return {
        clientOrderId: String(first.clOrdId ?? ""),
        exchangeOrderId: first.ordId !== undefined ? String(first.ordId) : undefined,
        instrumentId: instrument?.instrumentId ?? this.symbolToInstrumentId(instId),
        symbol: instrument?.symbol ?? instId,
        side: String(first.side ?? "buy").toUpperCase() === "SELL" ? "SELL" : "BUY",
        type: String(first.ordType ?? "limit").toUpperCase() === "POST_ONLY" ? "POST_ONLY" : "LIMIT",
        isAlgo: false,
        status: mapOkxState(String(first.state ?? "live")),
        qty: okxContractsToCoins(normalizeApiDecimalStr(first.sz ?? "0"), instrument),
        filledQty: okxContractsToCoins(
          normalizeApiDecimalStr(first.accFillSz ?? "0"),
          instrument,
        ),
        ...(first.px ? { price: normalizeApiDecimalStr(first.px) } : {}),
        reduceOnly: first.reduceOnly === true || first.reduceOnly === "true",
        updatedTs: first.uTime ? Number.parseInt(String(first.uTime), 10) : this.now(),
      };
    });
  }

  async queryOpenAlgoOrders(instrument?: Instrument): Promise<readonly VenueOrderSnapshot[]> {
    const instFilter = instrument
      ? `&instId=${encodeURIComponent(toOkxInstId(instrument))}`
      : "";
    const [conditionalRows, triggerRows] = await Promise.all([
      this.requestJson<Record<string, unknown>[]>(
        "GET",
        `/api/v5/trade/orders-algo-pending?ordType=conditional${instFilter}`,
      ),
      this.requestJson<Record<string, unknown>[]>(
        "GET",
        `/api/v5/trade/orders-algo-pending?ordType=trigger${instFilter}`,
      ),
    ]);
    const expectedInstId = instrument ? toOkxInstId(instrument) : undefined;
    const seen = new Set<string>();
    const out: VenueOrderSnapshot[] = [];
    for (const first of [...conditionalRows, ...triggerRows]) {
      const algoId =
        first.algoId !== undefined && first.algoId !== null && String(first.algoId).trim() !== ""
          ? String(first.algoId).trim()
          : undefined;
      const clientOrderId =
        first.algoClOrdId !== undefined && first.algoClOrdId !== null
          ? String(first.algoClOrdId).trim()
          : "";
      if (!algoId && !clientOrderId) {
        throw new Error("OKX orders-algo-pending row missing both algoId and algoClOrdId");
      }
      const dedupeKey = algoId ? `id:${algoId}` : `cl:${clientOrderId}`;
      if (seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);
      const instId = first.instId !== undefined && first.instId !== null ? String(first.instId).trim() : "";
      if (!instId || (expectedInstId && instId !== expectedInstId)) {
        throw new Error(
          `OKX orders-algo-pending row instId mismatch: expected ${expectedInstId ?? "<non-empty>"}, got ${instId || "<missing>"}`,
        );
      }
      const algoRef = algoId ?? clientOrderId;
      const algoFields = parseOkxAlgoRowFields(first, algoRef, this.now());
      const validatedStateAndFills = parseAndValidateOkxAlgoStateAndFills({
        row: first,
        orderRef: algoRef,
        qtyContracts: algoFields.qtyContracts,
        instrument,
        label: "orders-algo-pending",
      });
      out.push({
        clientOrderId,
        ...(algoId ? { algoOrderId: algoId } : {}),
        instrumentId: instrument?.instrumentId ?? this.symbolToInstrumentId(instId),
        symbol: instrument?.symbol ?? instId,
        side: algoFields.side,
        type: algoFields.type,
        isAlgo: true,
        status: validatedStateAndFills.status,
        qty: okxContractsToCoins(algoFields.qtyContracts, instrument),
        filledQty: validatedStateAndFills.filledQty,
        ...(validatedStateAndFills.avgFillPrice
          ? { avgFillPrice: validatedStateAndFills.avgFillPrice }
          : {}),
        stopPrice: algoFields.stopPrice,
        reduceOnly: algoFields.reduceOnly,
        updatedTs: algoFields.updatedTs,
      });
    }
    return out;
  }

  async queryPositions(instrument?: Instrument): Promise<readonly VenuePositionSnapshot[]> {
    const query = instrument
      ? `?instId=${encodeURIComponent(toOkxInstId(instrument))}`
      : "";
    const rows = await this.requestJson<Record<string, unknown>[]>(
      "GET",
      `/api/v5/account/positions${query}`,
    );
    const out: VenuePositionSnapshot[] = [];
    for (const row of rows) {
      if (row.pos === undefined) {
        throw new Error("OKX positions row missing required pos field");
      }
      const contracts = normalizeApiDecimalStr(row.pos);
      const contractsDec = dec(contracts);
      if (contractsDec.isZero()) {
        continue;
      }
      const instId = String(row.instId ?? "");
      const qtyCoins = okxContractsToCoins(fmtDec(contractsDec.abs()), instrument);
      const posSideRaw = String(row.posSide ?? "net").toLowerCase();
      const direction =
        posSideRaw === "short"
          ? "short"
          : posSideRaw === "long"
            ? "long"
            : contractsDec.gt("0")
              ? "long"
              : "short";
      out.push({
        instrumentId: instrument?.instrumentId ?? this.symbolToInstrumentId(instId),
        symbol: instrument?.symbol ?? instId,
        direction,
        qty: qtyCoins,
        entryAvgPrice: normalizeApiDecimalStr(row.avgPx ?? "0"),
        markPrice: normalizeApiDecimalStr(row.markPx ?? "0"),
        unrealizedPnl: normalizeApiDecimalStr(row.upl ?? "0"),
        marginMode: String(row.mgnMode ?? "isolated") === "cross" ? "cross" : "isolated",
        leverage: Number.parseInt(String(row.lever ?? "1"), 10) || 1,
        ...(row.mgnRatio !== undefined
          ? { marginRatio: normalizeApiDecimalStr(row.mgnRatio) }
          : {}),
        updatedTs: row.uTime ? Number.parseInt(String(row.uTime), 10) : this.now(),
      });
    }
    return out;
  }

  async queryBalances(): Promise<readonly VenueBalanceSnapshot[]> {
    const rows = await this.requestJson<Record<string, unknown>[]>("GET", "/api/v5/account/balance");
    const first = rows[0] ?? {};
    const details = Array.isArray(first.details)
      ? (first.details as Record<string, unknown>[])
      : [];
    return details.map((d) => ({
      asset: String(d.ccy ?? "USDT"),
      available: normalizeApiDecimalStr(d.availBal ?? d.availEq ?? "0"),
      walletBalance: normalizeApiDecimalStr(d.cashBal ?? d.eq ?? "0"),
      unrealizedPnl: normalizeApiDecimalStr(d.upl ?? "0"),
    }));
  }

  async queryFundingHistory(sinceTs?: number): Promise<readonly VenueFundingSnapshot[]> {
    const query = sinceTs !== undefined ? `?type=8&begin=${sinceTs}` : "?type=8";
    const rows = await this.requestJson<Record<string, unknown>[]>(
      "GET",
      `/api/v5/account/bills${query}`,
    );
    return rows.map((row) => {
      const instId = String(row.instId ?? "");
      return {
        fundingId: String(row.billId ?? `${instId}-${row.ts}`),
        instrumentId: this.symbolToInstrumentId(instId),
        symbol: instId,
        amount: normalizeApiDecimalStr(row.balChg ?? row.pnl ?? "0"),
        asset: String(row.ccy ?? "USDT"),
        tsUtc: row.ts ? Number.parseInt(String(row.ts), 10) : this.now(),
      };
    });
  }
}
