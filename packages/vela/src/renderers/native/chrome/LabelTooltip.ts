// Hover tooltips for labels, marks and line values. Labels are canvas
// pixels, not DOM anchors, so the chrome-tooltip helper doesn't apply: this tracks the
// pointer on the plot, hit-tests the label rects the chrome layer collected while
// painting, and shows a themed tip near the cursor after a short hover. The tip carries
// its own tokens (like the rest of the in-chart chrome) so it works on a bare chart.
import type { VelaTheme } from '../../../core/options';
import { applyChromeTokens } from '../../shared/theme-tokens';

export interface LabelTooltipDeps {
    /** Live theme — read at open time, so a theme switch never shows a stale tip. */
    theme: () => VelaTheme;
    /** Tooltip text under a plot-space point (the chrome layer's label hit-rects). */
    lookup: (x: number, y: number) => string | null;
    /** Line values follow the cursor immediately, including while the value changes. */
    lineValue: (x: number, y: number) => string | null;
}

const HOVER_DELAY_MS = 350;

export class LabelTooltip {
    private tip: HTMLElement | null = null;
    private timer: number | null = null;
    /** Text of the currently open OR armed tip — dedupes moves inside one label. */
    private current: string | null = null;
    private linePoint: { x: number; y: number } | null = null;

    constructor(
        private readonly plot: HTMLElement,
        private readonly deps: LabelTooltipDeps,
    ) {
        plot.addEventListener('pointermove', this.onMove);
        plot.addEventListener('pointerleave', this.onLeave);
        plot.addEventListener('pointerdown', this.onLeave);
        plot.addEventListener('pointercancel', this.onLeave);
        plot.addEventListener('wheel', this.onLeave, { passive: true });
    }

    destroy(): void {
        this.plot.removeEventListener('pointermove', this.onMove);
        this.plot.removeEventListener('pointerleave', this.onLeave);
        this.plot.removeEventListener('pointerdown', this.onLeave);
        this.plot.removeEventListener('pointercancel', this.onLeave);
        this.plot.removeEventListener('wheel', this.onLeave);
        this.clear();
    }

    private readonly onMove = (e: PointerEvent): void => {
        if (e.pointerType !== 'mouse' || e.buttons !== 0) return this.clear();
        const rect = this.plot.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const text = this.deps.lookup(x, y);
        if (!text) {
            if (this.current !== null) this.clear();
            this.linePoint = { x, y };
            this.refreshLine();
            return;
        }
        if (text === this.current) return; // still inside the same label
        this.clear();
        this.current = text;
        this.timer = window.setTimeout(() => this.show(text, x, y), HOVER_DELAY_MS);
    };

    private readonly onLeave = (): void => {
        this.clear();
    };

    /** A redraw can move or remove the hovered line without a pointer event. */
    refreshLine(): void {
        if (!this.linePoint) return;
        const { x, y } = this.linePoint;
        const value = this.deps.lineValue(x, y);
        if (!value) return this.clear();
        if (!this.tip) return this.show(value, x, y);
        if (this.tip.textContent !== value) this.tip.textContent = value;
        this.position(this.tip, x, y);
    }

    private show(text: string, x: number, y: number): void {
        const doc = this.plot.ownerDocument;
        const tip = doc.createElement('div');
        tip.textContent = text;
        tip.style.cssText =
            'position:absolute;z-index:var(--vela-z-tooltip);pointer-events:none;' +
            'background:var(--vela-bg);border:1px solid var(--vela-border);color:var(--vela-fg);' +
            'border-radius:var(--vela-radius-md);padding:4px 9px;box-shadow:var(--vela-shadow);' +
            'font:var(--vela-font-size-md) var(--vela-font);max-width:300px;white-space:pre-line;line-height:1.45;';
        applyChromeTokens(tip, this.deps.theme());
        this.plot.appendChild(tip);
        this.tip = tip;
        this.position(tip, x, y);
    }

    private position(tip: HTMLElement, x: number, y: number): void {
        // Below-right of the cursor, clamped so the tip never spills out of the plot.
        const pw = this.plot.clientWidth;
        const ph = this.plot.clientHeight;
        tip.style.left = `${Math.max(0, Math.min(x + 12, pw - tip.offsetWidth - 4))}px`;
        tip.style.top = `${Math.max(0, Math.min(y + 16, ph - tip.offsetHeight - 4))}px`;
    }

    private clear(): void {
        if (this.timer !== null) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.tip?.remove();
        this.tip = null;
        this.current = null;
        this.linePoint = null;
    }
}
