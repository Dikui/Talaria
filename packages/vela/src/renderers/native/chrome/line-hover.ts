import { ParallelChannel, TrendLine, type Drawing, type Projector } from '../../../core/drawings';
import { distToSegment } from '../../../core/drawings/hittest';
import type { DrawingExtend } from '../../../core/model/drawings';
import { seriesShownOn } from '../../../core/model/series';
import type { CoordinateSystem, PriceScale } from '../core/CoordinateSystem';
import type { PaneNode, SceneGraph } from '../core/SceneGraph';
import { HIT_TOLERANCE } from '../drawings/DrawingHitTester';

interface LineHit {
    value: number;
    scale: PriceScale;
}

/** Read the nearest visible line at the pointer's X, independently of the crosshair price. */
export function lineValueAt(
    x: number, y: number, pane: PaneNode, scene: SceneGraph, coords: CoordinateSystem,
    drawings: readonly Drawing[], proj: Projector,
): LineHit | null {
    const { bounds } = pane;
    const bottom = bounds.top + bounds.height;
    if (pane.collapsed || bounds.height <= 0 || y < bounds.top || y > bottom || x < 0 || x > coords.width) return null;
    let best: LineHit | null = null;
    let distance = HIT_TOLERANCE;
    const consider = (value: number, scale: PriceScale, gap?: number) => {
        const py = coords.priceToY(value, scale, bounds);
        const delta = gap ?? Math.abs(py - y);
        if (delta <= distance && py >= bounds.top && py <= bottom && Number.isFinite(value)) {
            distance = delta;
            best = { value, scale };
        }
    };

    // Trendlines have their own interpolation mode even when the pane uses another scale.
    const trend = (x1: number, p1: number, x2: number, p2: number, extend: DrawingExtend, log: boolean, scale: PriceScale) => {
        if (x1 === x2) return;
        if (x < Math.min(x1, x2) && extend !== 'left' && extend !== 'both') return;
        if (x > Math.max(x1, x2) && extend !== 'right' && extend !== 'both') return;
        const t = (x - x1) / (x2 - x1);
        const value = log && p1 > 0 && p2 > 0
            ? Math.exp(Math.log(p1) + t * (Math.log(p2) - Math.log(p1)))
            : p1 + t * (p2 - p1);
        consider(value, scale);
    };

    // Bound the work by the pointer's hit area, regardless of the amount of history.
    const first = Math.max(0, Math.floor(coords.xToLogical(x - HIT_TOLERANCE)));
    const last = Math.ceil(coords.xToLogical(x + HIT_TOLERANCE));
    for (const model of scene.indicators.values()) {
        const ownPane = model.paneId === pane.id;
        if (!ownPane && pane.kind !== 'price') continue;
        const scale = scene.scaleFor(model, pane);
        const offset = scene.offsetOf(model.id);
        for (const s of model.series) {
            if (s.overlay ? pane.kind !== 'price' : !ownPane) continue;
            if (!seriesShownOn(s, 'pane') || (s.kind !== 'line' && s.kind !== 'area' && s.kind !== 'step')) continue;
            const sc = s.overlay ? pane.scale : scale;
            // Hit the painted segment but report a real sample, as in the data window.
            for (let i = first; i < last; i++) {
                const a = s.points[i - offset]?.value;
                const b = s.points[i + 1 - offset]?.value;
                if (a == null || b == null) continue;
                const xa = coords.logicalToX(i);
                const xb = coords.logicalToX(i + 1);
                const ya = coords.priceToY(a, sc, bounds);
                const yb = coords.priceToY(b, sc, bounds);
                if (s.kind === 'step') {
                    consider(a, sc, distToSegment(x, y, xa, ya, xb, ya));
                    consider(b, sc, distToSegment(x, y, xb, ya, xb, yb));
                } else {
                    consider(x < (xa + xb) / 2 ? a : b, sc, distToSegment(x, y, xa, ya, xb, yb));
                }
            }
        }
        for (const line of model.lines ?? []) {
            if (line.invisible || (line.overlay ? pane.kind !== 'price' : !ownPane)) continue;
            const px = (v: number) => line.xloc === 'bar_time' ? coords.timeToX(v) : coords.logicalToX(v + offset);
            trend(px(line.x1), line.y1, px(line.x2), line.y2, line.extend, line.priceScaleMode === 'log', line.overlay ? pane.scale : scale);
        }
        if (ownPane) for (const line of model.priceLines) consider(line.price, scale);
    }

    for (const d of drawings) {
        if (!d.visible || d.paneId !== pane.id) continue;
        const [a, b] = d.anchors;
        if (!a) continue;
        if (d.type === 'hline' || (d.type === 'hray' && x >= proj.xOf(a.time))) {
            consider(a.price, pane.scale);
        } else if (d instanceof TrendLine && b) {
            trend(proj.xOf(a.time), a.price, proj.xOf(b.time), b.price, d.extension(), d.priceScaleMode === 'log', pane.scale);
        } else if (d instanceof ParallelChannel) {
            for (const [x1, y1, x2, y2] of d.geometry(proj)?.segments ?? []) {
                const t = (x - x1) / (x2 - x1);
                if (t >= 0 && t <= 1) {
                    const py = y1 + t * (y2 - y1);
                    consider(coords.yToPrice(py, pane.scale, bounds), pane.scale);
                }
            }
        }
    }
    return best;
}
