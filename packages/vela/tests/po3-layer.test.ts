import { describe, expect, it, vi } from 'vitest';
import type { OHLCV } from '../src/core/model/ohlcv';
import type { VelaTheme } from '../src/core/options';
import type { NativeIndicatorContext, NativeIndicatorOutput } from '../src/core/native-indicators/NativeIndicator';
import type { DataControl } from '../src/core/DataControl';
import {
    buildPo3LayerData,
    po3Descriptor,
    resolvePo3Timeframes,
    type Po3LayerData,
} from '../src/core/native-indicators/po3';
import { CoordinateSystem } from '../src/renderers/native/core/CoordinateSystem';
import {
    computePo3Layout,
    computeVpvrReserveWidth,
    PO3_LEFT_PAD,
    PO3_MAIN_GAP,
    PO3_MIN_BODY_H,
    PO3_OPEN_LABEL_MIN_GAP,
    PO3_RIGHT_PAD,
    PO3_VPVR_GAP,
    paintPo3,
} from '../src/renderers/native/po3/paintPo3';
import { Po3Renderer } from '../src/renderers/native/po3/Po3Renderer';

const THEME: VelaTheme = {
    background: '#090b0f',
    textColor: '#8e95a5',
    gridColor: '#12151d',
    borderColor: '#1c202b',
    upColor: '#1d8a78',
    downColor: '#ad4350',
    fontFamily: 'sans-serif',
};

const H4_MS = 4 * 3_600_000;
const D1_MS = 86_400_000;

function bar(time: number, open: number, high: number, low: number, close: number): OHLCV {
    return { time, open, high, low, close, volume: 100 };
}

function makeCoords(width = 800, height = 400, rightOffset = 20, barSpacing = 20): CoordinateSystem {
    const coords = new CoordinateSystem();
    coords.setSize(width, height, 1);
    coords.setBars([0, 60_000, 120_000]);
    coords.setViewport({ barSpacing, rightOffset });
    return coords;
}

interface DrawLog {
    fills: Array<{ x: number; y: number; w: number; h: number; alpha: number; style: string }>;
    strokes: Array<{ x: number; y: number; w: number; h: number; alpha: number; style: string; dash: number[] }>;
    texts: Array<{ text: string; x: number; y: number; alpha: number; font: string }>;
    lines: Array<{ dash: number[]; alpha: number }>;
    clips: Array<{ x: number; y: number; w: number; h: number }>;
    clears: number;
}

function recordingCtx(charWidthFactor = 0.6): { ctx: CanvasRenderingContext2D; log: DrawLog } {
    const log: DrawLog = { fills: [], strokes: [], texts: [], lines: [], clips: [], clears: 0 };
    const state = {
        fillStyle: '',
        strokeStyle: '',
        alpha: 1,
        dash: [] as number[],
        font: '10px sans-serif',
        textAlign: '',
        textBaseline: '',
        lastRect: null as { x: number; y: number; w: number; h: number } | null,
    };
    const noop = (): void => undefined;
    const parseFontPx = (): number => {
        const m = /(\d+(?:\.\d+)?)px/.exec(state.font);
        return m ? Number(m[1]) : 10;
    };
    const ctx = {
        set fillStyle(v: string) { state.fillStyle = v; },
        get fillStyle() { return state.fillStyle; },
        set strokeStyle(v: string) { state.strokeStyle = v; },
        get strokeStyle() { return state.strokeStyle; },
        set globalAlpha(v: number) { state.alpha = v; },
        get globalAlpha() { return state.alpha; },
        set font(v: string) { state.font = v; },
        get font() { return state.font; },
        set textAlign(v: string) { state.textAlign = v; },
        get textAlign() { return state.textAlign; },
        set textBaseline(v: string) { state.textBaseline = v; },
        get textBaseline() { return state.textBaseline; },
        lineWidth: 1,
        direction: 'ltr',
        setTransform: noop,
        clearRect: () => { log.clears += 1; },
        save: noop,
        restore: noop,
        beginPath: () => { state.lastRect = null; },
        rect: (x: number, y: number, w: number, h: number) => { state.lastRect = { x, y, w, h }; },
        clip: () => { if (state.lastRect) log.clips.push(state.lastRect); },
        moveTo: noop,
        lineTo: noop,
        stroke: () => { log.lines.push({ dash: [...state.dash], alpha: state.alpha }); },
        setLineDash: (d: number[]) => { state.dash = [...d]; },
        measureText: (text: string) => ({ width: text.length * parseFontPx() * charWidthFactor }),
        fillRect: (x: number, y: number, w: number, h: number) => {
            log.fills.push({ x, y, w, h, alpha: state.alpha, style: state.fillStyle });
        },
        strokeRect: (x: number, y: number, w: number, h: number) => {
            log.strokes.push({ x, y, w, h, alpha: state.alpha, style: state.strokeStyle, dash: [...state.dash] });
        },
        fillText: (text: string, x: number, y: number) => {
            log.texts.push({ text, x, y, alpha: state.alpha, font: state.font });
        },
    } as unknown as CanvasRenderingContext2D;
    return { ctx, log };
}

describe('resolvePo3Timeframes', () => {
    it('maps chart resolutions to the expected HTF pair and returns null at >= 1W', () => {
        expect(resolvePo3Timeframes('1')).toEqual({ htf1: { tf: '240', label: '4H' }, htf2: { tf: '1D', label: '1D' } });
        expect(resolvePo3Timeframes('15')).toEqual({ htf1: { tf: '240', label: '4H' }, htf2: { tf: '1D', label: '1D' } });
        expect(resolvePo3Timeframes('60')).toEqual({ htf1: { tf: '240', label: '4H' }, htf2: { tf: '1D', label: '1D' } });
        expect(resolvePo3Timeframes('120')).toEqual({ htf1: { tf: '240', label: '4H' }, htf2: { tf: '1D', label: '1D' } });
        expect(resolvePo3Timeframes('240')).toEqual({ htf1: { tf: '1D', label: '1D' }, htf2: { tf: '1W', label: '1W' } });
        expect(resolvePo3Timeframes('4h')).toEqual({ htf1: { tf: '1D', label: '1D' }, htf2: { tf: '1W', label: '1W' } });
        expect(resolvePo3Timeframes('1D')).toEqual({ htf1: { tf: '1W', label: '1W' }, htf2: { tf: '1M', label: '1M' } });
        expect(resolvePo3Timeframes('1W')).toBeNull();
        expect(resolvePo3Timeframes('1M')).toBeNull();
    });
});

describe('buildPo3LayerData', () => {
    it('builds labeled 4H-2 / 4H-1 / 4H* / 1D* candles and excludes future bars', () => {
        const latestMainTime = 10 * D1_MS + 5 * 3_600_000; // mid-day inside the 1D and 2nd 4H bar
        const htf1Bars = [
            bar(10 * D1_MS - H4_MS, 100, 104, 98, 102),
            bar(10 * D1_MS, 102, 108, 101, 106),
            bar(10 * D1_MS + H4_MS, 106, 110, 104, 109),
            bar(10 * D1_MS + 2 * H4_MS, 109, 120, 108, 119), // future bar -> excluded
        ];
        const htf2Bars = [
            bar(9 * D1_MS, 95, 103, 94, 102),
            bar(10 * D1_MS, 102, 110, 101, 109),
            bar(11 * D1_MS, 109, 115, 108, 112), // future bar -> excluded
        ];
        const data = buildPo3LayerData({
            htf1Spec: { tf: '240', label: '4H' },
            htf1Bars,
            htf2Spec: { tf: '1D', label: '1D' },
            htf2Bars,
            config: { countHtf1: 3, countHtf2: 1, showOpenLines: true },
            latestMainTime,
            live: true,
        });
        expect(data.candles.map((c) => c.label)).toEqual(['4H-2', '4H-1', '4H*', '1D*']);
        expect(data.candles.map((c) => c.forming)).toEqual([false, false, true, true]);
        expect(data.openLines.map((l) => l.label)).toEqual(['4H Open', '1D Open']);
        expect(data.openLines.map((l) => l.price)).toEqual([106, 102]);
    });

    it('omits open lines when showOpenLines is false and omits group 2 when countHtf2 is 0', () => {
        const data = buildPo3LayerData({
            htf1Spec: { tf: '240', label: '4H' },
            htf1Bars: [bar(0, 100, 105, 99, 104)],
            htf2Spec: { tf: '1D', label: '1D' },
            htf2Bars: [bar(0, 90, 110, 88, 104)],
            config: { countHtf1: 2, countHtf2: 0, showOpenLines: false },
            latestMainTime: 60_000,
        });
        expect(data.candles).toHaveLength(1);
        expect(data.openLines).toEqual([]);
    });

    it('uses calendar month buckets for 1M forming state across 31-day month boundaries', () => {
        const dec01 = Date.UTC(2026, 11, 1); // 2026-12-01T00:00:00Z
        const dec31 = Date.UTC(2026, 11, 31); // 2026-12-31T00:00:00Z
        const jan01 = Date.UTC(2027, 0, 1); // 2027-01-01T00:00:00Z
        const decBar = bar(dec01, 95, 108, 94, 104);
        const janBar = bar(jan01, 104, 110, 103, 109);

        const atDec31 = buildPo3LayerData({
            htf1Spec: { tf: '1W', label: '1W' },
            htf1Bars: [],
            htf2Spec: { tf: '1M', label: '1M' },
            htf2Bars: [decBar],
            config: { countHtf1: 1, countHtf2: 1, showOpenLines: true },
            latestMainTime: dec31,
            live: true,
        });
        expect(atDec31.candles.map((c) => ({ label: c.label, forming: c.forming }))).toEqual([
            { label: '1M*', forming: true },
        ]);

        const atJan01WithoutNewMonth = buildPo3LayerData({
            htf1Spec: { tf: '1W', label: '1W' },
            htf1Bars: [],
            htf2Spec: { tf: '1M', label: '1M' },
            htf2Bars: [decBar],
            config: { countHtf1: 1, countHtf2: 1, showOpenLines: true },
            latestMainTime: jan01,
            live: true,
        });
        expect(atJan01WithoutNewMonth.candles.map((c) => ({ label: c.label, forming: c.forming }))).toEqual([
            { label: '1M', forming: false },
        ]);

        const atJan01WithNewMonth = buildPo3LayerData({
            htf1Spec: { tf: '1W', label: '1W' },
            htf1Bars: [],
            htf2Spec: { tf: '1M', label: '1M' },
            htf2Bars: [decBar, janBar],
            config: { countHtf1: 1, countHtf2: 2, showOpenLines: true },
            latestMainTime: jan01,
            live: true,
        });
        expect(atJan01WithNewMonth.candles.map((c) => ({ label: c.label, forming: c.forming }))).toEqual([
            { label: '1M-1', forming: false },
            { label: '1M*', forming: true },
        ]);

        vi.useFakeTimers();
        try {
            vi.setSystemTime(dec31);
            const fallbackDec31 = buildPo3LayerData({
                htf1Spec: { tf: '1W', label: '1W' },
                htf1Bars: [],
                htf2Spec: { tf: '1M', label: '1M' },
                htf2Bars: [decBar],
                config: { countHtf1: 1, countHtf2: 1, showOpenLines: false },
            });
            expect(fallbackDec31.candles.map((c) => ({ label: c.label, forming: c.forming }))).toEqual([
                { label: '1M*', forming: true },
            ]);

            vi.setSystemTime(jan01);
            const fallbackJan01 = buildPo3LayerData({
                htf1Spec: { tf: '1W', label: '1W' },
                htf1Bars: [],
                htf2Spec: { tf: '1M', label: '1M' },
                htf2Bars: [decBar],
                config: { countHtf1: 1, countHtf2: 1, showOpenLines: false },
            });
            expect(fallbackJan01.candles.map((c) => ({ label: c.label, forming: c.forming }))).toEqual([
                { label: '1M', forming: false },
            ]);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('computePo3Layout & VPVR avoidance', () => {
    const sampleData: Po3LayerData = {
        candles: [
            { timeframeLabel: '4H', label: '4H-2', forming: false, time: 0, open: 100, high: 105, low: 98, close: 104, group: 1 },
            { timeframeLabel: '4H', label: '4H-1', forming: false, time: H4_MS, open: 104, high: 104, low: 104, close: 104, group: 1 }, // doji
            { timeframeLabel: '4H', label: '4H*', forming: true, time: 2 * H4_MS, open: 104, high: 112, low: 102, close: 109, group: 1 },
            { timeframeLabel: '1D', label: '1D*', forming: true, time: 0, open: 100, high: 112, low: 98, close: 109, group: 2 },
        ],
        showOpenLines: true,
        openLines: [
            { label: '4H Open', price: 104, group: 1, forming: true },
            { label: '1D Open', price: 100, group: 2, forming: true },
        ],
    };

    const yOf = (price: number): number => 300 - (price - 95) * 10;

    it('anchors at the right edge when VPVR is hidden or absent', () => {
        expect(computeVpvrReserveWidth(800, 0.3, false)).toBe(0);
        expect(computeVpvrReserveWidth(800, null, true)).toBe(0);
        const layout = computePo3Layout(sampleData, { plotWidth: 800, paneTop: 0, paneHeight: 400, vpvrReserveWidth: 0, yOf });
        expect(layout.rightEdgeX).toBe(800 - PO3_RIGHT_PAD);
        expect(layout.candles).toHaveLength(4);
        // Doji retains minimum visible body height.
        expect(layout.candles[1]!.bodyH).toBe(PO3_MIN_BODY_H);
        // Open lines extend left without dropping below left padding.
        for (const line of layout.openLines) {
            expect(line.x1).toBeGreaterThanOrEqual(PO3_LEFT_PAD);
            expect(line.x2).toBeGreaterThan(line.x1);
        }
    });

    it('shifts strictly left of visible VPVR with zero overlap even at extreme widths', () => {
        const reserve = computeVpvrReserveWidth(800, 0.3, true);
        expect(reserve).toBe(240);
        const vpvrLeftEdge = 800 - reserve;
        const layout = computePo3Layout(sampleData, { plotWidth: 800, paneTop: 0, paneHeight: 400, vpvrReserveWidth: reserve, yOf });
        expect(layout.rightEdgeX).toBe(vpvrLeftEdge - PO3_VPVR_GAP);
        for (const c of layout.candles) {
            expect(c.bodyX + c.bodyW).toBeLessThanOrEqual(vpvrLeftEdge - PO3_VPVR_GAP + 1e-6);
        }

        const extremeReserve = computeVpvrReserveWidth(500, 0.9, true);
        const extremeLayout = computePo3Layout(sampleData, { plotWidth: 500, paneTop: 0, paneHeight: 400, vpvrReserveWidth: extremeReserve, yOf });
        expect(extremeLayout.rightEdgeX).toBe(500 - extremeReserve - PO3_VPVR_GAP);
        for (const c of extremeLayout.candles) {
            expect(c.bodyX + c.bodyW).toBeLessThanOrEqual(500 - extremeReserve - PO3_VPVR_GAP + 1e-6);
        }
    });

    it('anchors PO3 in the right-side whitespace after the last main bar and returns empty when bodyW < 3 (A3)', () => {
        const lastBarRightX = 680;
        const spacious = computePo3Layout(sampleData, {
            plotWidth: 800,
            paneTop: 0,
            paneHeight: 400,
            vpvrReserveWidth: 0,
            lastBarRightX,
            yOf,
        });
        expect(spacious.minLeftX).toBe(Math.max(PO3_LEFT_PAD, lastBarRightX + PO3_MAIN_GAP));
        expect(spacious.candles).toHaveLength(4);
        for (const c of spacious.candles) {
            expect(c.bodyX).toBeGreaterThanOrEqual(spacious.minLeftX - 1e-6);
            expect(c.bodyX + c.bodyW).toBeLessThanOrEqual(spacious.rightEdgeX + 1e-6);
        }
        for (const line of spacious.openLines) {
            expect(line.x1).toBeGreaterThanOrEqual(spacious.minLeftX - 1e-6);
        }

        // Panning left into history leaves too little room -> empty layout (never floats over main bars).
        const crowded = computePo3Layout(sampleData, {
            plotWidth: 800,
            paneTop: 0,
            paneHeight: 400,
            vpvrReserveWidth: 0,
            lastBarRightX: 765,
            yOf,
        });
        expect(crowded.candles).toEqual([]);
        expect(crowded.openLines).toEqual([]);

        // Extreme VPVR + main bars squeezing width past bodyW < 3 also collapses cleanly.
        const squeezed = computePo3Layout(sampleData, {
            plotWidth: 800,
            paneTop: 0,
            paneHeight: 400,
            vpvrReserveWidth: 240,
            lastBarRightX: 525,
            yOf,
        });
        expect(squeezed.candles).toEqual([]);
        expect(squeezed.openLines).toEqual([]);
    });

    it('separates coincident/close open-line labels vertically by ±7px and prioritizes group 2 above (L1)', () => {
        const sameOpenData: Po3LayerData = {
            ...sampleData,
            openLines: [
                { label: '4H Open', price: 104, group: 1, forming: true },
                { label: '1D Open', price: 104, group: 2, forming: true },
            ],
        };
        const layout = computePo3Layout(sameOpenData, {
            plotWidth: 800,
            paneTop: 0,
            paneHeight: 400,
            vpvrReserveWidth: 0,
            yOf,
        });
        const l1 = layout.openLines.find((l) => l.group === 1)!;
        const l2 = layout.openLines.find((l) => l.group === 2)!;
        expect(l1.y).toBe(l2.y);
        expect(l2.labelY).toBe(l2.y - 7);
        expect(l1.labelY).toBe(l1.y + 7);
        expect(l1.labelY - l2.labelY).toBeGreaterThanOrEqual(PO3_OPEN_LABEL_MIN_GAP);
    });

    it('clips painting to [0, maxRightX], shrinks/hides low-priority labels in narrow space, and skips out-of-pane labels (L1)', () => {
        const { ctx, log } = recordingCtx();
        const vpvrReserve = 240;
        const maxRightX = 800 - vpvrReserve - PO3_VPVR_GAP;
        paintPo3(
            ctx,
            sampleData,
            {
                plotWidth: 800,
                paneTop: 0,
                paneHeight: 400,
                vpvrReserveWidth: vpvrReserve,
                lastBarRightX: 480,
                yOf,
            },
            {
                upColor: THEME.upColor,
                downColor: THEME.downColor,
                textColor: THEME.textColor,
                fontFamily: THEME.fontFamily,
            },
        );
        // Must clip strictly at maxRightX (never past VPVR boundary).
        const clipRect = log.clips[log.clips.length - 1]!;
        expect(clipRect).toEqual({ x: 0, y: 0, w: maxRightX, h: 400 });
        // Narrow space: availW = 548 - 490 = 58px -> shrinks candle font to 8px and drops lower-priority overlapping labels.
        const drawnTexts = log.texts.map((t) => t.text);
        expect(drawnTexts).toContain('1D*');
        expect(drawnTexts.length).toBeLessThan(sampleData.candles.length + sampleData.openLines.length);
        for (const t of log.texts) {
            expect(t.x).toBeLessThanOrEqual(maxRightX);
            expect(t.x).toBeGreaterThanOrEqual(490);
        }

        // Out-of-pane open line label (above paneTop) is skipped.
        const outLog = recordingCtx();
        paintPo3(
            outLog.ctx,
            {
                ...sampleData,
                openLines: [
                    { label: '4H Open', price: 200, group: 1, forming: true }, // yOf(200) = -750 (out of pane)
                    { label: '1D Open', price: 100, group: 2, forming: true },
                ],
            },
            { plotWidth: 800, paneTop: 0, paneHeight: 400, vpvrReserveWidth: 0, yOf },
            { upColor: THEME.upColor, downColor: THEME.downColor, textColor: THEME.textColor, fontFamily: THEME.fontFamily },
        );
        expect(outLog.log.texts.map((t) => t.text)).not.toContain('4H Open');
        expect(outLog.log.texts.map((t) => t.text)).toContain('1D Open');
    });
});

describe('Po3Renderer', () => {
    it('paints closed/forming candles, labels, open lines, and leaves price scale untouched', () => {
        const renderer = new Po3Renderer();
        const { ctx, log } = recordingCtx();
        renderer.mount({ width: 800, height: 400, getContext: () => ctx } as unknown as HTMLCanvasElement);
        const scale = Object.freeze({ min: 95, max: 115 });
        const data: Po3LayerData = {
            candles: [
                { timeframeLabel: '4H', label: '4H-1', forming: false, time: 0, open: 100, high: 108, low: 98, close: 106, group: 1 },
                { timeframeLabel: '4H', label: '4H*', forming: true, time: H4_MS, open: 106, high: 500, low: 1, close: 110, group: 1 }, // extreme price must not mutate scale
                { timeframeLabel: '1D', label: '1D*', forming: true, time: 0, open: 100, high: 112, low: 98, close: 110, group: 2 },
            ],
            showOpenLines: true,
            openLines: [
                { label: '4H Open', price: 106, group: 1, forming: true },
                { label: '1D Open', price: 100, group: 2, forming: true },
            ],
        };
        renderer.render({
            data,
            visible: true,
            coords: makeCoords(800, 400),
            scale,
            bounds: { top: 0, height: 400 },
            theme: THEME,
            vpvrReserveWidth: 240,
        });
        expect(scale.min).toBe(95);
        expect(scale.max).toBe(115);
        expect(log.clears).toBe(1);
        expect(log.fills).toHaveLength(3);
        // Closed candle uses solid border; forming candles use dashed borders + translucent fill.
        expect(log.strokes[0]!.dash).toEqual([]);
        expect(log.strokes[1]!.dash).toEqual([3, 2]);
        expect(log.fills[0]!.alpha).toBeGreaterThan(0.7);
        expect(log.fills[1]!.alpha).toBeLessThan(0.4);
        expect(log.texts.map((t) => t.text)).toEqual(['4H Open', '1D Open', '4H-1', '4H*', '1D*']);
        // Clipping stays strictly left of VPVR reserve + gap.
        expect(log.clips[log.clips.length - 1]).toEqual({ x: 0, y: 0, w: 800 - 240 - PO3_VPVR_GAP, h: 400 });

        // Left-scrolled viewport where main bars crowd VPVR clears without floating PO3 on top of main candles.
        log.fills.length = 0;
        log.strokes.length = 0;
        log.texts.length = 0;
        renderer.render({
            data,
            visible: true,
            coords: makeCoords(800, 400, 2, 20),
            scale,
            bounds: { top: 0, height: 400 },
            theme: THEME,
            vpvrReserveWidth: 240,
        });
        expect(log.fills).toHaveLength(0);
        expect(log.texts).toHaveLength(0);

        // Hidden frame clears without drawing.
        log.fills.length = 0;
        log.strokes.length = 0;
        log.texts.length = 0;
        renderer.render({
            data,
            visible: false,
            coords: makeCoords(800, 400),
            scale,
            bounds: { top: 0, height: 400 },
            theme: THEME,
        });
        expect(log.clears).toBe(3);
        expect(log.fills).toHaveLength(0);
        expect(log.texts).toHaveLength(0);
    });
});

describe('Po3Indicator lifecycle', () => {
    it('emits an empty model, fetches/subscribes via context, ignores stale responses after stop, and clears on suspend/stop', async () => {
        const emitted: NativeIndicatorOutput[] = [];
        const pushed: unknown[] = [];
        const unsub = vi.fn();
        const live: { cb: ((b: OHLCV) => void) | null } = { cb: null };
        let resolveFirst!: (bars: OHLCV[]) => void;

        const fetchSeries = vi.fn(
            (_symbol: string, tf: string) =>
                new Promise<OHLCV[]>((resolve) => {
                    if (tf === '240') resolveFirst = resolve;
                    else resolve([bar(0, 100, 110, 95, 108)]);
                }),
        );
        const subscribeSeries = vi.fn((_symbol: string, tf: string, cb: (b: OHLCV) => void) => {
            if (tf === '240') live.cb = cb;
            return unsub;
        });

        const ctx: NativeIndicatorContext = {
            id: 'po3-1',
            symbol: 'BTCUSDT',
            timeframe: '15',
            live: true,
            bars: () => [bar(3_600_000, 100, 105, 99, 104)],
            data: {} as DataControl,
            fetchSeries,
            subscribeSeries,
            emit: (out) => emitted.push(out),
            pushData: (d) => pushed.push(d),
            setStatus: vi.fn(),
        };

        const ind = po3Descriptor.create();
        ind.start(ctx, po3Descriptor.defaultInputs());
        expect(emitted).toEqual([{}]); // zero series -> zero autoscale impact
        expect(fetchSeries).toHaveBeenCalledTimes(2);

        resolveFirst([bar(0, 100, 106, 98, 105)]);
        await new Promise<void>((r) => setTimeout(r, 0));
        expect(subscribeSeries).toHaveBeenCalledTimes(2);
        const firstPayload = pushed[pushed.length - 1] as Po3LayerData;
        expect(firstPayload.candles.map((c) => c.label)).toEqual(['4H*', '1D*']);

        // Live HTF tick updates the payload.
        live.cb?.(bar(0, 100, 112, 98, 111));
        expect((pushed[pushed.length - 1] as Po3LayerData).candles[0]!.high).toBe(112);

        // Suspend tears down subscriptions and clears layer data.
        ind.suspend();
        expect(unsub).toHaveBeenCalledTimes(2);
        expect(pushed[pushed.length - 1]).toBeNull();

        // Resume triggers a fresh fetch; stopping before it resolves drops the stale response.
        let resolveStale!: (bars: OHLCV[]) => void;
        fetchSeries.mockImplementationOnce(
            () =>
                new Promise<OHLCV[]>((resolve) => {
                    resolveStale = resolve;
                }),
        );
        ind.resume();
        ind.stop();
        const pushesAtStop = pushed.length;
        expect(pushed[pushed.length - 1]).toBeNull();
        resolveStale([bar(0, 1, 2, 0.5, 1.5)]);
        await new Promise<void>((r) => setTimeout(r, 0));
        expect(pushed.length).toBe(pushesAtStop);
    });

    it('H3: disables fetch/subscribe, pushes null, and sets idle when live is false or main bars are empty', async () => {
        const pushed: unknown[] = [];
        const statuses: string[] = [];
        const fetchSeries = vi.fn(async () => [bar(0, 100, 999, 1, 950)]);
        const subscribeSeries = vi.fn(() => vi.fn());

        // 1. live: false (bar replay) never fetches, subscribes, or leaks future highs/closes.
        const replayCtx: NativeIndicatorContext = {
            id: 'po3-replay',
            symbol: 'BTCUSDT',
            timeframe: '15',
            live: false,
            bars: () => [bar(3_600_000, 100, 105, 99, 104)],
            data: {} as DataControl,
            fetchSeries,
            subscribeSeries,
            emit: vi.fn(),
            pushData: (d) => pushed.push(d),
            setStatus: (s) => statuses.push(s),
        };
        const replayInd = po3Descriptor.create();
        replayInd.start(replayCtx, po3Descriptor.defaultInputs());
        replayInd.onBars();
        replayInd.setInputs({ ...po3Descriptor.defaultInputs(), countHtf1: 4 });
        expect(fetchSeries).not.toHaveBeenCalled();
        expect(subscribeSeries).not.toHaveBeenCalled();
        expect(pushed[pushed.length - 1]).toBeNull();
        expect(statuses[statuses.length - 1]).toBe('idle');

        // 2. Empty main bars in live mode clears subs, pushes null, sets idle, then anchors once main bars arrive.
        let mainBars: OHLCV[] = [];
        const unsub = vi.fn();
        const subLive = vi.fn(() => unsub);
        const liveFetch = vi.fn(async () => [bar(0, 100, 110, 95, 108)]);
        const livePushed: unknown[] = [];
        const liveStatuses: string[] = [];
        const liveCtx: NativeIndicatorContext = {
            id: 'po3-empty',
            symbol: 'BTCUSDT',
            timeframe: '15',
            live: true,
            bars: () => mainBars,
            data: {} as DataControl,
            fetchSeries: liveFetch,
            subscribeSeries: subLive,
            emit: vi.fn(),
            pushData: (d) => livePushed.push(d),
            setStatus: (s) => liveStatuses.push(s),
        };
        const ind = po3Descriptor.create();
        ind.start(liveCtx, po3Descriptor.defaultInputs());
        expect(liveFetch).not.toHaveBeenCalled();
        expect(subLive).not.toHaveBeenCalled();
        expect(livePushed[livePushed.length - 1]).toBeNull();
        expect(liveStatuses[liveStatuses.length - 1]).toBe('idle');

        // Main bars arrive -> fetches and subscribes anchored to latestMainTime.
        mainBars = [bar(3_600_000, 100, 105, 99, 104)];
        ind.onBars();
        await new Promise<void>((r) => setTimeout(r, 0));
        expect(liveFetch).toHaveBeenCalledTimes(2);
        expect(subLive).toHaveBeenCalledTimes(2);
        expect((livePushed[livePushed.length - 1] as Po3LayerData).candles).toHaveLength(2);

        // Main bars turn empty again -> tears down subs, pushes null, sets idle.
        mainBars = [];
        ind.onBars();
        expect(unsub).toHaveBeenCalledTimes(2);
        expect(livePushed[livePushed.length - 1]).toBeNull();
        expect(liveStatuses[liveStatuses.length - 1]).toBe('idle');
    });

    it('M6: reconciles subscriptions on countHtf2 1->0 and 0->suspend->resume->1, refetches when valid cache < count, and deduplicates initial single-flight', async () => {
        const unsubs = new Map<string, ReturnType<typeof vi.fn>>();
        const subCalls: string[] = [];
        const fetchCalls: Array<{ tf: string; limit: number | undefined }> = [];
        const resolvers = new Map<string, (bars: OHLCV[]) => void>();
        const pushed: unknown[] = [];

        const fetchSeries = vi.fn((_sym: string, tf: string, range: { limit?: number }) => {
            fetchCalls.push({ tf, limit: range.limit });
            return new Promise<OHLCV[]>((resolve) => {
                resolvers.set(`${tf}#${fetchCalls.length}`, resolve);
            });
        });
        const subscribeSeries = vi.fn((_sym: string, tf: string) => {
            subCalls.push(tf);
            const off = vi.fn();
            unsubs.set(tf, off);
            return off;
        });

        let mainBars = [bar(3_600_000, 100, 105, 99, 104)];
        const ctx: NativeIndicatorContext = {
            id: 'po3-m6-a',
            symbol: 'BTCUSDT',
            timeframe: '15',
            live: true,
            bars: () => mainBars,
            data: {} as DataControl,
            fetchSeries,
            subscribeSeries,
            emit: vi.fn(),
            pushData: (d) => pushed.push(d),
            setStatus: vi.fn(),
        };

        const ind = po3Descriptor.create();
        ind.start(ctx, { countHtf1: 3, countHtf2: 1, showOpenLines: true });
        expect(fetchCalls).toHaveLength(2);

        // Single-flight: repeated onBars() within same window before initial fetch resolves must NOT re-fetch or invalidate.
        ind.onBars();
        mainBars = [bar(3_600_000, 100, 106, 99, 105), bar(4_500_000, 105, 107, 104, 106)];
        ind.onBars();
        expect(fetchCalls).toHaveLength(2);

        // First responses resolve cleanly (note: only 1 valid bar returned for 240 even though countHtf1 was 3).
        resolvers.get('240#1')!([bar(0, 100, 106, 98, 105)]);
        resolvers.get('1D#2')!([bar(0, 99, 110, 95, 108)]);
        await new Promise<void>((r) => setTimeout(r, 0));
        expect((pushed[pushed.length - 1] as Po3LayerData).candles.map((c) => c.label)).toEqual(['4H*', '1D*']);

        // Lower countHtf2 1 -> 0 immediately unsubscribes 1D; actual valid 240 bar count (1) < countHtf1 (2) triggers refetch for 240.
        const unsub1D = unsubs.get('1D')!;
        ind.setInputs({ countHtf1: 2, countHtf2: 0, showOpenLines: true });
        expect(unsub1D).toHaveBeenCalledTimes(1);
        expect((pushed[pushed.length - 1] as Po3LayerData).candles.map((c) => c.label)).toEqual(['4H*']);
        expect(fetchCalls.slice(2).map((c) => c.tf)).toEqual(['240']);
        resolvers.get('240#3')!([bar(-H4_MS, 98, 101, 97, 100), bar(0, 100, 106, 98, 105)]);
        await new Promise<void>((r) => setTimeout(r, 0));
        expect((pushed[pushed.length - 1] as Po3LayerData).candles.map((c) => c.label)).toEqual(['4H-1', '4H*']);

        // 0 -> suspend -> resume -> 1 re-subscribes and re-fetches 1D cleanly.
        ind.suspend();
        ind.resume();
        expect(fetchCalls.slice(3).map((c) => c.tf)).toEqual(['240']);
        resolvers.get('240#4')!([bar(-H4_MS, 98, 101, 97, 100), bar(0, 100, 106, 98, 105)]);
        await new Promise<void>((r) => setTimeout(r, 0));

        const subCallsBefore = subCalls.filter((tf) => tf === '1D').length;
        ind.setInputs({ countHtf1: 2, countHtf2: 1, showOpenLines: true });
        expect(subCalls.filter((tf) => tf === '1D').length).toBe(subCallsBefore + 1);
        expect(fetchCalls.slice(4).map((c) => c.tf)).toEqual(['1D']);
        resolvers.get('1D#5')!([bar(0, 99, 112, 95, 111)]);
        await new Promise<void>((r) => setTimeout(r, 0));
        expect((pushed[pushed.length - 1] as Po3LayerData).candles.map((c) => c.label)).toEqual(['4H-1', '4H*', '1D*']);
    });

    it('M6: refetches crossed HTF bucket when no live HTF bar arrived and merges live bars received mid-flight', async () => {
        const liveCbs = new Map<string, (b: OHLCV) => void>();
        const fetchCalls: string[] = [];
        const pendingResolvers: Array<(bars: OHLCV[]) => void> = [];
        const pushed: unknown[] = [];
        let mainBars = [bar(3_600_000, 100, 105, 99, 104)]; // inside 4H bucket 0 and 1D bucket 0

        const fetchSeries = vi.fn((_sym: string, tf: string) => {
            fetchCalls.push(tf);
            return new Promise<OHLCV[]>((resolve) => {
                pendingResolvers.push(resolve);
            });
        });
        const subscribeSeries = vi.fn((_sym: string, tf: string, cb: (b: OHLCV) => void) => {
            liveCbs.set(tf, cb);
            return vi.fn();
        });

        const ctx: NativeIndicatorContext = {
            id: 'po3-m6-b',
            symbol: 'BTCUSDT',
            timeframe: '15',
            live: true,
            bars: () => mainBars,
            data: {} as DataControl,
            fetchSeries,
            subscribeSeries,
            emit: vi.fn(),
            pushData: (d) => pushed.push(d),
            setStatus: vi.fn(),
        };

        const ind = po3Descriptor.create();
        ind.start(ctx, { countHtf1: 2, countHtf2: 1, showOpenLines: true });
        expect(fetchCalls).toEqual(['240', '1D']);
        pendingResolvers[0]!([bar(0, 100, 106, 98, 105)]);
        pendingResolvers[1]!([bar(0, 100, 110, 95, 108)]);
        await new Promise<void>((r) => setTimeout(r, 0));

        // Main bar crosses 4H bucket boundary (0 -> 1) with no live 4H bar for bucket 1 yet -> only 240 refetches.
        mainBars = [...mainBars, bar(H4_MS + 60_000, 105, 108, 104, 107)];
        ind.onBars();
        expect(fetchCalls).toEqual(['240', '1D', '240']);

        // While the refetch is in flight, a live 4H bar arrives with newer high/close.
        liveCbs.get('240')?.(bar(H4_MS, 105, 125, 104, 122));

        // Stale refetch resolves with older high/close for the same bucket -> mid-flight live bar must win.
        pendingResolvers[2]!([bar(0, 100, 106, 98, 105), bar(H4_MS, 105, 111, 104, 109)]);
        await new Promise<void>((r) => setTimeout(r, 0));

        const latest = pushed[pushed.length - 1] as Po3LayerData;
        const forming4h = latest.candles.find((c) => c.label === '4H*')!;
        expect(forming4h.high).toBe(125);
        expect(forming4h.close).toBe(122);
    });

    it('M6: aligns 1W buckets to UTC Monday, 1M buckets to calendar month start, and expands monthly fetch range', async () => {
        const sun = Date.UTC(2026, 11, 27); // 2026-12-27T00:00:00Z (Sunday)
        const mon = Date.UTC(2026, 11, 28); // 2026-12-28T00:00:00Z (Monday)
        const dec31 = Date.UTC(2026, 11, 31); // 2026-12-31T00:00:00Z (Thursday)
        const jan01 = Date.UTC(2027, 0, 1); // 2027-01-01T00:00:00Z (Friday)
        const jan04 = Date.UTC(2027, 0, 4); // 2027-01-04T00:00:00Z (Monday)

        const fetchCalls: Array<{ tf: string; from: number | undefined; to: number | undefined }> = [];
        const liveCbs = new Map<string, (b: OHLCV) => void>();
        const pushed: unknown[] = [];
        let mainBars = [bar(sun, 100, 105, 99, 104)];

        const fetchSeries = vi.fn(async (_sym: string, tf: string, range: { from?: number; to?: number }) => {
            fetchCalls.push({ tf, from: range.from, to: range.to });
            if (tf === '1W') return [bar(Date.UTC(2026, 11, 21), 98, 106, 97, 104)];
            return [bar(Date.UTC(2026, 11, 1), 95, 108, 94, 104)];
        });
        const subscribeSeries = vi.fn((_sym: string, tf: string, cb: (b: OHLCV) => void) => {
            liveCbs.set(tf, cb);
            return vi.fn();
        });

        const ctx: NativeIndicatorContext = {
            id: 'po3-m6-cal',
            symbol: 'BTCUSDT',
            timeframe: '1D',
            live: true,
            bars: () => mainBars,
            data: {} as DataControl,
            fetchSeries,
            subscribeSeries,
            emit: vi.fn(),
            pushData: (d) => pushed.push(d),
            setStatus: vi.fn(),
        };

        const ind = po3Descriptor.create();
        ind.start(ctx, { countHtf1: 1, countHtf2: 1, showOpenLines: true });
        await new Promise<void>((r) => setTimeout(r, 0));
        expect(fetchCalls.map((c) => c.tf)).toEqual(['1W', '1M']);
        // Monthly fetch range uses 32-day step per month so 31-day months are never clipped.
        const initMonth = fetchCalls.find((c) => c.tf === '1M')!;
        expect(sun - initMonth.from!).toBeGreaterThanOrEqual((1 + 2) * 32 * D1_MS);

        // Sunday 2026-12-27 -> Monday 2026-12-28 immediately refetches only 1W (UTC Monday boundary).
        mainBars = [...mainBars, bar(mon, 104, 107, 103, 106)];
        ind.onBars();
        await new Promise<void>((r) => setTimeout(r, 0));
        expect(fetchCalls.slice(2).map((c) => c.tf)).toEqual(['1W']);

        // 2026-12-31 -> 2027-01-01 immediately refetches only 1M (calendar month boundary).
        mainBars = [...mainBars, bar(dec31, 106, 109, 105, 108)];
        ind.onBars();
        await new Promise<void>((r) => setTimeout(r, 0));
        expect(fetchCalls.slice(3).map((c) => c.tf)).toEqual([]);
        const dec31Month = (pushed[pushed.length - 1] as Po3LayerData).candles.find((c) => c.group === 2)!;
        expect(dec31Month).toMatchObject({ time: Date.UTC(2026, 11, 1), label: '1M*', forming: true });

        mainBars = [...mainBars, bar(jan01, 108, 110, 107, 109)];
        ind.onBars();
        await new Promise<void>((r) => setTimeout(r, 0));
        expect(fetchCalls.slice(3).map((c) => c.tf)).toEqual(['1M']);
        const jan01Month = (pushed[pushed.length - 1] as Po3LayerData).candles.find((c) => c.group === 2)!;
        expect(jan01Month).toMatchObject({ time: Date.UTC(2026, 11, 1), label: '1M', forming: false });

        // Live 1W bar aligned to Monday 2027-01-04 advances liveBucketByTf and prevents duplicate refetch.
        liveCbs.get('1W')?.(bar(jan04, 109, 112, 108, 111));
        mainBars = [...mainBars, bar(jan04, 109, 112, 108, 111)];
        ind.onBars();
        await new Promise<void>((r) => setTimeout(r, 0));
        expect(fetchCalls.slice(4)).toEqual([]);
    });

    it('M6: throttles retries on rejected fetchSeries to 1 call per bar within 5s, retrying after 5s or next main bar', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-12-28T01:00:00Z'));
            const t0 = Date.UTC(2026, 11, 28, 1, 0, 0);
            const t1 = Date.UTC(2026, 11, 28, 1, 15, 0);
            let mainBars = [bar(t0, 100, 105, 99, 104)];
            let htf1Calls = 0;

            const fetchSeries = vi.fn(async (_sym: string, tf: string) => {
                if (tf === '240') {
                    htf1Calls += 1;
                    throw new Error('network down');
                }
                return [bar(Date.UTC(2026, 11, 28), 100, 110, 95, 108)];
            });
            const ctx: NativeIndicatorContext = {
                id: 'po3-m6-reject',
                symbol: 'BTCUSDT',
                timeframe: '15',
                live: true,
                bars: () => mainBars,
                data: {} as DataControl,
                fetchSeries,
                subscribeSeries: vi.fn(() => vi.fn()),
                emit: vi.fn(),
                pushData: vi.fn(),
                setStatus: vi.fn(),
            };

            const ind = po3Descriptor.create();
            ind.start(ctx, { countHtf1: 1, countHtf2: 1, showOpenLines: true });
            await vi.advanceTimersByTimeAsync(0);
            expect(htf1Calls).toBe(1);

            // 10 rapid onBars() on the same main bar within 5s -> still only 1 attempt total.
            for (let i = 0; i < 10; i += 1) ind.onBars();
            await vi.advanceTimersByTimeAsync(4_999);
            ind.onBars();
            await vi.advanceTimersByTimeAsync(0);
            expect(htf1Calls).toBe(1);

            // At 5s elapsed -> retries once.
            await vi.advanceTimersByTimeAsync(1);
            ind.onBars();
            await vi.advanceTimersByTimeAsync(0);
            expect(htf1Calls).toBe(2);

            // Same bar within next 5s -> stays at 2.
            ind.onBars();
            await vi.advanceTimersByTimeAsync(0);
            expect(htf1Calls).toBe(2);

            // Advancing latestMainTime inside the same 4H bucket retries immediately.
            mainBars = [...mainBars, bar(t1, 104, 106, 103, 105)];
            ind.onBars();
            await vi.advanceTimersByTimeAsync(0);
            expect(htf1Calls).toBe(3);
        } finally {
            vi.useRealTimers();
        }
    });

    it('M6: throttles retries on empty [] fetchSeries response and retries after 5s or next main bar until filled', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-12-28T01:00:00Z'));
            const t0 = Date.UTC(2026, 11, 28, 1, 0, 0);
            const t1 = Date.UTC(2026, 11, 28, 1, 15, 0);
            const t2 = Date.UTC(2026, 11, 28, 1, 30, 0);
            let mainBars = [bar(t0, 100, 105, 99, 104)];
            let htf1Calls = 0;
            let respondWithBar = false;

            const fetchSeries = vi.fn(async (_sym: string, tf: string) => {
                if (tf === '240') {
                    htf1Calls += 1;
                    return respondWithBar ? [bar(Date.UTC(2026, 11, 28, 0, 0, 0), 100, 106, 98, 105)] : [];
                }
                return [bar(Date.UTC(2026, 11, 28), 100, 110, 95, 108)];
            });
            const ctx: NativeIndicatorContext = {
                id: 'po3-m6-empty',
                symbol: 'BTCUSDT',
                timeframe: '15',
                live: true,
                bars: () => mainBars,
                data: {} as DataControl,
                fetchSeries,
                subscribeSeries: vi.fn(() => vi.fn()),
                emit: vi.fn(),
                pushData: vi.fn(),
                setStatus: vi.fn(),
            };

            const ind = po3Descriptor.create();
            ind.start(ctx, { countHtf1: 1, countHtf2: 1, showOpenLines: true });
            await vi.advanceTimersByTimeAsync(0);
            expect(htf1Calls).toBe(1);

            for (let i = 0; i < 10; i += 1) ind.onBars();
            await vi.advanceTimersByTimeAsync(4_999);
            ind.onBars();
            await vi.advanceTimersByTimeAsync(0);
            expect(htf1Calls).toBe(1);

            // 5s elapsed -> retries in same bucket.
            await vi.advanceTimersByTimeAsync(1);
            ind.onBars();
            await vi.advanceTimersByTimeAsync(0);
            expect(htf1Calls).toBe(2);

            // Next main bar in same bucket -> retries and succeeds with full count.
            respondWithBar = true;
            mainBars = [...mainBars, bar(t1, 104, 106, 103, 105)];
            ind.onBars();
            await vi.advanceTimersByTimeAsync(0);
            expect(htf1Calls).toBe(3);

            // Once complete, advancing main bar within the same bucket does not retry.
            mainBars = [...mainBars, bar(t2, 105, 107, 104, 106)];
            ind.onBars();
            await vi.advanceTimersByTimeAsync(5_000);
            ind.onBars();
            await vi.advanceTimersByTimeAsync(0);
            expect(htf1Calls).toBe(3);
        } finally {
            vi.useRealTimers();
        }
    });
});
