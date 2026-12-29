import type { Instrument, OutboxRecord } from "@talaria/types";
import type { TwoPhaseLedger } from "./two-phase-ledger.js";
import type {
  ReadOnlyExecutionVenuePort,
  VenueOrderAck,
  VenueOrderSnapshot,
  VenueSubmitOrderRequest,
} from "./venue-port.js";

export class VenueAmbiguousError extends Error {
  readonly code = "VENUE_ORDER_UNKNOWN";
  constructor(message: string) {
    super(message);
    this.name = "VenueAmbiguousError";
  }
}

export interface OutboxDispatchResult {
  readonly ambiguous: boolean;
  readonly record: OutboxRecord;
  readonly ack?: VenueOrderAck;
}

export interface ResolvedUnknownOutboxItem {
  readonly record: OutboxRecord;
  readonly venueOrder: VenueOrderSnapshot | null;
}

export class ExecutionOutbox {
  private readonly ledger: TwoPhaseLedger;
  private readonly now: () => number;

  constructor(ledger: TwoPhaseLedger, now: () => number = () => Date.now()) {
    this.ledger = ledger;
    this.now = now;
  }

  prepareAndPersistOrder(request: VenueSubmitOrderRequest): OutboxRecord {
    const existing = this.ledger.getOutboxRecord(request.clientOrderId);
    if (existing) {
      return existing;
    }
    const ts = this.now();
    const record: OutboxRecord = {
      clientOrderId: request.clientOrderId,
      subAccountId: request.subAccountId,
      venue: request.instrument.venue,
      instrumentId: request.instrument.instrumentId,
      roundId: request.roundId,
      purpose: request.purpose,
      requestPayloadJson: JSON.stringify({
        instrumentId: request.instrument.instrumentId,
        symbol: request.instrument.symbol,
        side: request.side,
        type: request.type,
        purpose: request.purpose,
        qty: request.qty,
        price: request.price,
        stopPrice: request.stopPrice,
        reduceOnly: request.reduceOnly,
        postOnly: request.postOnly,
      }),
      status: "PENDING_DISPATCH",
      attempts: 0,
      createdTs: ts,
      updatedTs: ts,
    };
    return this.ledger.upsertOutboxRecord(record);
  }

  async dispatchWithUnknownProtection(
    request: VenueSubmitOrderRequest,
    submitFn: (req: VenueSubmitOrderRequest) => Promise<VenueOrderAck>,
  ): Promise<OutboxDispatchResult> {
    const prepared = this.prepareAndPersistOrder(request);
    if (prepared.status === "UNKNOWN" || prepared.status === "DISPATCHED") {
      throw new VenueAmbiguousError(
        `Refusing blind retry for ${prepared.status} clientOrderId=${prepared.clientOrderId}; reconcile first`,
      );
    }
    if (prepared.status === "CONFIRMED") {
      throw new Error(
        `IDEMPOTENT_DUPLICATE_OUTBOX: clientOrderId=${prepared.clientOrderId} already confirmed`,
      );
    }

    const dispatching: OutboxRecord = {
      ...prepared,
      status: "DISPATCHED",
      attempts: prepared.attempts + 1,
      updatedTs: this.now(),
    };
    this.ledger.upsertOutboxRecord(dispatching);

    try {
      const ack = await submitFn(request);
      const isAmbiguous = ack.status === "UNKNOWN";
      const isTerminalFail = ack.status === "REJECTED";
      const next: OutboxRecord = {
        ...dispatching,
        status: isAmbiguous ? "UNKNOWN" : isTerminalFail ? "FAILED" : "CONFIRMED",
        ...(ack.exchangeOrderId ? { exchangeOrderId: ack.exchangeOrderId } : {}),
        ...(ack.algoOrderId ? { algoOrderId: ack.algoOrderId } : {}),
        ...(ack.rejectReason ? { lastError: ack.rejectReason } : {}),
        updatedTs: ack.tsUtc,
      };
      this.ledger.upsertOutboxRecord(next);
      return { ambiguous: isAmbiguous, record: next, ack };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isDefiniteClientReject =
        typeof (error as { readonly definiteReject?: unknown })?.definiteReject === "boolean" &&
        (error as { readonly definiteReject: boolean }).definiteReject;
      const next: OutboxRecord = {
        ...dispatching,
        status: isDefiniteClientReject ? "FAILED" : "UNKNOWN",
        lastError: message,
        updatedTs: this.now(),
      };
      this.ledger.upsertOutboxRecord(next);
      return {
        ambiguous: !isDefiniteClientReject,
        record: next,
      };
    }
  }

  async resolveUnknownOrders(
    subAccountId: string,
    adapter: ReadOnlyExecutionVenuePort,
    resolveInstrument: (instrumentId: string) => Instrument | null,
  ): Promise<readonly ResolvedUnknownOutboxItem[]> {
    const unknown = this.ledger.listOutboxRecords({
      subAccountId,
      statuses: ["UNKNOWN", "DISPATCHED"],
    });
    const resolved: ResolvedUnknownOutboxItem[] = [];
    for (const item of unknown) {
      const instrument = resolveInstrument(item.instrumentId);
      if (!instrument) {
        continue;
      }
      const isAlgo =
        item.purpose === "HARD_STOP" ||
        item.purpose === "TAKE_PROFIT" ||
        item.purpose === "TRAILING_STOP";
      // Query BOTH standard and algo order endpoints when ambiguous
      let venueOrder = await adapter.queryOrder({
        instrument,
        clientOrderId: item.clientOrderId,
        isAlgo,
      });
      if (!venueOrder && !isAlgo) {
        venueOrder = await adapter.queryOrder({
          instrument,
          clientOrderId: item.clientOrderId,
          isAlgo: true,
        });
      }
      const nextStatus: OutboxRecord["status"] = venueOrder ? "CONFIRMED" : "VOIDED";
      const updated = this.ledger.upsertOutboxRecord({
        ...item,
        status: nextStatus,
        ...(venueOrder?.exchangeOrderId ? { exchangeOrderId: venueOrder.exchangeOrderId } : {}),
        ...(venueOrder?.algoOrderId ? { algoOrderId: venueOrder.algoOrderId } : {}),
        updatedTs: this.now(),
      });
      resolved.push({ record: updated, venueOrder });
    }
    return resolved;
  }
}
