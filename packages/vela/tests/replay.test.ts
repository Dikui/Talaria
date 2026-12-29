// chart.replay — rewind to a past bar and reveal the following ones from the history in
// memory. Revealed bars travel the live-bar path; live updates pause meanwhile; stopping
// (or revealing the last bar) restores the full history and resumes them.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { BarStore, MultiProviderFeed, Vela } from '../src/index';
import * as velaPublic from '../src/index';
import type {
    IChartRenderer,
    RendererCapabilities,
    IndicatorRenderHandle,
    CrosshairEvent,
    ClickEvent,
    InputChangeEvent,
    VisibleRange,
} from '../src/core/ports/IChartRenderer';
import type { ScriptingEngine, EngineCapabilities, PreparedScript, ExecutionRequest, ExecutionHandlers, ExecutionSession } from '../src/core/ports/ScriptingEngine';
import type { MarketDataFeed, BarRange } from '../src/core/ports/MarketDataFeed';
import type { MarketConfig, VelaTheme } from '../src/core/options';
import type { OHLCV } from '../src/core/model/ohlcv';
import type { Pane } from '../src/core/model/scene';
import type { IndicatorModel } from '../src/core/model/indicator';
import type { ScenePatch } from '../src/core/model/patch';
import type { InputValue } from '../src/core/model/inputs';
import type { Unsubscribe } from '../src/core/util/types';
import { registerChartType, unregisterChartType, type SeriesDataEngineHost } from '../src/chart-types/registry';
import { registerNativeIndicator, unregisterNativeIndicator, type NativeIndicatorContext } from '../src/core/native-indicators/NativeIndicator';

const flush = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

/** The symbol's whole universe: `total` hourly bars, close = index (so a bar is identifiable). */
function universe(total: number): OHLCV[] {
    return Array.from({ length: total }, (_, i) => ({ time: T0 + i * HOUR, open: i, high: i + 1, low: i - 1, close: i, volume: 1 }));
}

/** Serves the NEWEST `cfg.bars` of a fixed universe; records ranges and live (un)subscriptions. */
class ReplayFeed implements MarketDataFeed {
    readonly all: OHLCV[];
    rangeCalls: BarRange[] = [];
    subs = 0;
    unsubs = 0;
    onBar: ((bar: OHLCV) => void) | null = null;

    constructor(total = 200) {
        this.all = universe(total);
    }

    async load(cfg: MarketConfig): Promise<OHLCV[]> {
        if (cfg.data?.length) return cfg.data;
        return this.all.slice(-(cfg.bars ?? 500));
    }

    /** While set, every ranged fetch waits on it — a source slow to serve old history. */
    gate: Promise<void> | null = null;

    async loadRange(_cfg: MarketConfig, range: BarRange): Promise<OHLCV[]> {
        this.rangeCalls.push({ ...range });
        if (this.gate) await this.gate;
        let out = this.all.filter((b) => (range.from == null || b.time >= range.from) && (range.to == null || b.time <= range.to));
        if (range.limit != null && out.length > range.limit) out = out.slice(-range.limit);
        return out;
    }

    subscribe(_cfg: MarketConfig, onBar: (bar: OHLCV) => void): Unsubscribe {
        this.subs += 1;
        this.onBar = onBar;
        return () => {
            this.unsubs += 1;
            this.onBar = null;
        };
    }
}

class FakeRenderer implements IChartRenderer {
    readonly capabilities: RendererCapabilities = {
        panes: true, paneManagement: false, fills: 'primitive', bgcolor: 'primitive', hline: 'native',
        markers: true, barcolor: 'approximated', perPointColor: true, drawings: true, userDrawings: false, tables: true, inputsUI: true,
    };
    readonly name = 'fake';
    readonly features: readonly string[] = [];
    priceStyleFeature: unknown = undefined;
    bars: OHLCV[] = [];
    setBarsCalls: { n: number; preserveView: boolean }[] = [];
    updated: OHLCV[] = [];
    nativePushes: Array<[string, unknown]> = [];
    applyFeature(): void {}
    readFeature(key: string): unknown { return key === 'priceStyle' ? this.priceStyleFeature : undefined; }
    mount(_c: HTMLElement, _t: VelaTheme): void {}
    setTheme(): void {}
    resize(): void {}
    destroy(): void {}
    setBars(bars: OHLCV[], opts?: { preserveView?: boolean }): void {
        this.bars = [...bars];
        this.setBarsCalls.push({ n: bars.length, preserveView: !!opts?.preserveView });
    }
    updateBar(bar: OHLCV): void {
        this.updated.push(bar);
        const last = this.bars[this.bars.length - 1];
        if (last && last.time === bar.time) this.bars[this.bars.length - 1] = bar;
        else this.bars.push(bar);
    }
    setNativeData(type: string, data: unknown): void { this.nativePushes.push([type, data]); }
    ensurePane(_p: Pane): void {}
    removePane(_id: string): void {}
    mountIndicator(model: IndicatorModel): IndicatorRenderHandle { return { id: model.id }; }
    updateIndicator(_h: IndicatorRenderHandle, _p: ScenePatch): void {}
    removeIndicator(_h: IndicatorRenderHandle): void {}
    setIndicatorInputs(_h: IndicatorRenderHandle, _v: Record<string, InputValue>): void {}
    setIndicatorVisible(_h: IndicatorRenderHandle, _v: boolean): void {}
    onInputChange(_cb: (e: InputChangeEvent) => void): Unsubscribe { return () => {}; }
    onRemoveIndicator(_cb: (id: string) => void): Unsubscribe { return () => {}; }
    onCrosshairMove(_cb: (e: CrosshairEvent) => void): Unsubscribe { return () => {}; }
    onClick(_cb: (e: ClickEvent) => void): Unsubscribe { return () => {}; }
    getVisibleRange(): VisibleRange | null { return null; }
    setVisibleRange(_r: VisibleRange): void {}
    onViewportChange(_cb: (r: VisibleRange) => void): Unsubscribe { return () => {}; }
}

/** Streaming engine recording every execution's newest bar and every bar notification. */
class RecordingEngine implements ScriptingEngine {
    readonly language = 'pine';
    readonly capabilities: EngineCapabilities = { streaming: true, visibleRange: false, inputs: true };
    executions: number[] = [];
    notifications = 0;

    prepare(_source: string, instanceId: string): Promise<PreparedScript> {
        return Promise.resolve({ language: 'pine', inputs: [], meta: { title: 'Rec', overlay: true }, reactsToViewport: false, token: { instanceId } });
    }

    execute(req: ExecutionRequest, handlers: ExecutionHandlers): ExecutionSession {
        const id = (req.prepared.token as { instanceId: string }).instanceId;
        const bars = req.getBars?.() ?? req.bars;
        this.executions.push(bars[bars.length - 1]?.close ?? NaN);
        handlers.onModel({
            id, title: 'Rec', overlay: true, paneHint: 'price',
            series: [{ id: `${id}:line:x#0`, title: 'Rec', paneId: 'unrouted', kind: 'line', points: bars.map((b) => ({ time: b.time, value: b.close })), style: { color: '#f00', width: 1, lineStyle: 'solid' } }],
            fills: [], backgrounds: [], priceLines: [], inputs: req.prepared.inputs, inputValues: req.inputs ?? {},
        });
        handlers.onDone?.();
        return { stop: () => {}, update: () => {}, setVisibleRange: () => {}, notifyBars: () => { this.notifications += 1; } };
    }
}

const EL = {} as unknown as HTMLElement;
const charts: Vela[] = [];
function make(opts: { live?: boolean; bars?: number; total?: number; priceStyle?: string; engine?: ScriptingEngine } = {}) {
    const feed = new ReplayFeed(opts.total ?? 200);
    const renderer = new FakeRenderer();
    if (opts.priceStyle) renderer.priceStyleFeature = opts.priceStyle;
    const chart = new Vela(EL, { symbol: 'AAA', timeframe: '60', bars: opts.bars ?? 100, live: opts.live ?? true, volume: false }, { renderer, engines: opts.engine ? [opts.engine] : [], dataFeed: feed });
    charts.push(chart);
    return { chart, feed, renderer };
}

afterEach(() => {
    for (const c of charts.splice(0)) c.destroy();
    unregisterChartType('replay-probe');
    unregisterNativeIndicator('replay-native');
    vi.restoreAllMocks();
});

describe('chart.replay', () => {
    it('start() cuts the history at `from`, pauses live updates, and reports the queue', async () => {
        const { chart, feed, renderer } = make();
        await chart.ready();
        expect(feed.subs).toBe(1);
        const shown = renderer.bars; // newest 100 of 200 → closes 100..199
        const from = shown[39]!.time;
        const starts: Array<{ cursorTime: number; remaining: number }> = [];
        chart.on('replay:start', (e) => starts.push(e));

        await chart.replay.start({ from });

        expect(renderer.bars.length).toBe(40);
        expect(renderer.bars[renderer.bars.length - 1]!.time).toBe(from);
        expect(feed.unsubs).toBe(1); // live paused
        expect(starts).toEqual([{ cursorTime: from, remaining: 60 }]);
        expect(chart.replay.state).toEqual({ active: true, playing: false, cursorTime: from, remaining: 60, nextTime: from + HOUR, intervalMs: 1000 });
    });

    it('step() reveals the next bar through the live-bar path (renderer, bar event, sessions)', async () => {
        const engine = new RecordingEngine();
        const { chart, renderer } = make({ engine });
        await chart.ready();
        chart.addIndicator('probe');
        await flush();
        const from = renderer.bars[49]!.time;
        await chart.replay.start({ from });
        await flush();
        // the indicator re-ran over the CUT history — its newest bar is the cursor bar
        expect(engine.executions[engine.executions.length - 1]).toBe(149);
        const notified = engine.notifications;
        const bars: OHLCV[] = [];
        const steps: Array<{ cursorTime: number; remaining: number }> = [];
        chart.on('bar', (b) => bars.push(b));
        chart.on('replay:step', (e) => steps.push(e));

        expect(chart.replay.step()).toBe(true);

        expect(renderer.updated.map((b) => b.close)).toEqual([150]);
        expect(bars.map((b) => b.close)).toEqual([150]);
        expect(steps).toEqual([{ cursorTime: from + HOUR, remaining: 49 }]);
        expect(engine.notifications).toBe(notified + 1);
        expect(chart.replay.state.cursorTime).toBe(from + HOUR);
    });

    it('play() reveals one bar per interval; pause() stops; play() again changes the pace', async () => {
        const { chart, renderer } = make();
        await chart.ready();
        await chart.replay.start({ from: renderer.bars[9]!.time });
        const events: string[] = [];
        chart.on('replay:play', (e) => events.push(`play:${e.intervalMs}`));
        chart.on('replay:pause', () => events.push('pause'));

        chart.replay.play(15);
        expect(chart.replay.state.playing).toBe(true);
        await sleep(100);
        chart.replay.pause();
        const revealed = renderer.updated.length;
        expect(revealed).toBeGreaterThanOrEqual(3);
        expect(chart.replay.state.playing).toBe(false);
        await sleep(60);
        expect(renderer.updated.length).toBe(revealed); // paused: nothing more

        chart.replay.play(10);
        chart.replay.play(20); // a pace change while playing
        expect(chart.replay.state.intervalMs).toBe(20);
        chart.replay.pause();
        expect(events).toEqual(['play:15', 'pause', 'play:10', 'play:20', 'pause']);
    });

    it('rejects a non-positive interval without changing the state', async () => {
        const { chart, renderer } = make();
        await chart.ready();
        await chart.replay.start({ from: renderer.bars[9]!.time });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        chart.replay.play(0);
        expect(warn).toHaveBeenCalled();
        expect(chart.replay.state.playing).toBe(false);
    });

    it('stop() restores the full history, re-runs indicators, resumes live, and heals the gap', async () => {
        const engine = new RecordingEngine();
        const { chart, feed, renderer } = make({ engine });
        await chart.ready();
        chart.addIndicator('probe');
        await flush();
        await chart.replay.start({ from: renderer.bars[29]!.time });
        chart.replay.step();
        const ends: string[] = [];
        chart.on('replay:end', (e) => ends.push(e.reason));
        feed.rangeCalls = [];

        chart.replay.stop();
        await flush();

        expect(renderer.bars.length).toBe(100);
        expect(renderer.bars[99]!.close).toBe(199);
        expect(engine.executions[engine.executions.length - 1]).toBe(199); // re-ran over the full history
        expect(feed.subs).toBe(2); // live resumed
        expect(feed.rangeCalls).toEqual([{ from: renderer.bars[99]!.time }]); // heal from the newest known bar
        expect(ends).toEqual(['stopped']);
        expect(chart.replay.state).toMatchObject({ active: false, playing: false, cursorTime: null, remaining: 0 });
        expect(chart.replay.step()).toBe(false);
    });

    it('revealing the last bar ends the replay as finished and resumes live', async () => {
        const { chart, feed, renderer } = make();
        await chart.ready();
        await chart.replay.start({ from: renderer.bars[97]!.time });
        const ends: string[] = [];
        chart.on('replay:end', (e) => ends.push(e.reason));

        expect(chart.replay.step()).toBe(true);
        expect(ends).toEqual([]);
        expect(chart.replay.step()).toBe(true);

        expect(ends).toEqual(['finished']);
        expect(renderer.bars.map((b) => b.close).slice(-3)).toEqual([197, 198, 199]);
        expect(feed.subs).toBe(2);
        expect(chart.replay.state.active).toBe(false);
    });

    it('seeking while active rewinds over the whole tape without ending the replay', async () => {
        const { chart, renderer } = make();
        await chart.ready();
        const full = [...renderer.bars];
        await chart.replay.start({ from: full[59]!.time });
        chart.replay.play(1000);
        const events: string[] = [];
        chart.on('replay:end', () => events.push('end'));
        chart.on('replay:pause', () => events.push('pause'));
        chart.on('replay:start', (e) => events.push(`start:${e.remaining}`));

        await chart.replay.start({ from: full[19]!.time }); // backward
        expect(renderer.bars.length).toBe(20);
        await chart.replay.start({ from: full[79]!.time }); // forward, past the old cursor
        expect(renderer.bars.length).toBe(80);

        expect(events).toEqual(['pause', 'start:80', 'start:20']);
        expect(chart.replay.state.playing).toBe(false);
    });

    it('a `from` older than the loaded history deepens it first', async () => {
        const { chart, feed, renderer } = make({ bars: 100, total: 300 });
        await chart.ready();
        const oldestLoaded = renderer.bars[0]!.time; // close 200
        feed.rangeCalls = [];

        await chart.replay.start({ from: oldestLoaded - 50 * HOUR }); // close 150

        expect(feed.rangeCalls.length).toBeGreaterThan(0);
        expect(renderer.bars[renderer.bars.length - 1]!.close).toBe(150);
        expect(chart.replay.state.remaining).toBe(49 + 100);
    });

    it('bounds span the whole walkable history, hidden bars included', async () => {
        const { chart, renderer } = make();
        expect(chart.replay.bounds).toBeNull();
        await chart.ready();
        const full = [...renderer.bars];
        expect(chart.replay.bounds).toEqual({ first: full[0]!.time, last: full[99]!.time });
        await chart.replay.start({ from: full[40]!.time });
        expect(chart.replay.bounds).toEqual({ first: full[0]!.time, last: full[99]!.time });
    });

    it('a replay that deepened the history hands the depth back when it ends', async () => {
        const { chart, renderer } = make({ bars: 100, total: 300 });
        await chart.ready();
        await chart.replay.start({ from: renderer.bars[0]!.time - 50 * HOUR });
        expect(chart.market.bars).toBeGreaterThan(100);

        chart.replay.stop();
        await flush();

        expect(chart.market.bars).toBe(100);
        expect(renderer.bars.length).toBe(100);
        expect(renderer.bars[99]!.close).toBe(299);
    });

    it('stop() cancels a start still loading older history and hands the depth back', async () => {
        const { chart, feed, renderer } = make({ bars: 100, total: 300 });
        await chart.ready();
        feed.gate = new Promise(() => {}); // the old history never arrives
        const pending = chart.replay.start({ from: renderer.bars[0]!.time - 50 * HOUR });
        await flush();
        expect(chart.market.bars).toBeGreaterThan(100);
        const ends: string[] = [];
        chart.on('replay:end', (e) => ends.push(e.reason));

        chart.replay.stop();
        await pending; // released, not left hanging
        await flush();

        expect(chart.replay.state.active).toBe(false);
        expect(chart.market.bars).toBe(100);
        expect(renderer.bars.length).toBe(100);
        expect(ends).toEqual([]); // no replay had started
        expect(feed.subs - feed.unsubs).toBe(1); // live updates run, exactly once
    });

    it('a market switch during a start\'s history load abandons it at the original depth', async () => {
        const { chart, feed, renderer } = make({ bars: 100, total: 300 });
        await chart.ready();
        feed.gate = new Promise(() => {});
        const pending = chart.replay.start({ from: renderer.bars[0]!.time - 50 * HOUR });
        await flush();
        feed.gate = null;

        await chart.setMarket({ symbol: 'BBB' });
        await pending;

        expect(chart.replay.state.active).toBe(false);
        expect(chart.market.bars).toBe(100);
        expect(renderer.bars.length).toBe(100);
    });

    it('starts at once while a progressive load is still converging, and keeps its cut as snapshots land', async () => {
        const all = universe(300);
        let emit: ((bars: OHLCV[]) => void) | null = null;
        let finish: ((bars: OHLCV[]) => void) | null = null;
        const feed = new ReplayFeed(300);
        (feed as MarketDataFeed).loadProgressive = (_cfg, onBatch) => {
            emit = onBatch;
            onBatch(all.slice(200)); // the newest 100 paint first
            return new Promise<OHLCV[]>((r) => (finish = r));
        };
        const renderer = new FakeRenderer();
        const chart = new Vela(EL, { symbol: 'AAA', timeframe: '60', bars: 300, live: true, volume: false }, { renderer, engines: [], dataFeed: feed });
        charts.push(chart);
        await chart.ready();
        expect(renderer.bars.length).toBe(100);

        const from = all[249]!.time;
        let started = false;
        void chart.replay.start({ from }).then(() => (started = true));
        await flush();
        expect(started).toBe(true); // no wait on the history still converging
        expect(chart.replay.state).toMatchObject({ cursorTime: from, remaining: 50 });

        emit!(all.slice(100)); // a deeper snapshot: 100 older bars join the head
        expect(renderer.bars.length).toBe(150);
        expect(renderer.bars[0]!.time).toBe(all[100]!.time);
        expect(chart.replay.state).toMatchObject({ cursorTime: from, remaining: 50 });

        const newer = { ...all[299]!, time: all[299]!.time + HOUR, close: 300 };
        finish!([...all, newer]); // the final answer: the rest of the head, and one bar past the tape
        await flush();
        expect(renderer.bars.length).toBe(250);
        expect(chart.replay.state).toMatchObject({ cursorTime: from, remaining: 51 });
        expect(chart.replay.bounds).toEqual({ first: all[0]!.time, last: newer.time });
    });

    it('ignores a `from` with no bar after it', async () => {
        const { chart, renderer } = make();
        await chart.ready();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await chart.replay.start({ from: renderer.bars[99]!.time });
        expect(warn).toHaveBeenCalled();
        expect(chart.replay.state.active).toBe(false);
        expect(renderer.bars.length).toBe(100);
    });

    it('a market switch ends the replay', async () => {
        const { chart, feed, renderer } = make();
        await chart.ready();
        await chart.replay.start({ from: renderer.bars[49]!.time });
        chart.replay.play(1000);
        const ends: string[] = [];
        chart.on('replay:end', (e) => ends.push(e.reason));

        await chart.setMarket({ symbol: 'BBB' });

        expect(ends).toEqual(['market']);
        expect(chart.replay.state).toMatchObject({ active: false, playing: false });
        expect(renderer.bars.length).toBe(100);
        expect(feed.subs).toBe(2); // the switch's own live restart
    });

    it('a timeframe switch keeps the replay: same point, still playing, live still off', async () => {
        const { chart, feed, renderer } = make();
        await chart.ready();
        const cursor = renderer.bars[49]!.time;
        await chart.replay.start({ from: cursor });
        chart.replay.play(10_000);
        const events: string[] = [];
        chart.on('replay:end', (e) => events.push(`end:${e.reason}`));
        chart.on('replay:start', () => events.push('start'));
        chart.on('market:changed', () => events.push('market'));
        const subs = feed.subs;

        await chart.setMarket({ timeframe: '30' }); // finer: every 30m bar of the revealed hour stays
        await flush();

        expect(events).toEqual(['start', 'market']);
        expect(chart.replay.state).toMatchObject({ active: true, playing: true, cursorTime: cursor });
        expect(feed.subs).toBe(subs); // no live subscription while replaying
        chart.replay.stop();
    });

    it('the replay reads active all through a timeframe switch — no off/on while the new bars load', async () => {
        const { chart, feed, renderer } = make();
        await chart.ready();
        await chart.replay.start({ from: renderer.bars[49]!.time });
        let release: (() => void) | null = null;
        const gate = new Promise<void>((r) => (release = r));
        const load = feed.load.bind(feed);
        feed.load = async (cfg) => {
            await gate;
            return load(cfg);
        };

        const switching = chart.setMarket({ timeframe: '30' });
        expect(chart.replay.state.active).toBe(true); // the new bars are still on their way
        release!();
        await switching;
        expect(chart.replay.state.active).toBe(true);
    });

    it('stop() while a replay is carried over a switch cancels it for good', async () => {
        const { chart, feed, renderer } = make();
        await chart.ready();
        await chart.replay.start({ from: renderer.bars[49]!.time });
        const ends: string[] = [];
        chart.on('replay:end', (e) => ends.push(e.reason));
        let release: (() => void) | null = null;
        const gate = new Promise<void>((r) => (release = r));
        const load = feed.load.bind(feed);
        feed.load = async (cfg) => {
            await gate;
            return load(cfg);
        };
        const subs = feed.subs;

        const switching = chart.setMarket({ timeframe: '30' });
        chart.replay.stop();
        release!();
        await switching;
        await flush();

        expect(chart.replay.state.active).toBe(false);
        expect(ends).toEqual(['stopped']);
        expect(feed.subs).toBe(subs + 1); // back to live
        expect(renderer.bars.length).toBe(100);
    });

    it('a symbol switch landing while a replay is carried over ends it', async () => {
        const { chart, feed, renderer } = make();
        await chart.ready();
        await chart.replay.start({ from: renderer.bars[49]!.time });
        const ends: string[] = [];
        chart.on('replay:end', (e) => ends.push(e.reason));
        let release: (() => void) | null = null;
        const gate = new Promise<void>((r) => (release = r));
        const load = feed.load.bind(feed);
        feed.load = async (cfg) => {
            if (cfg.symbol === 'AAA' && cfg.timeframe === '30') await gate;
            return load(cfg);
        };

        void chart.setMarket({ timeframe: '30' });
        await chart.setMarket({ symbol: 'BBB' });
        release!();
        await flush();

        expect(chart.replay.state.active).toBe(false);
        expect(ends).toEqual(['market']);
    });

    it('switching to a coarser timeframe hides the bar still open at the replay point', async () => {
        const { chart, renderer } = make();
        await chart.ready();
        const cursor = renderer.bars[49]!.time;
        await chart.replay.start({ from: cursor });

        await chart.setMarket({ timeframe: '240' }); // a 4h bar opened 3h before the revealed hour closes is not closed yet
        await flush();

        expect(chart.replay.state).toMatchObject({ active: true, cursorTime: cursor - 3 * HOUR });
    });

    it('a carried replay point older than the new series deepens it, then resumes', async () => {
        const { chart, feed, renderer } = make({ bars: 100, total: 300 });
        await chart.ready();
        const cursor = renderer.bars[0]!.time;
        await chart.replay.start({ from: cursor });
        const ends: string[] = [];
        chart.on('replay:end', (e) => ends.push(e.reason));
        feed.rangeCalls = [];

        await chart.setMarket({ timeframe: '120' }); // the point sits 1h before the loaded head
        expect(chart.replay.state.active).toBe(true); // on all along, while the older bars load
        await vi.waitFor(() => expect(chart.replay.state.cursorTime).not.toBeNull());

        expect(feed.rangeCalls.length).toBeGreaterThan(0); // deepened
        expect(chart.replay.state.cursorTime).toBe(cursor - HOUR);
        expect(ends).toEqual([]);
    });

    it.each(['resume', 'stop'] as const)('keeps the incoming tape private until a carried replay can %s', async (action) => {
        const feed = new MultiProviderFeed(new BarStore());
        const renderer = new FakeRenderer();
        const subscribe = vi.fn(() => () => {});
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let waiting = false;
        await feed.registerProvider('TEST', {
            subscribe,
            getBars: async (_, tf, range) => {
                if (tf === '120' && range.to != null) {
                    waiting = true;
                    await gate;
                    return [];
                }
                return universe(12).map((b, i) => ({ ...b, time: T0 + i * HOUR * (tf === '120' ? 2 : 1) }));
            },
        });
        const chart = new Vela(EL, { symbol: 'TEST:AAA', timeframe: '60', bars: 12, live: true, volume: false }, { renderer, engines: [], dataFeed: feed });
        charts.push(chart);
        await chart.ready();
        await chart.replay.start({ from: T0 });
        renderer.setBarsCalls.length = 0;
        subscribe.mockClear();
        try {
            await chart.setMarket({ timeframe: '120' });
            await vi.waitFor(() => expect(waiting).toBe(true));
            await flush();
            expect(chart.replay.state.active).toBe(true);
            expect(renderer.setBarsCalls.every(({ n }) => n === 0)).toBe(true);
            expect(chart.bars()).toEqual([]);
            expect(subscribe).not.toHaveBeenCalled();
            if (action === 'stop') chart.replay.stop();
        } finally {
            release();
        }
        if (action === 'stop') {
            await vi.waitFor(() => expect(renderer.bars).toHaveLength(12));
            expect(chart.replay.state.active).toBe(false);
            expect(subscribe).toHaveBeenCalledTimes(1);
        } else {
            await vi.waitFor(() => expect(chart.replay.state.nextTime).toBe(T0));
            expect(renderer.bars).toEqual([]);
            expect(subscribe).not.toHaveBeenCalled();
            expect(chart.replay.step()).toBe(true);
            expect(renderer.bars.map(b => b.time)).toEqual([T0]);
        }
    });

    it('ends a carried replay as market and restores bars and live when all new bars closed by revealedEnd', async () => {
        const h1 = universe(12);
        const h2 = universe(4).map((b, i) => ({ ...b, time: T0 + i * 2 * HOUR })); // [t0..t6], all closed by t8
        const feed = new MultiProviderFeed(new BarStore());
        const subscribe = vi.fn(() => () => {});
        await feed.registerProvider('TEST', {
            subscribe,
            getBars: async (_, tf) => (tf === '120' ? h2 : h1),
        });
        const renderer = new FakeRenderer();
        const chart = new Vela(EL, { symbol: 'TEST:AAA', timeframe: '60', bars: 12, live: true, volume: false }, { renderer, engines: [], dataFeed: feed });
        charts.push(chart);
        await chart.ready();
        await chart.replay.start({ from: h1[7]!.time }); // revealedEnd = t8
        const ends: string[] = [];
        chart.on('replay:end', (e) => ends.push(e.reason));
        subscribe.mockClear();

        await chart.setMarket({ timeframe: '120' });
        await vi.waitFor(() => expect(ends).toEqual(['market']));

        expect(chart.replay.state.active).toBe(false);
        expect(renderer.bars.map((b) => b.time)).toEqual(h2.map((b) => b.time));
        expect(subscribe).toHaveBeenCalledTimes(1);
    });

    it('stopping inside replay:start after carried deepening does not duplicate bars or replay:end', async () => {
        const feed = new MultiProviderFeed(new BarStore());
        const subscribe = vi.fn(() => () => {});
        await feed.registerProvider('TEST', {
            subscribe,
            getBars: async (_, tf, range) => {
                if (tf === '120' && range.to != null) return [];
                return universe(12).map((b, i) => ({ ...b, time: T0 + i * HOUR * (tf === '120' ? 2 : 1) }));
            },
        });
        const renderer = new FakeRenderer();
        const chart = new Vela(EL, { symbol: 'TEST:AAA', timeframe: '60', bars: 12, live: true, volume: false }, { renderer, engines: [], dataFeed: feed });
        charts.push(chart);
        await chart.ready();
        await chart.replay.start({ from: T0 });
        const ends: string[] = [];
        chart.on('replay:end', (e) => ends.push(e.reason));
        chart.on('replay:start', () => chart.replay.stop());
        subscribe.mockClear();

        await chart.setMarket({ timeframe: '120' });
        await vi.waitFor(() => expect(ends.length).toBeGreaterThan(0));
        await flush();

        expect(ends).toEqual(['stopped']);
        expect(chart.replay.state.active).toBe(false);
        expect(renderer.bars).toHaveLength(12);
        expect(subscribe).toHaveBeenCalledTimes(1);
    });

    it('stopping synchronously inside replay:start on carryNow does not leak duplicate live subscriptions or future bars', async () => {
        const feed = new MultiProviderFeed(new BarStore());
        let activeSubs = 0;
        const activeListeners = new Set<(bar: OHLCV) => void>();
        const subscribe = vi.fn((_symbol: string, _tf: string, onBar: (bar: OHLCV) => void) => {
            let open = true;
            activeSubs += 1;
            const deliver = (bar: OHLCV) => {
                if (open) onBar(bar);
            };
            activeListeners.add(deliver);
            return () => {
                if (!open) return;
                open = false;
                activeSubs -= 1;
                activeListeners.delete(deliver);
            };
        });
        await feed.registerProvider('TEST', {
            subscribe,
            getBars: async (_, tf, range) => {
                if (tf === '120' && range.to != null) return [];
                return universe(12).map((b, i) => ({ ...b, time: T0 + i * HOUR * (tf === '120' ? 2 : 1) }));
            },
        });
        const renderer = new FakeRenderer();
        const chart = new Vela(EL, { symbol: 'TEST:AAA', timeframe: '60', bars: 12, live: true, volume: false }, { renderer, engines: [], dataFeed: feed });
        charts.push(chart);
        await chart.ready();
        await chart.replay.start({ from: T0 + 3 * HOUR }); // revealedEnd = T0 + 4h, inside '120' loaded range (carryNow)

        const off = chart.on('replay:start', () => chart.replay.stop());
        subscribe.mockClear();

        await chart.setMarket({ timeframe: '120' });
        await flush();

        expect(subscribe).toHaveBeenCalledTimes(1);
        expect(activeSubs).toBe(1);
        expect(chart.replay.state.active).toBe(false);
        expect(renderer.bars).toHaveLength(12);

        off();
        await chart.replay.start({ from: T0 });
        expect(activeSubs).toBe(0);
        expect(chart.bars().map((b) => b.time)).toEqual([T0]);
        expect(renderer.bars.map((b) => b.time)).toEqual([T0]);

        const futureBar: OHLCV = { time: T0 + 2 * HOUR, open: 23300, high: 23500, low: 23200, close: 23400, volume: 10 };
        for (const deliver of activeListeners) deliver(futureBar);
        expect(chart.bars().map((b) => b.time)).toEqual([T0]);
        expect(renderer.bars.map((b) => b.time)).toEqual([T0]);

        chart.destroy();
        expect(activeSubs).toBe(0);
    });

    it('destroying while a carried replay waits on loadRange cancels restoration cleanly', async () => {
        const feed = new MultiProviderFeed(new BarStore());
        const subscribe = vi.fn(() => () => {});
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let waiting = false;
        await feed.registerProvider('TEST', {
            subscribe,
            getBars: async (_, tf, range) => {
                if (tf === '120' && range.to != null) {
                    waiting = true;
                    await gate;
                    return [];
                }
                return universe(12).map((b, i) => ({ ...b, time: T0 + i * HOUR * (tf === '120' ? 2 : 1) }));
            },
        });
        const renderer = new FakeRenderer();
        const chart = new Vela(EL, { symbol: 'TEST:AAA', timeframe: '60', bars: 12, live: true, volume: false }, { renderer, engines: [], dataFeed: feed });
        charts.push(chart);
        await chart.ready();
        await chart.replay.start({ from: T0 });
        await chart.setMarket({ timeframe: '120' });
        await vi.waitFor(() => expect(waiting).toBe(true));

        renderer.setBarsCalls.length = 0;
        subscribe.mockClear();
        chart.destroy();
        release();
        await flush();

        expect(renderer.setBarsCalls).toEqual([]);
        expect(subscribe).not.toHaveBeenCalled();
    });

    it('a second timeframe switch discards the first switch’s parked history', async () => {
        const { chart, feed, renderer } = make({ bars: 100, total: 300 });
        await chart.ready();
        const cursor = renderer.bars[0]!.time;
        await chart.replay.start({ from: cursor });
        let release!: () => void;
        feed.gate = new Promise<void>((resolve) => { release = resolve; });
        const subs = feed.subs;
        await chart.setMarket({ timeframe: '120' });
        await vi.waitFor(() => expect(feed.rangeCalls.length).toBeGreaterThan(0));
        expect(chart.bars()).toEqual([]);
        await chart.setMarket({ timeframe: '30' });
        release();
        await flush();
        expect(chart.market.timeframe).toBe('30');
        expect(chart.replay.state).toMatchObject({ active: true, cursorTime: cursor });
        expect(renderer.bars.map(b => b.time)).toEqual([cursor]);
        expect(feed.subs).toBe(subs);
    });

    it('switching to a coarser timeframe carries only closed native bars when computing revealedEnd and round-trips losslessly', async () => {
        const h1 = universe(12);
        const h2: OHLCV[] = [];
        for (let i = 0; i + 1 < h1.length; i += 2) {
            const a = h1[i]!;
            const b = h1[i + 1]!;
            h2.push({ time: a.time, open: a.open, high: Math.max(a.high, b.high), low: Math.min(a.low, b.low), close: b.close, volume: (a.volume ?? 0) + (b.volume ?? 0) });
        }
        const seriesFor = (tf?: string): OHLCV[] => (tf === '120' ? h2 : h1);
        const feed: MarketDataFeed = {
            async load(cfg) {
                if (cfg.data !== undefined) return cfg.data;
                return seriesFor(cfg.timeframe).slice(-(cfg.bars ?? 500));
            },
            async loadRange(cfg, range) {
                let out = seriesFor(cfg.timeframe).filter((b) => (range.from == null || b.time >= range.from) && (range.to == null || b.time <= range.to));
                if (range.limit != null && out.length > range.limit) out = out.slice(-range.limit);
                return out;
            },
            subscribe: () => () => {},
        };
        const renderer = new FakeRenderer();
        const chart = new Vela(EL, { symbol: 'AAA', timeframe: '60', bars: 12, live: true, volume: false }, { renderer, engines: [], dataFeed: feed });
        charts.push(chart);
        await chart.ready();

        await chart.replay.start({ from: h1[2]!.time });
        // Only [t0, t1, t2] are closed (revealedEnd = t3); no intrabar forming bar can be injected.
        expect(chart.replay.state).toMatchObject({ active: true, cursorTime: h1[2]!.time, nextTime: h1[3]!.time });

        await chart.setMarket({ timeframe: '120' });
        await flush();

        expect(renderer.bars.map((b) => b.time)).toEqual([h1[0]!.time]); // 2h [t2, t4) must stay hidden
        expect(chart.replay.state).toMatchObject({ active: true, cursorTime: h1[0]!.time, nextTime: h1[2]!.time });

        await chart.setMarket({ timeframe: '60' });
        await flush();
        expect(renderer.bars.map((b) => b.time)).toEqual([h1[0]!.time, h1[1]!.time, h1[2]!.time]);
        expect(chart.replay.state).toMatchObject({ active: true, cursorTime: h1[2]!.time, nextTime: h1[3]!.time });

        // stepUpdate() advances whole native bars rather than fabricating a forming bar.
        expect(chart.replay.stepUpdate()).toBe(true);
        expect(renderer.bars[renderer.bars.length - 1]).toEqual(h1[3]);
    });

    it('switching to a coarser timeframe before its first bar closes yields cut === 0 and preserves replay state', async () => {
        const h1 = universe(12);
        const h2: OHLCV[] = [];
        for (let i = 0; i + 1 < h1.length; i += 2) {
            const a = h1[i]!;
            const b = h1[i + 1]!;
            h2.push({ time: a.time, open: a.open, high: Math.max(a.high, b.high), low: Math.min(a.low, b.low), close: b.close, volume: (a.volume ?? 0) + (b.volume ?? 0) });
        }
        const seriesFor = (tf?: string): OHLCV[] => (tf === '120' ? h2 : h1);
        const feed: MarketDataFeed = {
            async load(cfg) {
                if (cfg.data !== undefined) return cfg.data;
                return seriesFor(cfg.timeframe).slice(-(cfg.bars ?? 500));
            },
            async loadRange(cfg, range) {
                let out = seriesFor(cfg.timeframe).filter((b) => (range.from == null || b.time >= range.from) && (range.to == null || b.time <= range.to));
                if (range.limit != null && out.length > range.limit) out = out.slice(-range.limit);
                return out;
            },
            subscribe: () => () => {},
        };
        const renderer = new FakeRenderer();
        const chart = new Vela(EL, { symbol: 'AAA', timeframe: '60', bars: 12, live: true, volume: false }, { renderer, engines: [], dataFeed: feed });
        charts.push(chart);
        await chart.ready();

        await chart.replay.start({ from: h1[0]!.time }); // only t0 closed (cutoff = t1)
        await chart.setMarket({ timeframe: '120' });
        await vi.waitFor(() => expect(chart.replay.state.nextTime).toBe(h1[0]!.time));

        expect(renderer.bars).toEqual([]);
        expect(chart.replay.state).toMatchObject({ active: true, cursorTime: null, nextTime: h1[0]!.time });

        await chart.setMarket({ timeframe: '60' });
        await flush();
        expect(renderer.bars.map((b) => b.time)).toEqual([h1[0]!.time]);
        expect(chart.replay.state).toMatchObject({ active: true, cursorTime: h1[0]!.time, nextTime: h1[1]!.time });

        await chart.setMarket({ timeframe: '120' });
        await vi.waitFor(() => expect(chart.replay.state.nextTime).toBe(h1[0]!.time));
        expect(chart.replay.step()).toBe(true);
        expect(renderer.bars).toEqual([h2[0]!]);
    });

    it('native indicators restart without live data, and live again on stop and on finish', async () => {
        const contexts: NativeIndicatorContext[] = [];
        registerNativeIndicator({
            type: 'replay-native', title: 'Replay native', paneHint: 'price', overlay: true,
            inputsSchema: () => [], defaultInputs: () => ({}),
            create: () => ({
                start(ctx: NativeIndicatorContext) { contexts.push(ctx); ctx.emit({}); },
                onBars() {}, onViewport() {}, setInputs() {}, suspend() {}, resume() {}, stop() {},
            }),
        });
        const { chart, renderer } = make();
        await chart.ready();
        chart.addNativeIndicator('replay-native');
        await flush();
        const live = (): boolean[] => contexts.map((c) => c.live);
        expect(live()).toEqual([true]);

        await chart.replay.start({ from: renderer.bars[49]!.time });
        await flush();
        expect(live()).toEqual([true, false]);
        chart.replay.stop();
        await flush();
        expect(live()).toEqual([true, false, true]);

        await chart.replay.start({ from: renderer.bars[98]!.time });
        await flush();
        chart.replay.step(); // the last hidden bar → finished
        await flush();
        expect(live()).toEqual([true, false, true, false, true]);
    });

    it('chart-type data engines are rebuilt without live data and follow each revealed bar', async () => {
        const hosts: SeriesDataEngineHost[] = [];
        const onBars: number[] = [];
        registerChartType({
            id: 'replay-probe',
            dataEngine: () => {
                let host: SeriesDataEngineHost | null = null;
                return {
                    start: (h) => { host = h; hosts.push(h); },
                    suspend: () => {}, resume: () => {}, stop: () => {},
                    onBars: () => { onBars.push(host!.bars().length); },
                };
            },
        });
        const { chart, renderer } = make({ priceStyle: 'replay-probe' });
        await chart.ready();
        await flush();
        expect(hosts.map((h) => h.live)).toEqual([true]);

        await chart.replay.start({ from: renderer.bars[39]!.time });
        await flush();
        expect(hosts.map((h) => h.live)).toEqual([true, false]);
        expect(hosts[1]!.bars().length).toBe(40); // never sees past the cursor

        onBars.length = 0;
        chart.replay.step();
        expect(onBars).toEqual([41]);

        chart.replay.stop();
        await flush();
        expect(hosts.map((h) => h.live)).toEqual([true, false, true]);
    });

    it('script alerts stay quiet while replaying, and come back once it ends', async () => {
        /** Raises an alert on every bar notification, like a script alerting on each close. */
        class AlertingEngine extends RecordingEngine {
            override execute(req: ExecutionRequest, handlers: ExecutionHandlers): ExecutionSession {
                const session = super.execute(req, handlers);
                const bars = (): OHLCV[] => req.getBars?.() ?? req.bars;
                return {
                    ...session,
                    notifyBars: () => {
                        const last = bars()[bars().length - 1]!;
                        handlers.onAlert?.({ id: 'a', message: `close ${last.close}`, time: last.time, barIndex: bars().length - 1 });
                    },
                };
            }
        }
        const { chart, feed, renderer } = make({ engine: new AlertingEngine() });
        await chart.ready();
        const handle = chart.addIndicator('alerter');
        await flush();
        const chartAlerts: string[] = [];
        const handleAlerts: string[] = [];
        chart.on('alert', (a) => chartAlerts.push(a.message));
        handle.on('alert', (a) => handleAlerts.push(a.message));
        const newest = renderer.bars[renderer.bars.length - 1]!;

        feed.onBar!({ ...newest, time: newest.time + HOUR, close: 500 }); // a live bar alerts
        await flush();
        expect(chartAlerts).toEqual(['close 500']);

        await chart.replay.start({ from: renderer.bars[60]!.time });
        await flush();
        chart.replay.step();
        chart.replay.step();
        chart.replay.play(5);
        await sleep(60);
        chart.replay.pause();
        await flush();
        expect(chart.replay.state.remaining).toBeLessThan(39); // bars were revealed…
        expect(chartAlerts).toEqual(['close 500']); // …without a single alert
        expect(handleAlerts).toEqual(['close 500']);

        chart.replay.stop();
        await flush();
        const last = renderer.bars[renderer.bars.length - 1]!;
        feed.onBar!({ ...last, time: last.time + HOUR, close: 600 });
        await flush();
        expect(chartAlerts[chartAlerts.length - 1]).toBe('close 600'); // live again
        expect(chartAlerts.every((m) => m === 'close 500' || m === 'close 600')).toBe(true); // never a replayed bar
    });
});

describe('native-only public replay exports', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('does not export synthetic lowerTimeframeTicks, barsToTicks, ReplayTick, or setTicks', async () => {
        expect('lowerTimeframeTicks' in velaPublic).toBe(false);
        expect('barsToTicks' in velaPublic).toBe(false);
        expect('ReplayTick' in velaPublic).toBe(false);
        expect('ReplayTickSource' in velaPublic).toBe(false);
        const { chart } = make();
        await chart.ready();
        expect('setTicks' in chart.replay).toBe(false);
    });

    it('steps and plays strictly whole native OHLCV bars without emitting replay:tick', async () => {
        const { chart, renderer } = make();
        await chart.ready();
        const full = [...renderer.bars];
        await chart.replay.start({ from: full[49]!.time });
        const ticks: unknown[] = [];
        const steps: number[] = [];
        chart.on('replay:tick', (e) => ticks.push(e));
        chart.on('replay:step', (e) => steps.push(e.cursorTime));
        renderer.updated = [];

        expect(chart.replay.stepUpdate()).toBe(true);
        expect(renderer.updated).toEqual([full[50]]);
        expect(steps).toEqual([full[50]!.time]);
        expect(ticks).toEqual([]);

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        chart.replay.play(50);
        await vi.advanceTimersByTimeAsync(110);
        chart.replay.pause();

        expect(renderer.updated).toEqual([full[50], full[51], full[52]]);
        expect(steps).toEqual([full[50]!.time, full[51]!.time, full[52]!.time]);
        expect(ticks).toEqual([]);
        expect(chart.replay.state).toMatchObject({ cursorTime: full[52]!.time, remaining: 47, nextTime: full[53]!.time });
    });
});
