import { labelLineHeight } from './drawing-geometry';
import { wrapTextLines } from './text-wrap';

/** Prefer a break between title and detail over leaving a single word on the final line. */
function sideLines(text: string, space: number, measure: (s: string) => number): string[] {
    const lines = wrapTextLines(text, space, measure);
    if (lines.length < 2 || lines.length > 3 || text.includes('\n')) return lines;
    const separated = text.replace(/\s*[｜|]\s*/u, '\n');
    if (separated === text) return lines;
    const sections = wrapTextLines(separated, space, measure);
    return sections.length === lines.length ? sections : lines;
}

/** Both interactive boxes and read-only scenes use the same chart-space placement. */
export function paintBoxSideLabel(
    ctx: CanvasRenderingContext2D,
    text: string,
    size: number,
    box: { right: number; top: number; bottom: number },
    pane: { width: number; top: number; height: number; bodySpacing?: number },
    background: string,
): void {
    const pad = 5;
    const limit = pane.width - pad;
    const paneBottom = pane.top + pane.height;
    if (box.right < 0 || box.top > paneBottom || box.bottom < pane.top || limit <= pad) return;

    const measure = (s: string) => ctx.measureText(s).width;
    const lineHeight = labelLineHeight(size);
    const x = box.right + Math.max(8, (pane.bodySpacing ?? 0) / 2 + 2);
    const space = limit - x;
    const lines = space >= size ? sideLines(text, space, measure) : [];
    const fits = lines.length > 0 && lines.length <= 3 && lines.every((line) => measure(line) <= space);
    // Avoid squeezing a long title into a narrow column beside the price scale.
    const rows = fits ? lines : wrapTextLines(text, limit - pad, measure);
    const height = rows.length * lineHeight;
    let top = (box.top + box.bottom - height) / 2;
    let anchor = x;
    if (!fits) {
        const above = box.top - pad - height;
        top = above >= pane.top ? above : box.bottom + pad;
        anchor = Math.min(limit, Math.max(box.right, pad + Math.max(...rows.map(measure))));
    }
    const y = Math.max(pane.top, Math.min(top, paneBottom - height));
    const width = fits ? space : limit - pad;

    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.textAlign = fits ? 'left' : 'right';
    ctx.strokeStyle = background;
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    for (let i = 0; i < rows.length; i++) {
        const mid = y + (i + 0.5) * lineHeight;
        ctx.strokeText(rows[i]!, anchor, mid, width);
        ctx.fillText(rows[i]!, anchor, mid, width);
    }
    ctx.restore();
}
