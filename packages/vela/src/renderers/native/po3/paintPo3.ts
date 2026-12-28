import type { Po3Candle, Po3LayerData } from '../../../core/native-indicators/po3/Po3Indicator';

/** Pixel padding from the plot right edge when VPVR is not visible. */
export const PO3_RIGHT_PAD = 10;
/** Pixel breathing gap between PO3 candles and the left edge of a visible VPVR overlay. */
export const PO3_VPVR_GAP = 12;
/** Minimum left margin kept inside the plot area. */
export const PO3_LEFT_PAD = 4;
/** Minimum gap kept between the last main candle's right edge and the PO3 overlay (media px). */
export const PO3_MAIN_GAP = 10;
/** Minimum vertical separation between adjacent open-line labels (media px). */
export const PO3_OPEN_LABEL_MIN_GAP = 14;
/** Natural candle body width (media px). */
export const PO3_BODY_W = 14;
/** Natural gap between candles within the same HTF group (media px). */
export const PO3_CANDLE_GAP = 8;
/** Natural extra gap separating HTF1 and HTF2 groups (media px). */
export const PO3_GROUP_GAP = 16;
/** How far open reference lines extend to the left of the PO3 cluster (media px). */
export const PO3_OPEN_LINE_EXTEND = 84;
/** Minimum visible body height so dojis stay legible (media px). */
export const PO3_MIN_BODY_H = 1.5;
/** Distance between the pane bottom edge and bottom timeframe labels (media px). */
export const PO3_LABEL_BOTTOM_PAD = 6;

export interface Po3Geom {
    /** Full width of the plot data area (media px). */
    plotWidth: number;
    /** Vertical top offset of the price pane (media px). */
    paneTop: number;
    /** Height of the price pane (media px). */
    paneHeight: number;
    /** Horizontal width reserved on the right edge by a visible VPVR overlay (media px, >= 0). */
    vpvrReserveWidth: number;
    /** Right pixel edge of the last main-series candle (media px). When provided, PO3 stays strictly right of it. */
    lastBarRightX?: number;
    /** price → pixel y. */
    yOf(price: number): number;
}

export interface Po3PaintStyle {
    upColor: string;
    downColor: string;
    textColor: string;
    fontFamily: string;
}

export interface Po3CandleLayout {
    candle: Po3Candle;
    cx: number;
    bodyX: number;
    bodyW: number;
    bodyTop: number;
    bodyH: number;
    wickTop: number;
    wickBottom: number;
    labelX: number;
    labelY: number;
    isUp: boolean;
}

export interface Po3OpenLineLayout {
    label: string;
    price: number;
    group: 1 | 2;
    forming: boolean;
    y: number;
    x1: number;
    x2: number;
    labelX: number;
    labelY: number;
}

export interface Po3Layout {
    /** Left-most permitted pixel X for PO3 (right of the last main bar when provided). */
    minLeftX: number;
    /** Right-most pixel X occupied by the PO3 cluster (strictly left of VPVR when visible). */
    rightEdgeX: number;
    /** Left-most pixel X occupied by the PO3 cluster. */
    leftEdgeX: number;
    candles: Po3CandleLayout[];
    openLines: Po3OpenLineLayout[];
}

/**
 * Compute the right-edge horizontal width occupied by a visible VPVR overlay so PO3
 * shifts left cleanly with zero overlap.
 */
export function computeVpvrReserveWidth(
    plotWidth: number,
    vpvrWidthFrac: number | null | undefined,
    vpvrVisible: boolean,
): number {
    if (!vpvrVisible || plotWidth <= 0 || vpvrWidthFrac == null || !Number.isFinite(vpvrWidthFrac) || vpvrWidthFrac <= 0) {
        return 0;
    }
    const clampedFrac = Math.min(0.9, Math.max(0, vpvrWidthFrac));
    return Math.min(plotWidth, plotWidth * clampedFrac);
}

function measureLabelWidth(ctx: CanvasRenderingContext2D | null, text: string, fontPx: number): number {
    if (ctx && typeof ctx.measureText === 'function') {
        const w = ctx.measureText(text).width;
        if (Number.isFinite(w) && w > 0) return w;
    }
    return text.length * fontPx * 0.6;
}

function resolveOpenLineLabelY(openLines: Po3OpenLineLayout[]): void {
    if (openLines.length < 2) return;
    const ordered = openLines.slice().sort((a, b) => {
        if (a.y !== b.y) return a.y - b.y;
        return b.group - a.group; // Higher timeframe (group 2) sits above when prices coincide.
    });
    const halfGap = PO3_OPEN_LABEL_MIN_GAP / 2;
    for (let i = 1; i < ordered.length; i += 1) {
        const upper = ordered[i - 1]!;
        const lower = ordered[i]!;
        if (lower.y - upper.y < PO3_OPEN_LABEL_MIN_GAP) {
            const midY = (upper.y + lower.y) / 2;
            upper.labelY = Math.min(upper.labelY, midY - halfGap);
            lower.labelY = Math.max(lower.labelY, midY + halfGap);
        } else if (lower.labelY - upper.labelY < PO3_OPEN_LABEL_MIN_GAP) {
            const midY = (upper.labelY + lower.labelY) / 2;
            upper.labelY = midY - halfGap;
            lower.labelY = midY + halfGap;
        }
    }
}

/** Pure geometry solver for PO3 candles and open reference lines (zero side effects). */
export function computePo3Layout(data: Po3LayerData, geom: Po3Geom): Po3Layout {
    const reserve = Number.isFinite(geom.vpvrReserveWidth) && geom.vpvrReserveWidth > 0
        ? Math.min(geom.plotWidth, geom.vpvrReserveWidth)
        : 0;
    const rightEdgeX = geom.plotWidth - reserve - (reserve > 0 ? PO3_VPVR_GAP : PO3_RIGHT_PAD);
    const minLeftX = geom.lastBarRightX !== undefined && Number.isFinite(geom.lastBarRightX)
        ? Math.max(PO3_LEFT_PAD, geom.lastBarRightX + PO3_MAIN_GAP)
        : PO3_LEFT_PAD;
    const availW = Math.max(0, rightEdgeX - minLeftX);
    if (data.candles.length === 0 || geom.paneHeight <= 0 || availW <= 0) {
        return { minLeftX, rightEdgeX, leftEdgeX: rightEdgeX, candles: [], openLines: [] };
    }

    const n = data.candles.length;
    const groupTransitions = data.candles.reduce(
        (acc, c, i) => (i > 0 && c.group !== data.candles[i - 1]!.group ? acc + 1 : acc),
        0,
    );
    const sameGaps = Math.max(0, n - 1 - groupTransitions);
    const naturalW = n * PO3_BODY_W + sameGaps * PO3_CANDLE_GAP + groupTransitions * PO3_GROUP_GAP;
    const scale = naturalW > availW ? availW / naturalW : 1;

    const bodyW = PO3_BODY_W * scale;
    const candleGap = PO3_CANDLE_GAP * scale;
    const groupGap = PO3_GROUP_GAP * scale;
    if (bodyW < 3) {
        return { minLeftX, rightEdgeX, leftEdgeX: rightEdgeX, candles: [], openLines: [] };
    }

    const totalW = n * bodyW + sameGaps * candleGap + groupTransitions * groupGap;
    const leftEdgeX = rightEdgeX - totalW;
    const labelY = geom.paneTop + geom.paneHeight - PO3_LABEL_BOTTOM_PAD;

    const candles: Po3CandleLayout[] = [];
    let cursorX = leftEdgeX;
    for (let i = 0; i < n; i += 1) {
        const candle = data.candles[i]!;
        if (i > 0) {
            cursorX += candle.group !== data.candles[i - 1]!.group ? groupGap : candleGap;
        }
        const yOpen = geom.yOf(candle.open);
        const yClose = geom.yOf(candle.close);
        const yHigh = geom.yOf(candle.high);
        const yLow = geom.yOf(candle.low);
        const bodyTop = Math.min(yOpen, yClose);
        const rawBodyH = Math.abs(yClose - yOpen);
        const bodyH = Math.max(PO3_MIN_BODY_H, rawBodyH);
        const bodyX = cursorX;
        const cx = bodyX + bodyW / 2;
        candles.push({
            candle,
            cx,
            bodyX,
            bodyW,
            bodyTop,
            bodyH,
            wickTop: Math.min(yHigh, yLow),
            wickBottom: Math.max(yHigh, yLow),
            labelX: cx,
            labelY,
            isUp: candle.close >= candle.open,
        });
        cursorX += bodyW;
    }

    const openLines: Po3OpenLineLayout[] = [];
    if (data.showOpenLines && data.openLines.length > 0) {
        const x1 = Math.max(minLeftX, leftEdgeX - PO3_OPEN_LINE_EXTEND);
        for (const line of data.openLines) {
            let anchor: Po3CandleLayout | undefined;
            for (let i = candles.length - 1; i >= 0; i -= 1) {
                if (candles[i]!.candle.group === line.group) {
                    anchor = candles[i];
                    break;
                }
            }
            if (!anchor || anchor.bodyX <= x1) continue;
            const y = geom.yOf(line.price);
            if (!Number.isFinite(y)) continue;
            openLines.push({
                label: line.label,
                price: line.price,
                group: line.group,
                forming: line.forming,
                y,
                x1,
                x2: anchor.bodyX,
                labelX: x1 + 2,
                labelY: y - 3,
            });
        }
        resolveOpenLineLabelY(openLines);
    }

    return { minLeftX, rightEdgeX, leftEdgeX, candles, openLines };
}

/**
 * Paint PO3 higher-timeframe candles and optional open reference lines onto a dedicated
 * canvas layer. Uses only the coordinates supplied by `geom` — never mutates price scales.
 */
export function paintPo3(
    ctx: CanvasRenderingContext2D,
    data: Po3LayerData,
    geom: Po3Geom,
    style: Po3PaintStyle,
): Po3Layout {
    const layout = computePo3Layout(data, geom);
    if (layout.candles.length === 0) return layout;

    const clipRight = Math.max(0, Math.min(geom.plotWidth, layout.rightEdgeX));
    if (clipRight <= 0 || geom.paneHeight <= 0) return layout;

    const paneBottom = geom.paneTop + geom.paneHeight;
    const availW = Math.max(0, clipRight - layout.minLeftX);
    let minPitch = availW;
    for (let i = 1; i < layout.candles.length; i += 1) {
        const pitch = layout.candles[i]!.cx - layout.candles[i - 1]!.cx;
        if (pitch < minPitch) minPitch = pitch;
    }
    const candleFontPx = minPitch < 20 || availW < 64 ? 8 : minPitch < 28 || availW < 100 ? 9 : 10;

    // Determine which bottom candle labels fit within budget and without overlapping (priority: group2 forming > group1 forming > group2 newest > group1 newest).
    const candlePriorityIndices = layout.candles
        .map((c, idx) => ({ c, idx }))
        .sort((a, b) => {
            const rank = (x: Po3CandleLayout): number => {
                if (x.candle.group === 2 && x.candle.forming) return 0;
                if (x.candle.group === 1 && x.candle.forming) return 1;
                if (x.candle.group === 2) return 2;
                return 3;
            };
            const ra = rank(a.c);
            const rb = rank(b.c);
            if (ra !== rb) return ra - rb;
            return b.idx - a.idx;
        });

    const placedCandleLabels = new Map<number, number>();
    const occupiedRanges: Array<{ left: number; right: number }> = [];
    ctx.font = `${candleFontPx}px ${style.fontFamily}`;
    for (const { c, idx } of candlePriorityIndices) {
        if (c.labelY - candleFontPx < geom.paneTop || c.labelY > paneBottom) continue;
        const w = measureLabelWidth(ctx, c.candle.label, candleFontPx);
        if (w <= 0 || w > availW) continue;
        const halfW = w / 2;
        const drawX = Math.max(layout.minLeftX + halfW, Math.min(clipRight - halfW, c.labelX));
        const left = drawX - halfW;
        const right = drawX + halfW;
        if (left < layout.minLeftX - 1e-6 || right > clipRight + 1e-6) continue;
        const collides = occupiedRanges.some((r) => left < r.right + 2 && right + 2 > r.left);
        if (collides) continue;
        occupiedRanges.push({ left, right });
        placedCandleLabels.set(idx, drawX);
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, geom.paneTop, clipRight, geom.paneHeight);
    ctx.clip();

    // 1. Open reference lines behind the candles so candle bodies stay crisp.
    const openCandidates = layout.openLines
        .slice()
        .sort((a, b) => b.group - a.group); // Higher timeframe (group 2) keeps label priority.
    const openDrawFont = new Map<Po3OpenLineLayout, number>();
    for (const line of openCandidates) {
        const maxLabelRight = Math.min(clipRight, layout.leftEdgeX - 2, line.x2 - 2);
        const budget = maxLabelRight - line.labelX;
        if (budget <= 0 || line.labelX < layout.minLeftX - 1e-6) continue;
        for (const fontPx of [10, 9, 8] as const) {
            if (line.labelY - fontPx < geom.paneTop || line.labelY > paneBottom) continue;
            ctx.font = `${fontPx}px ${style.fontFamily}`;
            const w = measureLabelWidth(ctx, line.label, fontPx);
            if (w <= budget) {
                openDrawFont.set(line, fontPx);
                break;
            }
        }
    }

    for (const line of layout.openLines) {
        if (line.y < geom.paneTop || line.y > paneBottom) continue;
        const py = Math.round(line.y) + 0.5;
        ctx.save();
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 1;
        ctx.strokeStyle = style.textColor;
        ctx.globalAlpha = line.group === 2 ? 0.65 : 0.45;
        ctx.beginPath();
        ctx.moveTo(line.x1, py);
        ctx.lineTo(Math.min(clipRight, line.x2), py);
        ctx.stroke();
        ctx.setLineDash([]);
        const labelFontPx = openDrawFont.get(line);
        if (labelFontPx !== undefined) {
            ctx.font = `${labelFontPx}px ${style.fontFamily}`;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'bottom';
            ctx.fillStyle = style.textColor;
            ctx.globalAlpha = line.group === 2 ? 0.85 : 0.72;
            ctx.fillText(line.label, line.labelX, line.labelY);
        }
        ctx.restore();
    }

    // 2. HTF candles (solid when closed, translucent + dashed border when forming).
    for (let i = 0; i < layout.candles.length; i += 1) {
        const c = layout.candles[i]!;
        const color = c.isUp ? style.upColor : style.downColor;
        const wickX = Math.round(c.cx) + 0.5;
        const bodyX = Math.round(c.bodyX) + 0.5;
        const bodyW = Math.max(2, Math.round(c.bodyW) - 1);
        const bodyY = Math.round(c.bodyTop) + 0.5;
        const bodyH = Math.max(PO3_MIN_BODY_H, c.bodyH);

        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.setLineDash(c.candle.forming ? [3, 2] : []);
        ctx.globalAlpha = c.candle.forming ? 0.78 : 0.88;
        ctx.beginPath();
        ctx.moveTo(wickX, c.wickTop);
        ctx.lineTo(wickX, c.wickBottom);
        ctx.stroke();

        ctx.fillStyle = color;
        ctx.globalAlpha = c.candle.forming ? 0.28 : 0.78;
        ctx.fillRect(c.bodyX, c.bodyTop, c.bodyW, bodyH);

        ctx.globalAlpha = 0.95;
        ctx.strokeRect(bodyX, bodyY, bodyW, bodyH);
        ctx.setLineDash([]);

        const drawLabelX = placedCandleLabels.get(i);
        if (drawLabelX !== undefined) {
            ctx.font = `${candleFontPx}px ${style.fontFamily}`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            ctx.fillStyle = style.textColor;
            ctx.globalAlpha = c.candle.forming ? 0.95 : 0.72;
            ctx.fillText(c.candle.label, drawLabelX, c.labelY);
        }
        ctx.restore();
    }

    ctx.restore();
    ctx.globalAlpha = 1;
    return layout;
}
