export interface ScaledLineSampleOptions {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    p1: number;
    p2: number;
    extend: 'none' | 'left' | 'right' | 'both';
    width: number;
    yOf: (price: number) => number | null;
    priceScaleMode?: 'linear' | 'log';
}

/**
 * Samples pixel points along a trendline when its price-scale interpolation
 * differs from the target axis scale (e.g. a log trendline on a linear axis, or a
 * linear trendline on a log axis).
 *
 * Returns `null` when both use the same scale (straight pixel line suffices),
 * `[]` when the extended segment is completely off-screen or non-positive in log mode,
 * or `>= 2` sampled `[x, y]` points across the visible segment.
 */
export function sampleScaledLinePoints(opts: ScaledLineSampleOptions): Array<[number, number]> | null {
    const { x1, y1, x2, y2, p1, p2, extend, width, yOf, priceScaleMode } = opts;
    if (!(p1 > 0 && p2 > 0) || !Number.isFinite(p1) || !Number.isFinite(p2)) return null;
    if (Math.abs(x2 - x1) <= 1e-6) return null;
    if (Math.abs(p2 - p1) <= Math.max(p1, p2) * 1e-9) return null;

    const lineMode = priceScaleMode ?? 'linear';
    const yMid = (y1 + y2) / 2;
    const yGeom = yOf(Math.sqrt(p1 * p2));
    const yArith = yOf((p1 + p2) / 2);
    if (yGeom == null || yArith == null) return null;

    const errLog = Math.abs(yGeom - yMid);
    const errLin = Math.abs(yArith - yMid);
    const axisIsLog = errLog + 1e-6 < errLin;

    if ((lineMode === 'log' && axisIsLog) || (lineMode === 'linear' && !axisIsLog)) {
        return null;
    }

    const extL = extend === 'left' || extend === 'both';
    const extR = extend === 'right' || extend === 'both';
    const ax = extL ? -2 : Math.min(x1, x2);
    const bx = extR ? width + 2 : Math.max(x1, x2);
    if (bx < 0 || ax > width) return [];

    const startX = Math.max(-2, ax);
    const endX = Math.min(width + 2, bx);
    if (endX <= startX) return [];

    const steps = Math.max(8, Math.min(256, Math.ceil((endX - startX) / 8)));
    const pts: Array<[number, number]> = [];

    if (lineMode === 'log') {
        const ln1 = Math.log(p1);
        const slopeLn = (Math.log(p2) - ln1) / (x2 - x1);
        for (let s = 0; s <= steps; s += 1) {
            const x = startX + ((endX - startX) * s) / steps;
            const logP = ln1 + slopeLn * (x - x1);
            if (!Number.isFinite(logP) || Math.abs(logP) > 700) continue;
            const py = yOf(Math.exp(logP));
            if (py === null || !Number.isFinite(py)) continue;
            pts.push([x, py]);
        }
    } else {
        const slopeLin = (p2 - p1) / (x2 - x1);
        for (let s = 0; s <= steps; s += 1) {
            const x = startX + ((endX - startX) * s) / steps;
            const price = p1 + slopeLin * (x - x1);
            if (!Number.isFinite(price) || price <= 0) continue;
            const py = yOf(price);
            if (py === null || !Number.isFinite(py)) continue;
            pts.push([x, py]);
        }
    }

    return pts;
}
