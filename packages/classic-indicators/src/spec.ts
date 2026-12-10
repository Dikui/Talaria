import type {
    ClassicPolyline,
    FillGradientStop,
    InputValue,
    LineLikeKind,
    LineStyle,
    LocalizableInput,
    MarkerPoint,
    MessageLike,
    OHLCV,
    SeriesDisplay,
} from './types.js';

/** One plotted value series; `values` align to bars by index, NaN = whitespace. */
export interface ClassicPlot {
    /** Stable identity of the plot within the indicator (drives the series id). */
    key: string;
    /** The plot's name. Its English text is the series' identity (its id, its output
     *  key); a message shows translated wherever the chart names the plot. */
    title: MessageLike;
    /** Shown instead of {@link title} where the chart names the plot, for a plot whose
     *  shown name differs from its English identity. */
    displayTitle?: MessageLike;
    /** Series kind; default `'line'`. */
    kind?: LineLikeKind;
    values: readonly number[];
    color: string;
    width?: number;
    lineStyle?: LineStyle;
    /** Baseline for histogram/area kinds. */
    base?: number;
    /** Per-bar color override, aligned to bars by index. */
    colors?: ReadonlyArray<string | null>;
    /** Horizontal shift in bars: positive projects forward past the last bar into right
     *  whitespace; negative pulls backward onto earlier bars (leaving trailing gaps). */
    offset?: number;
    /** Render on the price pane even when the indicator owns a study pane. */
    overlay?: boolean;
    /**
     * Per-surface visibility. A plot shown nowhere still anchors a {@link ClassicBand} —
     * that is how a zone shaded against a constant (an overbought level, the 0/100 rails)
     * is expressed without a line in the pane or a row in the legend.
     */
    display?: SeriesDisplay;
}

/** A soft band filled between two plots (referenced by plot key). */
export interface ClassicBand {
    key: string;
    from: string;
    to: string;
    color: string;
    /** Per-bar solid color, aligned to bars by index; overrides {@link color} where set. */
    colors?: ReadonlyArray<string | null>;
    /** Per-bar vertical gradient (a two-tone wash across the band), aligned by index. */
    gradient?: ReadonlyArray<FillGradientStop | null>;
}

/** A fixed horizontal level on the indicator's pane. */
export interface ClassicLevel {
    key: string;
    price: number;
    color?: string;
    lineStyle?: LineStyle;
    title?: MessageLike;
}

/** What one compute pass yields. */
export interface ClassicOutput {
    plots: ClassicPlot[];
    bands?: ClassicBand[];
    levels?: ClassicLevel[];
    markers?: MarkerPoint[];
    /** Free-form paths (e.g. a zigzag's pivot-to-pivot legs). */
    polylines?: ClassicPolyline[];
}

/** One input of a catalog entry: an input schema whose title and tooltip may be messages. */
export type ClassicInput = LocalizableInput;

/** A catalog entry: metadata + input schema + the pure compute. */
export interface ClassicIndicatorSpec {
    type: string;
    title: MessageLike;
    shortTitle?: MessageLike;
    /** true = draws over the price candles; false = its own pane below. */
    overlay: boolean;
    inputs: ClassicInput[];
    /**
     * Secondary symbols required for the current inputs (beyond the chart's own bars).
     * When non-empty, the adapter fetches and live-subscribes each symbol on the chart's
     * timeframe and passes the raw external bar arrays in `compute`'s third argument.
     */
    externalSymbols?(inputs: Record<string, InputValue>): readonly string[];
    compute(
        bars: readonly OHLCV[],
        inputs: Record<string, InputValue>,
        external?: ReadonlyMap<string, readonly OHLCV[]>,
    ): ClassicOutput;
}

export function num(inputs: Record<string, InputValue>, key: string, fallback: number): number {
    const v = inputs[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function str(inputs: Record<string, InputValue>, key: string, fallback: string): string {
    const v = inputs[key];
    return typeof v === 'string' && v !== '' ? v : fallback;
}

export function bool(inputs: Record<string, InputValue>, key: string, fallback: boolean): boolean {
    const v = inputs[key];
    return typeof v === 'boolean' ? v : fallback;
}
