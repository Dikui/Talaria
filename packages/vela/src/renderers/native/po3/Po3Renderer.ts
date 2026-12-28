import type { Po3LayerData } from '../../../core/native-indicators/po3/Po3Indicator';
import type { VelaTheme } from '../../../core/options';
import type { CoordinateSystem, PriceScale, PaneBounds } from '../core/CoordinateSystem';
import { beginPlotFrame } from '../core/plotDirection';
import { paintPo3 } from './paintPo3';

export interface Po3RenderArgs {
    /** Layer payload pushed by the PO3 native indicator (null ⇒ layer off). */
    data: Po3LayerData | null;
    /** The indicator is mounted and not hidden. */
    visible: boolean;
    coords: CoordinateSystem;
    /** Read-only reference to the price pane scale (PO3 never alters autoscale). */
    scale: PriceScale;
    bounds: PaneBounds;
    theme: VelaTheme;
    /** Horizontal width reserved on the right edge by a visible VPVR overlay (media px). */
    vpvrReserveWidth?: number;
}

/**
 * The PO3 higher-timeframe candles layer: its own canvas2d surface painted above the main
 * candles (and shifted left of VPVR when both are visible). Uses the price scale read-only
 * so it never distorts the main chart's vertical autoscale.
 */
export class Po3Renderer {
    private canvas: HTMLCanvasElement | null = null;
    private ctx: CanvasRenderingContext2D | null = null;

    mount(canvas: HTMLCanvasElement): void {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
    }

    destroy(): void {
        this.canvas = null;
        this.ctx = null;
    }

    render(args: Po3RenderArgs): void {
        const ctx = this.ctx;
        const canvas = this.canvas;
        if (!ctx || !canvas) return;
        const { data, visible, coords, scale, bounds, theme, vpvrReserveWidth = 0 } = args;

        const dpr = coords.dpr;
        beginPlotFrame(ctx, dpr);
        ctx.clearRect(0, 0, canvas.width / dpr, canvas.height / dpr);
        if (!data || !visible || data.candles.length === 0 || bounds.height <= 0) return;

        const lastBarRightX = coords.barCount > 0
            ? coords.logicalToX(coords.barCount - 1) + Math.max(0.5, coords.bodySpacing() / 2)
            : undefined;

        ctx.save();
        ctx.beginPath();
        ctx.rect(0, bounds.top, coords.width, bounds.height);
        ctx.clip();
        paintPo3(
            ctx,
            data,
            {
                plotWidth: coords.width,
                paneTop: bounds.top,
                paneHeight: bounds.height,
                vpvrReserveWidth,
                lastBarRightX,
                yOf: (p) => coords.priceToY(p, scale, bounds),
            },
            {
                upColor: theme.upColor,
                downColor: theme.downColor,
                textColor: theme.textColor,
                fontFamily: theme.fontFamily,
            },
        );
        ctx.restore();
    }
}
