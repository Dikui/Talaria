// @vitest-environment jsdom
// [small][regression] Source: user report "我的鼠标移到无K线区域，框图会反向"
// Stand-in 2D canvas replaces browser 2D rasterization in jsdom (800x400 layout box).
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';

(globalThis as { CSS?: unknown }).CSS ??= { escape: (v: string) => v };
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
};

import { Vela } from '../src/Vela';
import type { CrosshairEvent, ClickEvent } from '../src/core/ports/IChartRenderer';
import type { OHLCV } from '../src/core/model/ohlcv';
import { installCanvasStandIn } from './support/canvas-stand-in';

let restoreCanvas: () => void = () => {};

beforeAll(() => {
    restoreCanvas = installCanvasStandIn();
});

afterAll(() => {
    restoreCanvas();
});

afterEach(() => {
    document.body.replaceChildren();
});

const DAY_MS = 86_400_000;
const T0 = Date.UTC(2026, 10, 1);

function sampleBars(count = 20): OHLCV[] {
    return Array.from({ length: count }, (_, i) => ({
        time: T0 + i * DAY_MS,
        open: 50_000 + i * 100,
        high: 50_200 + i * 100,
        low: 49_800 + i * 100,
        close: 50_100 + i * 100,
        volume: 1_000 + i * 10,
    }));
}

function findInteractiveCanvas(host: HTMLElement): HTMLCanvasElement {
    const canvases = Array.from(host.querySelectorAll('canvas'));
    const hit = canvases.find((c) => c.style.pointerEvents !== 'none');
    if (!hit) throw new Error('Interactive data canvas not found');
    return hit;
}

describe('RendererControl whitespace logical coordinates', () => {
    it('reports snapped logical bar index across pre-history whitespace, real bars, right-offset whitespace, and null over price axis', async () => {
        const host = document.createElement('div');
        document.body.append(host);
        const bars = sampleBars(20);
        const chart = new Vela(host, { data: bars });
        chart.renderer.set('intro', false);
        await chart.ready();

        // Frame bars so both left pre-history whitespace (logical < 0) and right future whitespace (logical >= 20) are visible inside the plot
        chart.setVisibleRange({
            from: T0 - 10 * DAY_MS,
            to: T0 + 30 * DAY_MS,
        });

        const dataCanvas = findInteractiveCanvas(host);
        const crossEvents: CrosshairEvent[] = [];
        const clickEvents: ClickEvent[] = [];
        chart.renderer.onCrosshairMove((e) => crossEvents.push(e));
        chart.renderer.onClick((e) => clickEvents.push(e));

        // 1. Left pre-history whitespace (x = 40 -> logical < 0, time === null, paneKind === 'price')
        dataCanvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 40, clientY: 120 }));
        const leftEv = crossEvents.at(-1)!;
        expect(leftEv.time).toBeNull();
        expect(leftEv.paneKind).toBe('price');
        expect(leftEv.logical).toBeLessThan(0);

        // 2. Real bar region near center (x = 300 -> 0 <= logical < 20, time !== null)
        dataCanvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 300, clientY: 120 }));
        const midEv = crossEvents.at(-1)!;
        expect(midEv.time).not.toBeNull();
        expect(midEv.logical).toBeGreaterThanOrEqual(0);
        expect(midEv.logical).toBeLessThan(20);

        // 3. Right future whitespace (x = 600 -> logical >= 20, time === null, paneKind === 'price')
        dataCanvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 600, clientY: 120 }));
        const rightEv = crossEvents.at(-1)!;
        expect(rightEv.time).toBeNull();
        expect(rightEv.paneKind).toBe('price');
        expect(rightEv.logical).toBeGreaterThanOrEqual(20);

        // Click in right future whitespace also carries logical >= 20 while keeping time === null
        dataCanvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 600, clientY: 120 }));
        dataCanvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: 600, clientY: 120 }));
        const rightClick = clickEvents.at(-1)!;
        expect(rightClick.time).toBeNull();
        expect(rightClick.logical).toBeGreaterThanOrEqual(20);

        // 4. Right price-axis gutter (x = 790 -> off data plot, logical === null)
        dataCanvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 790, clientY: 120 }));
        const gutterEv = crossEvents.at(-1)!;
        expect(gutterEv.time).toBeNull();
        expect(gutterEv.paneKind).toBeNull();
        expect(gutterEv.logical).toBeNull();

        // 5. clientXToLogical maps screen X monotonically even after viewport shifts and past plot edges
        const lLeft = chart.renderer.clientXToLogical(40);
        const lMid = chart.renderer.clientXToLogical(300);
        const lRight = chart.renderer.clientXToLogical(600);
        const lFarOut = chart.renderer.clientXToLogical(1100);
        expect(lLeft).not.toBeNull();
        expect(lMid).not.toBeNull();
        expect(lRight).not.toBeNull();
        expect(lFarOut).not.toBeNull();
        expect(lLeft!).toBeLessThan(0);
        expect(lMid!).toBeGreaterThan(lLeft!);
        expect(lRight!).toBeGreaterThanOrEqual(20);
        expect(lFarOut!).toBeGreaterThan(lRight!);

        chart.destroy();
    });
});
