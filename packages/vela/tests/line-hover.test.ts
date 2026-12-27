// @vitest-environment jsdom
// [small][regression] Source: approaching a purple line showed only the cursor price.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultStyle, HorizontalLine, HorizontalRay, ParallelChannel, TrendLine, type Drawing } from '../src/core/drawings';
import type { IndicatorModel } from '../src/core/model/indicator';
import { DARK_THEME } from '../src/core/theme';
import { NativeRenderer } from '../src/renderers/native/NativeRenderer';
import { lineValueAt } from '../src/renderers/native/chrome/line-hover';
import { CoordinateSystem } from '../src/renderers/native/core/CoordinateSystem';
import { SceneGraph } from '../src/renderers/native/core/SceneGraph';
import { createProjector } from '../src/renderers/native/drawings/Projector';
import { installCanvasStandIn } from './support/canvas-stand-in';

const time = (i: number) => 1_700_000_000_000 + i * 60_000;
const anchor = (i: number, price: number) => ({ time: time(i), price });

function chart(paneId = 'price') {
    const scene = new SceneGraph();
    const pane = scene.ensurePane(paneId, paneId === 'price' ? 'price' : 'study', 0);
    pane.bounds = { top: 30, height: 500 };
    pane.scale = { min: 0, max: 500 };
    const coords = new CoordinateSystem();
    coords.setSize(800, 550, 2);
    coords.setBars(Array.from({ length: 20 }, (_, i) => time(i)));
    coords.setViewport({ barSpacing: 40, rightOffset: 1 });
    const proj = createProjector(coords, () => pane, () => paneId);
    const model: IndicatorModel = {
        id: 'test', title: 'test', paneId, paneHint: pane.kind === 'price' ? 'price' : 'new',
        overlay: pane.kind === 'price', priceLines: [], series: [], backgrounds: [], fills: [], inputs: [], inputValues: {},
    };
    scene.indicators.set(model.id, model);
    const read = (i: number, price: number, ...drawings: Drawing[]) =>
        lineValueAt(coords.logicalToX(i), coords.priceToY(price, pane.scale, pane.bounds), pane, scene, coords, drawings, proj)?.value;
    return { read, model, pane, scene };
}

describe('line values near the pointer', () => {
    it('chooses the closest visible level and respects the start of a horizontal ray', () => {
        const { read } = chart();
        const levels = [
            new HorizontalLine({ paneId: 'price', anchors: [anchor(5, 100.25)] }),
            new HorizontalRay({ paneId: 'price', anchors: [anchor(5, 106)] }),
            new HorizontalLine({ paneId: 'price', visible: false, anchors: [anchor(5, 105)] }),
        ];
        expect(read(3, 105, ...levels)).toBe(100.25);
        expect(read(8, 105, ...levels)).toBe(106);
        expect(read(8, 113, ...levels)).toBeUndefined();
    });

    it('follows log trendline extensions on a linear axis', () => {
        const { read } = chart();
        const line = new TrendLine({
            paneId: 'price', anchors: [anchor(2, 25), anchor(6, 100)],
            style: { ...defaultStyle(), extendRight: true }, props: { priceScaleMode: 'log' },
        });
        expect(read(4, 53, line)).toBeCloseTo(50);
        expect(read(8, 196, line)).toBeCloseTo(200);
        expect(read(0, 12, line)).toBeUndefined();
    });

    it('reads either channel rail and ignores the fill', () => {
        const { read } = chart();
        const channel = new ParallelChannel({ paneId: 'price', anchors: [anchor(1, 80), anchor(5, 120), anchor(3, 150)] });
        expect(read(3, 103, channel)).toBeCloseTo(100);
        expect(read(3, 125, channel)).toBeUndefined();
        expect(read(3, 147, channel)).toBeCloseTo(150);
    });

    it('reads replay entry levels even when excluded from autoscaling', () => {
        const { read, model, pane } = chart();
        model.priceLines.push({ id: 'entry', paneId: 'price', price: 135.75, includeInAutoscale: false });
        expect(read(5, 139)).toBe(135.75);
        pane.collapsed = true;
        expect(read(5, 139)).toBeUndefined();
    });

    it('projects read-only indicator drawings with their bar offset', () => {
        const { read, model, scene } = chart();
        scene.setAnchorOffset(model.id, 4);
        model.lines = [{
            id: 'rail', paneId: 'price', xloc: 'bar_index', x1: 0, y1: 50, x2: 4, y2: 90,
            extend: 'none', width: 1, style: 'dashed', invisible: false, arrowLeft: false, arrowRight: false,
        }];
        expect(read(6, 72)).toBe(70);
        expect(read(2, 72)).toBeUndefined();
    });

    it('reads real study samples on steep segments without connecting gaps or hidden series', () => {
        const { read, model } = chart('study');
        model.series.push({
            id: 'rsi', title: 'RSI', kind: 'line', paneId: 'study',
            style: { color: '#a855f7', width: 1, lineStyle: 'solid' },
            points: [20, 100, null, 80].map((value, i) => ({ time: time(i), value })),
        });
        expect(read(0.3, 35)).toBe(20);
        expect(read(0.8, 82)).toBe(100);
        expect(read(2, 90)).toBeUndefined();
        model.series[0]!.visible = false;
        expect(read(0, 20)).toBeUndefined();
    });

    it('keeps the prior value on a horizontal step until the jump', () => {
        const { read, model } = chart('study');
        model.series.push({
            id: 'step', title: 'Step', kind: 'step', paneId: 'study',
            style: { color: '#a855f7', width: 1, lineStyle: 'solid' },
            points: [20, 100].map((value, i) => ({ time: time(i), value })),
        });
        expect(read(0.8, 22)).toBe(20);
        expect(read(1, 60)).toBe(100);
    });
});

describe('line tooltip in the chart', () => {
    let restore: () => void;
    beforeAll(() => {
        // jsdom has no canvas layout or resize observation.
        vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
        vi.stubGlobal('CSS', { escape: (s: string) => s });
        restore = installCanvasStandIn();
    });
    afterAll(() => {
        restore();
        vi.unstubAllGlobals();
    });

    it('shows the exact level immediately without clicking and clears it on exit or drag', async () => {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const renderer = new NativeRenderer();
        renderer.mount(host, DARK_THEME);
        try {
            renderer.applyFeature('intro', false);
            renderer.setBars(Array.from({ length: 20 }, (_, i) => ({ time: time(i), open: 140, high: 170, low: 90, close: 150 })));
            const level = new HorizontalLine({ paneId: 'price', anchors: [anchor(1, 151.25)], locked: true });
            renderer.userDrawingsPort!.syncDrawings([level.serialize()]);
            await new Promise(requestAnimationFrame);
            const canvas = [...host.querySelectorAll('canvas')].find(c => c.style.pointerEvents !== 'none')!;
            const clientY = renderer.getPricePaneMetrics()!.priceToY(151.25)! + 3;
            const move = (buttons = 0) => canvas.dispatchEvent(new PointerEvent('pointermove', {
                bubbles: true, pointerType: 'mouse', clientX: 200, clientY, buttons,
            }));
            move();
            expect(host.textContent).toContain('151.25');
            canvas.parentElement!.dispatchEvent(new PointerEvent('pointerleave'));
            expect(host.textContent).not.toContain('151.25');
            move(1);
            expect(host.textContent).not.toContain('151.25');
            move();
            expect(host.textContent).toContain('151.25');
            renderer.userDrawingsPort!.syncDrawings([]);
            await new Promise(requestAnimationFrame);
            expect(host.textContent).not.toContain('151.25');
        } finally {
            renderer.destroy();
            host.remove();
        }
    });
});
