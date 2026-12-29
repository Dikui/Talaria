import type { BarRecord, MarketTickEvent } from "@talaria/types";

export function barToTick(bar: BarRecord): MarketTickEvent {
  const { instrumentId, timeframe, tsEvent, tsAvailable, isClosed } = bar;
  return { instrumentId, timeframe, tsEvent, tsAvailable, bar, isBarClosed: isClosed };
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

/** One instrument/timeframe. Processes native exchange candles only. */
export class FormingBarStream {
  private open?: BarRecord;
  private lastClosedTs = -1;

  constructor(private readonly emit: (tick: MarketTickEvent) => void) {}

  reset(): void {
    this.open = undefined;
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

    const changed = bar.isClosed || !previous || !sameOhlcvBar(previous, bar);
    if (bar.isClosed) {
      this.lastClosedTs = bar.tsEvent;
      this.open = undefined;
    } else {
      this.open = bar;
    }
    if (changed) this.emit(barToTick(bar));
    return changed;
  }
}
