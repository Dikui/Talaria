import type { Drawing, DrawingTypeKey } from './Drawing';
import type { Projector } from './geometry';

export type IntersectionRangeUnit = 'percent' | 'atr';

export interface IntersectionRangeConfig {
    readonly unit: IntersectionRangeUnit;
    readonly value: number;
}

export interface IntersectionBar {
    readonly time: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly volume?: number;
}

export type IntersectionHistoryProvider = (
    earliestLoadedTime: number | null,
) => Promise<readonly IntersectionBar[]>;

export const INTERSECTION_LINE_TYPES: ReadonlySet<DrawingTypeKey> = new Set<DrawingTypeKey>([
    'hline',
    'hray',
    'trendline',
    'ray',
    'extendedline',
]);

export const INTERSECTION_RANGE_PRESETS: readonly IntersectionRangeConfig[] = [
    { unit: 'percent', value: 0 },
    { unit: 'percent', value: 0.15 },
    { unit: 'percent', value: 0.3 },
    { unit: 'atr', value: 0.25 },
    { unit: 'atr', value: 0.5 },
];

export interface LineIntersectionPoint {
    readonly time: number;
    readonly linePrice: number;
    readonly anchorPrice: number;
    readonly isExact: boolean;
}

export interface LineIntersectionHighlight {
    readonly drawingId: string;
    readonly paneId: string;
    readonly config: IntersectionRangeConfig;
    readonly geometryKey: string;
    readonly atrValue: number | null;
    readonly halfBandPrice: number | null;
    readonly halfBandRatio: number;
    readonly points: readonly LineIntersectionPoint[];
    readonly exactCount: number;
    readonly rangeOnlyCount: number;
}

export function isIntersectionLineType(type: DrawingTypeKey): boolean {
    return INTERSECTION_LINE_TYPES.has(type);
}

export function isSameIntersectionConfig(
    a: IntersectionRangeConfig | null | undefined,
    b: IntersectionRangeConfig | null | undefined,
): boolean {
    if (!a || !b) return false;
    return a.unit === b.unit && Math.abs(a.value - b.value) < 1e-9;
}

export function sanitizeIntersectionConfig(config: IntersectionRangeConfig): IntersectionRangeConfig {
    const unit: IntersectionRangeUnit = config.unit === 'atr' ? 'atr' : 'percent';
    const value = Number.isFinite(config.value) && config.value > 0 ? config.value : 0;
    return { unit, value };
}

/** True for invisible whitespace gap slots inserted to preserve missing horizontal time spans. */
export function isWhitespaceGapBar(bar: IntersectionBar): boolean {
    return bar.high <= bar.low && bar.volume === undefined;
}

/** Merge archived older bars and chart-loaded bars ascending by `time`, excluding whitespace gap slots. */
export function mergeIntersectionBars(
    older: readonly IntersectionBar[],
    loaded: readonly IntersectionBar[],
): IntersectionBar[] {
    const byTime = new Map<number, IntersectionBar>();
    for (const bar of older) {
        if (!isWhitespaceGapBar(bar)) byTime.set(bar.time, bar);
    }
    for (const bar of loaded) {
        if (!isWhitespaceGapBar(bar)) byTime.set(bar.time, bar);
    }
    return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/** Stable fingerprint of the drawing geometry that determines line-candle intersections. */
export function drawingGeometryKey(d: Drawing): string {
    const anchors = d.anchors.map((a) => `${a.time}:${a.price}`).join(',');
    const extL = d.style.extendLeft ? 1 : 0;
    const extR = d.style.extendRight ? 1 : 0;
    return `${d.type}|${d.paneId}|${anchors}|${extL}:${extR}`;
}

/** Wilder RMA ATR(14) over the supplied bars (falls back to simple TR mean when fewer than `period` bars). */
export function computeAtr14(bars: readonly IntersectionBar[], period = 14): number | null {
    if (bars.length === 0 || period <= 0) return null;
    const tr: number[] = new Array<number>(bars.length);
    tr[0] = Math.max(0, bars[0]!.high - bars[0]!.low);
    for (let i = 1; i < bars.length; i += 1) {
        const cur = bars[i]!;
        const prevClose = bars[i - 1]!.close;
        tr[i] = Math.max(
            cur.high - cur.low,
            Math.abs(cur.high - prevClose),
            Math.abs(cur.low - prevClose),
        );
    }
    if (bars.length < period) {
        let sum = 0;
        for (let i = 0; i < tr.length; i += 1) sum += tr[i]!;
        return sum / tr.length;
    }
    let sum = 0;
    for (let i = 0; i < period; i += 1) sum += tr[i]!;
    let atr = sum / period;
    for (let i = period; i < tr.length; i += 1) {
        atr = (atr * (period - 1) + tr[i]!) / period;
    }
    return atr;
}

/**
 * Computes candle intersection points for straight-line drawings (`hline`, `hray`, `trendline`,
 * `ray`, `extendedline`) across the full `[low, high]` candle span without wick/body distinction.
 */
export function computeLineIntersections(
    d: Drawing,
    bars: readonly IntersectionBar[],
    proj: Projector,
    rawConfig: IntersectionRangeConfig,
): LineIntersectionHighlight | null {
    if (!isIntersectionLineType(d.type) || bars.length === 0) return null;
    const realBars = bars.filter((b) => !isWhitespaceGapBar(b));
    if (realBars.length === 0) return null;
    const config = sanitizeIntersectionConfig(rawConfig);
    const atrValue = config.unit === 'atr' ? computeAtr14(realBars) : null;
    const halfBandRatio = config.unit === 'percent' ? config.value / 100 : 0;
    const halfBandPrice = config.unit === 'atr' && atrValue != null ? atrValue * config.value : null;

    const halfBandFor = (price: number): number => {
        if (config.unit === 'percent') return Math.abs(price) * halfBandRatio;
        return halfBandPrice ?? 0;
    };

    const points: LineIntersectionPoint[] = [];

    if (d.type === 'hline' || d.type === 'hray') {
        const a = d.anchors[0];
        if (!a) return null;
        const linePrice = a.price;
        const hb = halfBandFor(linePrice);
        for (const bar of realBars) {
            if (d.type === 'hray' && bar.time < a.time) continue;
            if (bar.low <= linePrice + hb && bar.high >= linePrice - hb) {
                const isExact = bar.low <= linePrice && bar.high >= linePrice;
                const anchorPrice = isExact ? linePrice : Math.max(bar.low, Math.min(bar.high, linePrice));
                points.push({ time: bar.time, linePrice, anchorPrice, isExact });
            }
        }
    } else {
        const a = d.anchors[0];
        const b = d.anchors[1];
        if (!a || !b) return null;
        const x1 = proj.xOf(a.time);
        const y1 = proj.yOf(a.price, d.paneId);
        const x2 = proj.xOf(b.time);
        const y2 = proj.yOf(b.price, d.paneId);
        if (y1 == null || y2 == null) return null;

        const extendLeft = d.type === 'extendedline' || (d.type === 'trendline' && Boolean(d.style.extendLeft));
        const extendRight =
            d.type === 'extendedline' || d.type === 'ray' || (d.type === 'trendline' && Boolean(d.style.extendRight));
        const minX = Math.min(x1, x2);
        const maxX = Math.max(x1, x2);

        if (Math.abs(x2 - x1) < 1e-6) {
            const pLo = Math.min(a.price, b.price);
            const pHi = Math.max(a.price, b.price);
            const hb = halfBandFor((pLo + pHi) / 2);
            for (const bar of realBars) {
                if (Math.abs(proj.xOf(bar.time) - x1) > 1) continue;
                if (bar.low <= pHi + hb && bar.high >= pLo - hb) {
                    const isExact = bar.low <= pHi && bar.high >= pLo;
                    const linePrice = Math.max(pLo, Math.min(pHi, (bar.low + bar.high) / 2));
                    const anchorPrice = Math.max(bar.low, Math.min(bar.high, linePrice));
                    points.push({ time: bar.time, linePrice, anchorPrice, isExact });
                }
            }
        } else {
            // Interpolate in pixel Y and invert through Projector so log-scale lines stay visually exact.
            const slopePx = (y2 - y1) / (x2 - x1);
            for (const bar of realBars) {
                const bx = proj.xOf(bar.time);
                if (!extendLeft && bx < minX - 1e-4) continue;
                if (!extendRight && bx > maxX + 1e-4) continue;
                const ly = y1 + slopePx * (bx - x1);
                const linePrice = proj.pxToPoint(bx, ly, d.paneId).price;
                if (!Number.isFinite(linePrice)) continue;
                const hb = halfBandFor(linePrice);
                if (bar.low <= linePrice + hb && bar.high >= linePrice - hb) {
                    const isExact = bar.low <= linePrice && bar.high >= linePrice;
                    const anchorPrice = isExact ? linePrice : Math.max(bar.low, Math.min(bar.high, linePrice));
                    points.push({ time: bar.time, linePrice, anchorPrice, isExact });
                }
            }
        }
    }

    let exactCount = 0;
    for (const pt of points) {
        if (pt.isExact) exactCount += 1;
    }

    return {
        drawingId: d.id,
        paneId: d.paneId,
        config,
        geometryKey: drawingGeometryKey(d),
        atrValue,
        halfBandPrice,
        halfBandRatio,
        points,
        exactCount,
        rangeOnlyCount: points.length - exactCount,
    };
}
