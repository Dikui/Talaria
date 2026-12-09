import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  attachVelaPanHistoryLoader,
  type VelaPanHistoryChartLike,
  type VelaPanHistoryRange,
} from "../src/chart/vela-history-loader.js";

function makeBars(count: number, endTs = 1_700_000_000_000, stepMs = 1_800_000) {
  const out: Array<{ readonly time: number }> = [];
  const startTs = endTs - (count - 1) * stepMs;
  for (let i = 0; i < count; i += 1) {
    out.push({ time: startTs + i * stepMs });
  }
  return out;
}

function createMockChart(initialCount = 500) {
  let bars = makeBars(initialCount);
  const market: { symbol: string; timeframe: string; bars: number } = {
    symbol: "BINANCE:BTC-USDT-PERP",
    timeframe: "30",
    bars: initialCount,
  };
  let visibleRange: VelaPanHistoryRange | null = {
    from: bars[bars.length - 100]!.time,
    to: bars[bars.length - 1]!.time,
  };
  const listeners = new Map<string, Set<(payload?: unknown) => void>>();
  let autoPrependOnSetMarket = 0;

  const emit = (event: string, payload?: unknown) => {
    for (const cb of listeners.get(event) ?? []) {
      cb(payload);
    }
  };

  let pendingHistoryResolve: (() => void) | null = null;
  let historyPromise: Promise<void> = Promise.resolve();

  const setMarket = vi.fn(async (next: { readonly bars?: number }) => {
    if (next.bars !== undefined) {
      market.bars = next.bars;
      if (autoPrependOnSetMarket > 0) {
        bars = makeBars(bars.length + autoPrependOnSetMarket);
      }
    }
  });

  const historyComplete = vi.fn(() => historyPromise);

  const chart: VelaPanHistoryChartLike = {
    bars: () => bars,
    market,
    getVisibleRange: () => visibleRange,
    setMarket,
    historyComplete,
    on: (event, handler) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => set?.delete(handler);
    },
  };

  return {
    chart,
    setMarket,
    historyComplete,
    setAutoPrepend: (count: number) => {
      autoPrependOnSetMarket = count;
    },
    emitViewport: (range: VelaPanHistoryRange) => {
      visibleRange = range;
      emit("viewport:changed", range);
    },
    emitMarketChanged: (symbol: string, timeframe: string, count: number) => {
      market.symbol = symbol;
      market.timeframe = timeframe;
      market.bars = count;
      bars = makeBars(count);
      emit("market:changed");
    },
    prependBars: (extraCount: number) => {
      bars = makeBars(bars.length + extraCount);
    },
    deferHistoryComplete: () => {
      historyPromise = new Promise<void>((resolve) => {
        pendingHistoryResolve = resolve;
      });
      return () => {
        pendingHistoryResolve?.();
        pendingHistoryResolve = null;
      };
    },
  };
}

describe("attachVelaPanHistoryLoader", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("triggers setMarket({ bars }) when panning near the left edge and ignores mid-chart pans", async () => {
    const mock = createMockChart(500);
    mock.setAutoPrepend(500);
    const onHistoryExtended = vi.fn();
    const loader = attachVelaPanHistoryLoader(mock.chart, {
      edgeBars: 40,
      stepBars: 500,
      debounceMs: 100,
      onHistoryExtended,
    });

    const bars = mock.chart.bars!();
    // Pan in the middle of loaded bars -> should not trigger
    mock.emitViewport({
      from: bars[100]!.time,
      to: bars[200]!.time,
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(mock.setMarket).not.toHaveBeenCalled();

    // Pan near left edge (bar index 10 <= edgeIdx 40) -> triggers expansion
    mock.emitViewport({
      from: bars[10]!.time,
      to: bars[110]!.time,
    });
    await vi.advanceTimersByTimeAsync(120);

    expect(mock.setMarket).toHaveBeenCalledTimes(1);
    expect(mock.setMarket).toHaveBeenCalledWith({ bars: 1000 });
    expect(mock.historyComplete).toHaveBeenCalledTimes(1);
    expect(onHistoryExtended).toHaveBeenCalledTimes(1);
    expect(onHistoryExtended.mock.calls[0]![0]).toMatchObject({
      beforeCount: 500,
      afterCount: 1000,
    });

    loader.dispose();
  });

  it("does not trigger when blocked (e.g. during Replay)", async () => {
    const mock = createMockChart(500);
    let blocked = true;
    const loader = attachVelaPanHistoryLoader(mock.chart, {
      debounceMs: 50,
      isBlocked: () => blocked,
    });

    const bars = mock.chart.bars!();
    mock.emitViewport({ from: bars[0]!.time, to: bars[50]!.time });
    await vi.advanceTimersByTimeAsync(100);
    expect(mock.setMarket).not.toHaveBeenCalled();

    blocked = false;
    mock.emitViewport({ from: bars[0]!.time, to: bars[50]!.time });
    await vi.advanceTimersByTimeAsync(100);
    expect(mock.setMarket).toHaveBeenCalledWith({ bars: 1000 });

    loader.dispose();
  });

  it("enforces single-flight while awaiting historyComplete and performs follow-up when still near left edge", async () => {
    const mock = createMockChart(500);
    const resolveHistory = mock.deferHistoryComplete();
    const loader = attachVelaPanHistoryLoader(mock.chart, {
      edgeBars: 40,
      debounceMs: 50,
      stepBars: 500,
    });

    const bars = mock.chart.bars!();
    mock.emitViewport({ from: bars[0]!.time, to: bars[50]!.time });
    await vi.advanceTimersByTimeAsync(60);
    expect(mock.setMarket).toHaveBeenCalledTimes(1);

    // Emit another viewport change far into empty left history while historyComplete is still pending
    mock.emitViewport({
      from: bars[0]!.time - 1_000 * 1_800_000,
      to: bars[40]!.time,
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(mock.setMarket).toHaveBeenCalledTimes(1);

    mock.prependBars(500);
    resolveHistory();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(60);

    // Follow-up triggers because viewport.from is still left of the newly prepended oldest bar
    expect(mock.setMarket).toHaveBeenCalledTimes(2);
    expect(mock.setMarket).toHaveBeenNthCalledWith(2, { bars: 1500 });

    loader.dispose();
  });

  it("applies empty cooldown when oldestTs does not advance and retries after cooldown or resetCooldown", async () => {
    let nowTs = 1_000_000;
    const mock = createMockChart(500);
    const loader = attachVelaPanHistoryLoader(mock.chart, {
      debounceMs: 50,
      emptyCooldownMs: 15_000,
      now: () => nowTs,
    });

    const bars = mock.chart.bars!();
    // 1st attempt: no bars prepended (genesis or degraded) -> enters cooldown
    mock.emitViewport({ from: bars[0]!.time, to: bars[50]!.time });
    await vi.advanceTimersByTimeAsync(60);
    expect(mock.setMarket).toHaveBeenCalledTimes(1);
    expect(mock.setMarket).toHaveBeenLastCalledWith({ bars: 1000 });

    // Within cooldown: another pan left must not fire
    nowTs += 5_000;
    mock.emitViewport({ from: bars[0]!.time - 1_800_000, to: bars[45]!.time });
    await vi.advanceTimersByTimeAsync(60);
    expect(mock.setMarket).toHaveBeenCalledTimes(1);

    // Resetting cooldown allows immediate retry with strictly larger bars depth
    loader.resetCooldown();
    mock.setAutoPrepend(500);
    mock.emitViewport({ from: bars[0]!.time, to: bars[50]!.time });
    await vi.advanceTimersByTimeAsync(60);
    expect(mock.setMarket).toHaveBeenCalledTimes(2);
    expect(mock.setMarket).toHaveBeenLastCalledWith({ bars: 1500 });

    loader.dispose();
  });

  it("resets tracking and cooldown when market:changed fires", async () => {
    const mock = createMockChart(500);
    const loader = attachVelaPanHistoryLoader(mock.chart, {
      debounceMs: 50,
      emptyCooldownMs: 15_000,
    });

    const bars = mock.chart.bars!();
    mock.emitViewport({ from: bars[0]!.time, to: bars[50]!.time });
    await vi.advanceTimersByTimeAsync(60);
    expect(mock.setMarket).toHaveBeenCalledWith({ bars: 1000 });

    mock.emitMarketChanged("OKX:ETH-USDT-PERP", "60", 500);
    const nextBars = mock.chart.bars!();
    mock.emitViewport({ from: nextBars[0]!.time, to: nextBars[50]!.time });
    await vi.advanceTimersByTimeAsync(60);
    expect(mock.setMarket).toHaveBeenLastCalledWith({ bars: 1000 });

    loader.dispose();
  });
});
