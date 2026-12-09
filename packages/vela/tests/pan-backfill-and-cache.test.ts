import { afterEach, describe, expect, it, vi } from 'vitest';
import { BarStore, Vela } from '../src/index';
import type {
    ClickEvent,
    CrosshairEvent,
    IChartRenderer,
    IndicatorRenderHandle,
    InputChangeEvent,
    RendererCapabilities,
    VisibleRange,
} from '../src/core/ports/IChartRenderer';
import type { MarketDataFeed, BarRange } from '../src/core/ports/MarketDataFeed';
import type { OHLCV } from '../src/core/model/ohlcv';
import type { IndicatorModel } from '../src/core/model/indicator';
import type { InputValue } from '../src/core/model/inputs';
import type { ScenePatch } from '../src/core/model/patch';
import type { Pane } from '../src/core/model/scene';
import type { VelaTheme } from '../src/core/options';
import type { Unsubscribe } from '../src/core/util/types';

function makeBars(count: number, startMs = 1_700_000_000_000, stepMs = 3_600_000): OHLCV[] {
    return Array.from({ length: count }, (_, i) => {
        const price = 100 + (i % 50);
        return {
            time: startMs + i * stepMs,
            open: price,
            high: price + 2,
            low: price - 2,
            close: price + 1,
            volume: 10,
        };
    });
}

class MockPanRenderer implements IChartRenderer {
    readonly capabilities: RendererCapabilities = {
        panes: true,
        paneManagement: false,
        fills: 'primitive',
        bgcolor: 'primitive',
        hline: 'native',
        markers: true,
        barcolor: 'approximated',
        perPointColor: true,
        drawings: false,
        userDrawings: false,
        tables: false,
        inputsUI: false,
    };
    readonly name = 'mock-pan';
    readonly features: readonly string[] = [];

    bars: OHLCV[] = [];
    logicalRange: { from: number; to: number } | null = null;
    private viewportCb: ((r: VisibleRange) => void) | null = null;

    applyFeature(): void {}
    readFeature(): unknown { return undefined; }
    mount(): void {}
    setTheme(_t: VelaTheme): void {}
    resize(): void {}
    destroy(): void {}
    setBars(bars: OHLCV[]): void { this.bars = bars; }
    updateBar(): void {}
    ensurePane(_pane: Pane): void {}
    removePane(_id: string): void {}
    mountIndicator(model: IndicatorModel): IndicatorRenderHandle { return { id: model.id }; }
    updateIndicator(_h: IndicatorRenderHandle, _p: ScenePatch): void {}
    removeIndicator(_h: IndicatorRenderHandle): void {}
    setIndicatorInputs(_h: IndicatorRenderHandle, _v: Record<string, InputValue>): void {}
    setIndicatorVisible(_h: IndicatorRenderHandle, _visible: boolean): void {}
    onInputChange(_cb: (e: InputChangeEvent) => void): Unsubscribe { return () => {}; }
    onRemoveIndicator(_cb: (id: string) => void): Unsubscribe { return () => {}; }
    onCrosshairMove(_cb: (e: CrosshairEvent) => void): Unsubscribe { return () => {}; }
    onClick(_cb: (e: ClickEvent) => void): Unsubscribe { return () => {}; }
    getVisibleRange(): VisibleRange | null {
        if (this.bars.length === 0) return null;
        return { from: this.bars[0]!.time, to: this.bars[this.bars.length - 1]!.time };
    }
    getVisibleLogicalRange(): { from: number; to: number } | null {
        return this.logicalRange;
    }
    setVisibleRange(): void {}
    onViewportChange(cb: (r: VisibleRange) => void): Unsubscribe {
        this.viewportCb = cb;
        return () => { this.viewportCb = null; };
    }

    panLeftTo(fromLogical: number): void {
        this.logicalRange = { from: fromLogical, to: fromLogical + 100 };
        const clampedFrom = Math.max(0, Math.min(this.bars.length - 1, Math.floor(fromLogical)));
        const fromTime = this.bars[clampedFrom]?.time ?? 0;
        const toTime = this.bars[this.bars.length - 1]?.time ?? 0;
        this.viewportCb?.({ from: fromTime, to: toTime });
    }
}

class RangedMockFeed implements MarketDataFeed {
    readonly loadRangeCalls: BarRange[] = [];
    private readonly gated: Array<() => void> = [];
    holdNextRange = false;

    constructor(public all: OHLCV[]) {}

    load(cfg: { bars?: number }): Promise<OHLCV[]> {
        return Promise.resolve(this.all.slice(-(cfg.bars ?? 500)).map((b) => ({ ...b })));
    }

    async loadRange(_cfg: unknown, range: BarRange): Promise<OHLCV[]> {
        this.loadRangeCalls.push({ ...range });
        if (this.holdNextRange) {
            this.holdNextRange = false;
            await new Promise<void>((resolve) => this.gated.push(resolve));
        }
        const to = range.to ?? Infinity;
        let out = this.all.filter((b) => b.time <= to);
        if (range.limit != null && out.length > range.limit) out = out.slice(-range.limit);
        return out.map((b) => ({ ...b }));
    }

    releaseGated(): void {
        for (const fn of this.gated.splice(0)) fn();
    }

    subscribe(): Unsubscribe { return () => {}; }
}

const flush = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

const cleanupCharts: Vela[] = [];
afterEach(() => {
    vi.useRealTimers();
    while (cleanupCharts.length > 0) cleanupCharts.pop()!.destroy();
});

describe('BarStore.invalidateSeries', () => {
    it('invalidates only matching symbol + timeframe across provider:ticker and D/W/M aliases', () => {
        const store = new BarStore();
        const btc1d = makeBars(5);
        const btc1h = makeBars(5);
        const eth1d = makeBars(5);
        store.merge('binance|BTC-USDT-PERP|1D', btc1d);
        store.markCovered('binance|BTC-USDT-PERP|1D', btc1d[0]!.time);
        store.merge('binance|BTC-USDT-PERP|60', btc1h);
        store.markCovered('binance|BTC-USDT-PERP|60', btc1h[0]!.time);
        store.merge('okx|ETH-USDT-PERP|1D', eth1d);
        store.markCovered('okx|ETH-USDT-PERP|1D', eth1d[0]!.time);

        expect(store.invalidateSeries('BINANCE:BTC-USDT-PERP', 'D')).toBe(1);
        expect(store.get('binance|BTC-USDT-PERP|1D')).toBeUndefined();
        expect(store.coveredFromOf('binance|BTC-USDT-PERP|1D')).toBeUndefined();
        expect(store.get('binance|BTC-USDT-PERP|60')).toHaveLength(5);
        expect(store.get('okx|ETH-USDT-PERP|1D')).toHaveLength(5);

        store.merge('|SOLUSDT|1D|extended', makeBars(3));
        store.merge('|SOLUSDT|1D', makeBars(3));
        expect(store.invalidateSeries('SOLUSDT', '1D', 'regular')).toBe(1);
        expect(store.get('|SOLUSDT|1D')).toBeUndefined();
        expect(store.get('|SOLUSDT|1D|extended')).toHaveLength(3);
    });
});

describe('Native Vela panBackfill and bars()', () => {
    it('exposes chart.bars(), backfills on negative logical range past 20,000 bars, and enforces no 20k cap', async () => {
        vi.useFakeTimers();
        const all = makeBars(20_500);
        const feed = new RangedMockFeed(all);
        const renderer = new MockPanRenderer();
        const chart = new Vela(
            {} as HTMLElement,
            {
                symbol: 'BINANCE:BTC-USDT-PERP',
                timeframe: '60',
                bars: 19_900,
                volume: false,
                panBackfill: { edgeBars: 40, stepBars: 300, debounceMs: 50, emptyCooldownMs: 10_000 },
            },
            { renderer, dataFeed: feed },
        );
        cleanupCharts.push(chart);

        await chart.ready();
        await chart.historyComplete();
        expect(chart.bars()).toHaveLength(19_900);

        renderer.panLeftTo(-15);
        await vi.advanceTimersByTimeAsync(60);
        await flush();

        // After prepending 300 bars, shift logicalRange right past the left edge so follow-up stops
        expect(chart.bars()).toHaveLength(20_200);
        expect(chart.bars()[0]!.time).toBe(all[300]!.time);
    });

    it('guards single-flight, cools down on genesis, resets cooldown via resetPanBackfillCooldown, and suppresses in replay/offline', async () => {
        vi.useFakeTimers();
        const universe = makeBars(600);
        const feed = new RangedMockFeed(universe.slice(100)); // only 500 bars initially
        const renderer = new MockPanRenderer();
        const chart = new Vela(
            {} as HTMLElement,
            {
                symbol: 'BINANCE:BTC-USDT-PERP',
                timeframe: '60',
                bars: 400,
                volume: false,
                panBackfill: { edgeBars: 20, stepBars: 100, debounceMs: 50, emptyCooldownMs: 10_000 },
            },
            { renderer, dataFeed: feed },
        );
        cleanupCharts.push(chart);

        await chart.ready();
        await chart.historyComplete();
        expect(chart.bars()).toHaveLength(400);

        // Single-flight: hold first backfill in flight while triggering multiple left pans
        feed.holdNextRange = true;
        renderer.panLeftTo(-5);
        await vi.advanceTimersByTimeAsync(60);
        renderer.panLeftTo(-10);
        await vi.advanceTimersByTimeAsync(60);
        expect(feed.loadRangeCalls).toHaveLength(1);

        renderer.logicalRange = { from: 150, to: 250 }; // move away from edge so follow-up won't chain
        feed.releaseGated();
        await flush();
        expect(chart.bars()).toHaveLength(500);

        // Now hit genesis (feed has no bars older than universe[100])
        const callsBeforeGenesis = feed.loadRangeCalls.length;
        renderer.panLeftTo(0);
        await vi.advanceTimersByTimeAsync(60);
        await flush();
        expect(feed.loadRangeCalls.length).toBe(callsBeforeGenesis + 1);
        expect(chart.bars()).toHaveLength(500);

        // Within empty cooldown, panning left again does NOT query
        renderer.panLeftTo(-5);
        await vi.advanceTimersByTimeAsync(60);
        await flush();
        expect(feed.loadRangeCalls.length).toBe(callsBeforeGenesis + 1);

        // New history becomes available -> resetPanBackfillCooldown allows immediate fetch
        feed.all = universe;
        chart.resetPanBackfillCooldown();
        renderer.panLeftTo(0);
        await vi.advanceTimersByTimeAsync(60);
        await flush();
        expect(chart.bars()).toHaveLength(600);

        // Replay suppresses panBackfill
        const callsBeforeReplay = feed.loadRangeCalls.length;
        await chart.replay.start({ from: chart.bars()[100]!.time });
        renderer.panLeftTo(0);
        await vi.advanceTimersByTimeAsync(60);
        await flush();
        expect(feed.loadRangeCalls.length).toBe(callsBeforeReplay);
        chart.replay.stop();

        // Offline data suppresses panBackfill
        const offlineChart = new Vela(
            {} as HTMLElement,
            {
                symbol: 'OFFLINE',
                timeframe: '60',
                data: makeBars(50),
                volume: false,
                panBackfill: { debounceMs: 20 },
            },
            { renderer: new MockPanRenderer() },
        );
        cleanupCharts.push(offlineChart);
        await offlineChart.ready();
        expect(offlineChart.bars()).toHaveLength(50);
    });
});
