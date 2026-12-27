import {
  assertDecimalStr,
  cmpDec,
  maxDec,
  minDec,
  type BarRecord,
  type DecimalStr,
  type MarketTickEvent,
} from "@talaria/types";
import { barCloseTs, normalizeExchangeDecimal } from "./decimal-normalize.js";

export function barToTick(bar: BarRecord): MarketTickEvent {
  const { instrumentId, timeframe, tsEvent, tsAvailable, isClosed } = bar;
  return { instrumentId, timeframe, tsEvent, tsAvailable, bar, isBarClosed: isClosed };
}

const ZERO = assertDecimalStr("0");

export function positivePrice(raw: unknown): DecimalStr | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  try {
    const price = normalizeExchangeDecimal(raw);
    return cmpDec(price, ZERO) > 0 ? price : null;
  } catch {
    return null;
  }
}

function sameOhlcvBar(a: BarRecord, b: BarRecord): boolean {
  return (
    a.tsEvent === b.tsEvent &&
    a.open === b.open &&
    a.high === b.high &&
    a.low === b.low &&
    a.close === b.close &&
    a.volume === b.volume &&
    a.quoteVolume === b.quoteVolume &&
    a.takerBuyVolume === b.takerBuyVolume &&
    a.takerBuyQuoteVolume === b.takerBuyQuoteVolume
  );
}

/** One instrument/timeframe. Only native candles may supply a close. */
export class FormingBarStream {
  private open?: BarRecord;
  private lastClosedTs = -1;
  private changedByTrade = false;
  private lastPreviewTs = -Infinity;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly emit: (tick: MarketTickEvent) => void,
    private readonly now: () => number,
    private readonly throttleMs: number,
  ) {}

  reset(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.open = undefined;
    this.changedByTrade = false;
    this.lastPreviewTs = -Infinity;
  }

  hasClosed(tsEvent: number): boolean {
    return tsEvent <= this.lastClosedTs;
  }

  onBar(bar: BarRecord): boolean {
    if (this.hasClosed(bar.tsEvent)) return false;
    const previous = this.open;
    if (previous && bar.tsEvent < previous.tsEvent) {
      // A delayed final row can still close an older interval. Keep the newer preview.
      if (!bar.isClosed) return false;
      this.lastClosedTs = bar.tsEvent;
      this.emit(barToTick(bar));
      return true;
    }
    if (previous && bar.tsEvent > previous.tsEvent) {
      // A skipped interval or a trade-mutated preview needs authoritative gap repair.
      if (!this.changedByTrade && bar.tsEvent === barCloseTs(previous.tsEvent, previous.timeframe)) {
        this.lastClosedTs = previous.tsEvent;
        this.emit(barToTick({ ...previous, isClosed: true, tsAvailable: bar.tsAvailable }));
      }
    }

    // A native update supersedes even an identical, still throttled trade preview.
    const changed = bar.isClosed || this.timer !== undefined || !previous || !sameOhlcvBar(previous, bar);
    clearTimeout(this.timer);
    this.timer = undefined;
    this.changedByTrade = false;
    if (bar.isClosed) {
      this.lastClosedTs = bar.tsEvent;
      this.open = undefined;
    } else {
      this.open = bar;
    }
    if (changed) this.emit(barToTick(bar));
    return changed;
  }

  onTrades(
    trades: readonly { readonly price?: unknown; readonly timestamp?: number }[],
    tsAvailable: number,
  ): boolean {
    const bar = this.open;
    if (!bar) return trades.some((trade) => positivePrice(trade?.price) !== null);
    const end = barCloseTs(bar.tsEvent, bar.timeframe);
    let { high, low, close } = bar;
    let valid = false;
    for (const trade of trades) {
      const price = positivePrice(trade?.price);
      if (price === null) continue;
      valid = true;
      const ts = trade.timestamp ?? tsAvailable;
      if (!Number.isFinite(ts) || ts < bar.tsEvent || ts >= end) continue;
      high = maxDec(high, price);
      low = minDec(low, price);
      close = price;
    }
    if (high === bar.high && low === bar.low && close === bar.close) return valid;
    this.open = { ...bar, high, low, close, tsAvailable };
    this.changedByTrade = true;
    const remaining = this.throttleMs - (tsAvailable - this.lastPreviewTs);
    if (remaining <= 0) {
      this.flush();
    } else if (this.timer === undefined) {
      this.timer = setTimeout(() => this.flush(), remaining);
      this.timer.unref?.();
    }
    return true;
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.open || !this.changedByTrade) return;
    this.lastPreviewTs = this.now();
    this.emit(barToTick(this.open));
  }
}
