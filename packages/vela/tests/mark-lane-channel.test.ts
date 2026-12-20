import { describe, it, expect } from 'vitest';
import { ChromeRenderer } from '../src/renderers/native/chrome/ChromeRenderer';
import { SceneGraph } from '../src/renderers/native/core/SceneGraph';
import { CoordinateSystem } from '../src/renderers/native/core/CoordinateSystem';
import { DARK_THEME } from '../src/core/theme';
import { NativeRenderer } from '../src/renderers/native/NativeRenderer';
import { MARK_GLYPH_PX, MARK_LANE_H } from '../src/renderers/native/chrome/marks/layout';
import {
    defaultTradeMarkersState,
    renderTradeMarkers,
    tradeMarkerTooltipAt,
    type TradeMarkerHitBox,
} from '../src/renderers/shared/trade-markers';
import type { TradeExecution } from '../src/core/model/trades';

const W = 400;
const H = 360;
const HOUR = 3_600_000;
const T0 = 1_700_000_000_000;
const N = 40;

function makeRecordingCanvas() {
    const rects: Array<{ x: number; y: number; w: number; h: number; fillStyle: string }> = [];
    const lines: Array<{ x0: number; y0: number; x1: number; y1: number; strokeStyle: string }> = [];
    const arcs: Array<{ x: number; y: number; r: number }> = [];
    let currentX = 0;
    let currentY = 0;
    const noop = (): void => {};
    const ctx = {
        font: '',
        textBaseline: '',
        textAlign: '',
        strokeStyle: '',
        fillStyle: '',
        lineWidth: 1,
        globalAlpha: 1,
        setTransform: noop,
        clearRect: noop,
        setLineDash: noop,
        translate: noop,
        save: noop,
        restore: noop,
        beginPath: noop,
        rect: noop,
        clip: noop,
        fill: noop,
        closePath: noop,
        quadraticCurveTo: noop,
        fillText: noop,
        drawImage: noop,
        measureText: (t: string) => ({ width: t.length * 6 }),
        fillRect(x: number, y: number, w: number, h: number) {
            rects.push({ x, y, w, h, fillStyle: String(this.fillStyle) });
        },
        moveTo(x: number, y: number) {
            currentX = x;
            currentY = y;
        },
        lineTo(x: number, y: number) {
            lines.push({ x0: currentX, y0: currentY, x1: x, y1: y, strokeStyle: String(this.strokeStyle) });
            currentX = x;
            currentY = y;
        },
        stroke: noop,
        arc(x: number, y: number, r: number) {
            arcs.push({ x, y, r });
        },
    };
    const canvas = { width: W + 64, height: H + 22, getContext: () => ctx } as unknown as HTMLCanvasElement;
    return { canvas, rects, lines, arcs };
}

describe('dedicated timeline-mark event channel', () => {
    it('paints a separate opaque strip and top divider below the lowest pane when reserved', () => {
        const times = Array.from({ length: N }, (_, i) => T0 + i * HOUR);
        const coords = new CoordinateSystem();
        coords.setSize(W, H, 1);
        coords.setBars(times);
        coords.setViewport({ barSpacing: 10, rightOffset: 2 });

        const paneBottom = H - MARK_LANE_H;
        const scene = new SceneGraph();
        const price = scene.ensurePane('price', 'price', 0, 3);
        price.bounds = { top: 0, height: paneBottom };
        price.scale = { min: 100, max: 200 };
        scene.bars = times.map((time) => ({ time, open: 150, high: 160, low: 140, close: 155, volume: 100 }));
        scene.showPriceLabel = false;
        scene.showCountdown = false;
        scene.timelineMarks = [{ id: 'm1', time: times[N - 5]!, glyph: { color: '#a855f7', letter: 'P' } }];

        const { canvas, rects, lines, arcs } = makeRecordingCanvas();
        const chrome = new ChromeRenderer();
        chrome.mount(canvas);
        chrome.render(scene, coords, DARK_THEME, { background: '#111827', textColor: '#e5e7eb' });

        // Lane backdrop sits strictly inside [paneBottom, H]
        const laneBackdrop = rects.find(
            (r) => r.x === 0 && r.y === paneBottom && r.w === W && r.h === MARK_LANE_H,
        );
        expect(laneBackdrop).toBeDefined();
        expect(laneBackdrop?.fillStyle).toBe('#111827');

        // Top hairline divider separates volume/candles from the event lane
        const divider = lines.find(
            (l) => l.y0 === paneBottom + 0.5 && l.y1 === paneBottom + 0.5 && l.x0 === 0 && l.x1 === W,
        );
        expect(divider).toBeDefined();

        // Mark glyph sits strictly inside the dedicated event lane [paneBottom, H]
        const glyphX = coords.logicalToX(N - 5);
        const glyph = arcs.find((a) => a.x === glyphX && a.r === MARK_GLYPH_PX / 2);
        expect(glyph).toBeDefined();
        expect(glyph!.y - glyph!.r).toBeGreaterThanOrEqual(paneBottom);
        expect(glyph!.y + glyph!.r).toBeLessThanOrEqual(H);
    });
});

describe('trade marker hover hit-testing', () => {
    it('returns full tooltip when hovering a trade marker arrow or label and null outside', () => {
        const { canvas } = makeRecordingCanvas();
        const ctx = canvas.getContext('2d')!;
        const hitBoxes: TradeMarkerHitBox[] = [];
        const trades: TradeExecution[] = [
            {
                time: 5,
                price: 100,
                side: 'buy',
                kind: 'entry',
                label: 'L',
                qty: 1.5,
                tooltip: '回测做多 +1.5 · 突破回踩',
            },
        ];
        renderTradeMarkers(
            ctx,
            trades,
            defaultTradeMarkersState(),
            {
                timeToLogical: (ms) => ms,
                barAt: () => ({ high: 110, low: 90 }),
            },
            (l) => 100 + l * 10,
            (price) => 200 - price,
            { fontSize: 11, fontFamily: 'sans-serif', color: '#ddd' },
            400,
            4,
            hitBoxes,
        );

        expect(hitBoxes).toHaveLength(1);
        const box = hitBoxes[0]!;
        expect(tradeMarkerTooltipAt(hitBoxes, (box.left + box.right) / 2, (box.top + box.bottom) / 2)).toBe(
            '回测做多 +1.5 · 突破回踩',
        );
        expect(tradeMarkerTooltipAt(hitBoxes, 10, 10)).toBeNull();
    });
});

describe('NativeRenderer mark lane reservation and price-pane metrics', () => {
    it('reserves MARK_LANE_H below the price pane only when visible timeline marks are present', () => {
        const renderer = new NativeRenderer() as unknown as {
            coords: CoordinateSystem;
            scene: SceneGraph;
            reservedMarkLaneH: number;
            setTimelineMarks: (marks: Array<{ id: string; time: number; glyph: { color: string; letter: string }; group?: string }>, groups: Array<{ id: string; label: string }>) => void;
            applyFeature: (key: string, value: unknown) => void;
            layoutPanes: () => void;
            getPricePaneMetrics: () => {
                pricePaneTop: number;
                pricePaneHeight: number;
                height: number;
                lastPrice: number | null;
                lastPriceY: number | null;
                priceToY: (p: number) => number | null;
            } | null;
        };
        renderer.coords.setSize(400, 360, 1);
        const times = Array.from({ length: 10 }, (_, i) => T0 + i * HOUR);
        renderer.coords.setBars(times);
        const pane = renderer.scene.ensurePane('price', 'price', 0, 1);
        pane.scale = { min: 100, max: 200 };
        renderer.scene.bars = times.map((time) => ({ time, open: 140, high: 160, low: 130, close: 150, volume: 10 }));
        renderer.layoutPanes();

        expect(pane.bounds.height).toBe(360);
        const before = renderer.getPricePaneMetrics();
        expect(before?.pricePaneHeight).toBe(360);
        expect(before?.height).toBe(360);

        renderer.setTimelineMarks(
            [{ id: 'm1', time: times[5]!, glyph: { color: '#a855f7', letter: 'P' }, group: 'setup' }],
            [{ id: 'setup', label: 'Setup' }],
        );
        expect(renderer.reservedMarkLaneH).toBe(MARK_LANE_H);
        expect(pane.bounds.height).toBe(360 - MARK_LANE_H);

        const withMarks = renderer.getPricePaneMetrics();
        expect(withMarks?.pricePaneHeight).toBe(360 - MARK_LANE_H);
        expect(withMarks?.height).toBe(360);
        expect(withMarks?.lastPrice).toBe(150);
        expect(withMarks?.priceToY(150)).toBeCloseTo(withMarks!.lastPriceY!, 5);

        renderer.applyFeature('marks', false);
        expect(renderer.reservedMarkLaneH).toBe(0);
        expect(pane.bounds.height).toBe(360);
    });
});
