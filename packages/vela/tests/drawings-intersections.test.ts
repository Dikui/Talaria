import { describe, it, expect } from 'vitest';
import {
    computeAtr14,
    computeLineIntersections,
    createDrawing,
    isIntersectionLineType,
    type IntersectionBar,
    type Projector,
} from '../src/core/drawings';
import { DrawingPainter } from '../src/renderers/native/drawings/DrawingPainter';
import {
    drawingIntersectionItems,
    parseIntersectionPresetId,
} from '../src/widget/context-menu-model';
import { createTranslator } from '../src/plugin';
import zhHans from '../src/locales/zh-Hans';
import type { VelaTheme } from '../src/core/options';

function linearProjector(width = 400, height = 200): Projector {
    return {
        xOf: (t) => t * 10,
        yOf: (price, paneId) => (paneId === 'price' ? height - price : null),
        pxToPoint: (x, y) => ({ time: x / 10, price: height - y }),
        paneIdAtY: () => 'price',
        paneRect: () => ({ top: 0, height }),
        width,
        height,
    };
}

function logProjector(width = 400, height = 200, minP = 10, maxP = 1000): Projector {
    const lo = Math.log(minP);
    const span = Math.log(maxP) - lo;
    return {
        xOf: (t) => t * 10,
        yOf: (price, paneId) => {
            if (paneId !== 'price' || price <= 0) return null;
            const t = (Math.log(price) - lo) / span;
            return height * (1 - t);
        },
        pxToPoint: (x, y) => {
            const t = 1 - y / height;
            return { time: x / 10, price: Math.exp(lo + t * span) };
        },
        paneIdAtY: () => 'price',
        paneRect: () => ({ top: 0, height }),
        width,
        height,
    };
}

function makeBars(): IntersectionBar[] {
    // 6 bars at times 1..6
    return [
        { time: 1, open: 95, high: 105, low: 92, close: 102 },  // touches 100 (body crosses)
        { time: 2, open: 103, high: 112, low: 100.1, close: 110 }, // +0.10% above 100
        { time: 3, open: 106, high: 108, low: 100, close: 107 }, // exact low wick touch at 100
        { time: 4, open: 95, high: 99.75, low: 93, close: 94 }, // -0.25% below 100
        { time: 5, open: 118, high: 125, low: 116, close: 122 }, // far away
        { time: 6, open: 101, high: 102, low: 99, close: 100 }, // exact body touch at 100
    ];
}

function mockCtx() {
    let arcs = 0;
    let dashedStrokes = 0;
    let currentDash: number[] = [];
    const texts: string[] = [];
    const roundRects: Array<[number, number, number, number]> = [];
    let fills = 0;
    const ctx = {
        globalAlpha: 1,
        font: '',
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        shadowColor: '',
        shadowBlur: 0,
        textAlign: 'left',
        textBaseline: 'alphabetic',
        save() {},
        restore() {},
        beginPath() {},
        closePath() {},
        rect() {},
        clip() {},
        moveTo() {},
        lineTo() {},
        fillRect() {
            fills += 1;
        },
        fill() {
            fills += 1;
        },
        stroke() {
            if (currentDash.length > 0) dashedStrokes += 1;
        },
        setLineDash(dash: number[]) {
            currentDash = dash;
        },
        arc() {
            arcs += 1;
        },
        roundRect(x: number, y: number, w: number, h: number) {
            roundRects.push([x, y, w, h]);
        },
        measureText: (s: string) => ({ width: s.length * 7 }),
        fillText(s: string) {
            texts.push(s);
        },
    };
    return {
        ctx: ctx as unknown as CanvasRenderingContext2D,
        arcs: () => arcs,
        dashedStrokes: () => dashedStrokes,
        texts: () => texts,
        roundRects: () => roundRects,
        fills: () => fills,
    };
}

describe('computeAtr14', () => {
    it('returns null for empty bars and SMA fallback below 14 bars', () => {
        expect(computeAtr14([])).toBeNull();
        const short: IntersectionBar[] = [
            { time: 1, open: 10, high: 14, low: 10, close: 12 }, // TR = 4
            { time: 2, open: 12, high: 18, low: 11, close: 16 }, // TR = max(7, 6, 1) = 7
        ];
        expect(computeAtr14(short)).toBeCloseTo(5.5, 8);
    });

    it('computes Wilder RMA ATR(14) when 14 or more bars are present', () => {
        const bars: IntersectionBar[] = [];
        for (let i = 0; i < 16; i += 1) {
            const tr = i < 14 ? 2 : 10;
            bars.push({ time: i + 1, open: 100, high: 100 + tr, low: 100, close: 100 });
        }
        // Seed ATR after 14 bars = 2; bar 14 (tr=10): (2*13+10)/14 = 36/14; bar 15 (tr=10): ((36/14)*13+10)/14
        const step1 = (2 * 13 + 10) / 14;
        const step2 = (step1 * 13 + 10) / 14;
        expect(computeAtr14(bars)).toBeCloseTo(step2, 8);
    });
});

describe('computeLineIntersections', () => {
    it('matches hline across full [low, high] without wick/body distinction and respects percent & ATR bands', () => {
        const bars = makeBars();
        const proj = linearProjector();
        const hl = createDrawing('hline', { id: 'h1', paneId: 'price', anchors: [{ time: 1, price: 100 }] })!;

        const exact = computeLineIntersections(hl, bars, proj, { unit: 'percent', value: 0 })!;
        expect(exact.points.map((p) => p.time)).toEqual([1, 3, 6]);
        expect(exact.exactCount).toBe(3);
        expect(exact.rangeOnlyCount).toBe(0);

        const pct15 = computeLineIntersections(hl, bars, proj, { unit: 'percent', value: 0.15 })!;
        expect(pct15.points.map((p) => p.time)).toEqual([1, 2, 3, 6]);
        expect(pct15.exactCount).toBe(3);
        expect(pct15.rangeOnlyCount).toBe(1);
        expect(pct15.points[1]!.anchorPrice).toBeCloseTo(100.1, 6);
        expect(pct15.points[1]!.isExact).toBe(false);

        const pct30 = computeLineIntersections(hl, bars, proj, { unit: 'percent', value: 0.3 })!;
        expect(pct30.points.map((p) => p.time)).toEqual([1, 2, 3, 4, 6]);
        expect(pct30.rangeOnlyCount).toBe(2);

        const atrRes = computeLineIntersections(hl, bars, proj, { unit: 'atr', value: 0.25 })!;
        expect(atrRes.atrValue).toBeGreaterThan(0);
        expect(atrRes.halfBandPrice).toBeCloseTo(atrRes.atrValue! * 0.25, 8);
        expect(atrRes.points.map((p) => p.time)).toEqual([1, 2, 3, 4, 6]);
    });

    it('matches hray only at and right of its anchor', () => {
        const bars = makeBars();
        const proj = linearProjector();
        const hray = createDrawing('hray', { id: 'hr1', paneId: 'price', anchors: [{ time: 3, price: 100 }] })!;
        const res = computeLineIntersections(hray, bars, proj, { unit: 'percent', value: 0 })!;
        expect(res.points.map((p) => p.time)).toEqual([3, 6]);
    });

    it('handles trendline segment bounds, extendLeft/Right, reversed anchors, ray, and extendedline', () => {
        const proj = linearProjector();
        const bars: IntersectionBar[] = [
            { time: 1, open: 49, high: 51, low: 48, close: 50 },  // line at t=1 is 50 (left of anchor 2)
            { time: 2, open: 58, high: 62, low: 59, close: 60 },  // anchor A (t=2, p=60)
            { time: 4, open: 78, high: 81, low: 79, close: 80 },  // midpoint (t=4, p=80)
            { time: 6, open: 98, high: 102, low: 99, close: 100 }, // anchor B (t=6, p=100)
            { time: 8, open: 118, high: 121, low: 119, close: 120 }, // right of anchor B (p=120)
        ];

        const tl = createDrawing('trendline', {
            id: 'tl1',
            paneId: 'price',
            anchors: [{ time: 6, price: 100 }, { time: 2, price: 60 }], // reversed order
        })!;
        expect(computeLineIntersections(tl, bars, proj, { unit: 'percent', value: 0 })!.points.map((p) => p.time)).toEqual([2, 4, 6]);

        tl.style.extendLeft = true;
        expect(computeLineIntersections(tl, bars, proj, { unit: 'percent', value: 0 })!.points.map((p) => p.time)).toEqual([1, 2, 4, 6]);

        tl.style.extendLeft = false;
        tl.style.extendRight = true;
        expect(computeLineIntersections(tl, bars, proj, { unit: 'percent', value: 0 })!.points.map((p) => p.time)).toEqual([2, 4, 6, 8]);

        const ray = createDrawing('ray', {
            id: 'r1',
            paneId: 'price',
            anchors: [{ time: 2, price: 60 }, { time: 6, price: 100 }],
        })!;
        expect(computeLineIntersections(ray, bars, proj, { unit: 'percent', value: 0 })!.points.map((p) => p.time)).toEqual([2, 4, 6, 8]);

        const ext = createDrawing('extendedline', {
            id: 'el1',
            paneId: 'price',
            anchors: [{ time: 2, price: 60 }, { time: 6, price: 100 }],
        })!;
        expect(computeLineIntersections(ext, bars, proj, { unit: 'percent', value: 0 })!.points.map((p) => p.time)).toEqual([1, 2, 4, 6, 8]);
    });

    it('interpolates sloped trendlines in log-scale pixel space', () => {
        const proj = logProjector(400, 200, 10, 1000);
        // Log midpoint between 10 (t=2) and 1000 (t=6) at t=4 is geometric mean = 100 (NOT linear 505)
        const bars: IntersectionBar[] = [
            { time: 2, open: 9, high: 11, low: 9, close: 10 },
            { time: 4, open: 98, high: 102, low: 97, close: 100 },
            { time: 6, open: 990, high: 1010, low: 990, close: 1000 },
        ];
        const tl = createDrawing('trendline', {
            id: 'tl-log',
            paneId: 'price',
            anchors: [{ time: 2, price: 10 }, { time: 6, price: 1000 }],
        })!;
        const res = computeLineIntersections(tl, bars, proj, { unit: 'percent', value: 0 })!;
        expect(res.points.map((p) => p.time)).toEqual([2, 4, 6]);
        expect(res.points[1]!.linePrice).toBeCloseTo(100, 5);
    });

    it('returns null for unsupported drawing types', () => {
        const box = createDrawing('box', {
            id: 'b1',
            paneId: 'price',
            anchors: [{ time: 1, price: 90 }, { time: 4, price: 110 }],
        })!;
        expect(isIntersectionLineType('box')).toBe(false);
        expect(computeLineIntersections(box, makeBars(), linearProjector(), { unit: 'percent', value: 0 })).toBeNull();
    });
});

describe('context-menu intersection model', () => {
    it('builds submenu presets, checked state, and clear row only when active', () => {
        const inactive = drawingIntersectionItems(null);
        expect(inactive.map((i) => i.id)).toEqual(['intersection:menu']);
        expect(inactive[0]!.submenu?.map((s) => s.id)).toEqual([
            'intersection:preset:percent:0',
            'intersection:preset:percent:0.15',
            'intersection:preset:percent:0.3',
            'intersection:preset:atr:0.25',
            'intersection:preset:atr:0.5',
            'intersection:custom',
        ]);
        expect(inactive[0]!.submenu?.every((s) => !s.checked)).toBe(true);

        const active = drawingIntersectionItems({ unit: 'percent', value: 0.15 });
        expect(active.map((i) => i.id)).toEqual(['intersection:menu', 'intersection:clear']);
        expect(active[0]!.submenu?.find((s) => s.id === 'intersection:preset:percent:0.15')?.checked).toBe(true);

        expect(parseIntersectionPresetId('intersection:preset:atr:0.25')).toEqual({ unit: 'atr', value: 0.25 });
        expect(parseIntersectionPresetId('intersection:custom')).toBeNull();
    });
});

describe('DrawingPainter.paintLineIntersections', () => {
    const theme = { background: '#111111', textColor: '#ffffff', fontFamily: 'sans-serif' } as unknown as VelaTheme;

    it('paints glowing rings and EN/ZH badge counts, plus tolerance corridor and dashed ticks when range > 0', () => {
        const bars = makeBars();
        const proj = linearProjector();
        const hl = createDrawing('hline', { id: 'h1', paneId: 'price', anchors: [{ time: 1, price: 100 }] })!;

        const exactRes = computeLineIntersections(hl, bars, proj, { unit: 'percent', value: 0 })!;
        const cExact = mockCtx();
        const painter = new DrawingPainter();
        painter.paintLineIntersections(cExact.ctx, hl, exactRes, proj, theme);
        expect(cExact.arcs()).toBe(6); // 2 arcs (ring + inner dot) per 3 hits
        expect(cExact.dashedStrokes()).toBe(0); // no corridor, no range-only connector ticks
        expect(cExact.texts()).toEqual(['3 hits']);

        const rangeRes = computeLineIntersections(hl, bars, proj, { unit: 'percent', value: 0.15 })!;
        const cRange = mockCtx();
        painter.i18n = createTranslator({ locale: 'zh-Hans', messages: zhHans.messages });
        painter.paintLineIntersections(cRange.ctx, hl, rangeRes, proj, theme);
        expect(cRange.arcs()).toBe(8); // 4 hits * 2 arcs
        expect(cRange.dashedStrokes()).toBeGreaterThanOrEqual(2); // corridor dashed borders + 1 range-only connector tick
        expect(cRange.texts()).toEqual(['命中 4 根 (线 3 · 范围 1)']);
    });
});
