import { evaluateIndicatorOperator, type IndicatorConditionOperator } from './compare.js';
import type { ClassicIndicatorSpec, ClassicPlot } from './spec.js';
import type { InputValue, MessageLike, OHLCV } from './types.js';

/**
 * Pure string-typed OHLCV <-> numeric IEEE-754 bridge for zero-float callers
 * (such as `@talaria/core`) per ADR-0011 tiered precision boundaries.
 */
export interface StringBarInput {
    readonly time: number;
    readonly open: string;
    readonly high: string;
    readonly low: string;
    readonly close: string;
    readonly volume?: string;
}

export interface ClassicParamDescriptor {
    readonly key: string;
    readonly label: string;
    readonly description?: string;
    readonly kind: 'integer' | 'decimal' | 'boolean' | 'enum' | 'string';
    readonly defaultValue: number | string | boolean;
    readonly minInt?: number;
    readonly maxInt?: number;
    readonly minDec?: string;
    readonly maxDec?: string;
    readonly options?: readonly string[];
}

export interface ClassicSeriesSchemaEntry {
    readonly label: string;
    readonly pane: 'price' | 'subpane';
    readonly style?: 'line' | 'histogram';
}

export interface ClassicStringPlot {
    readonly key: string;
    readonly title: string;
    readonly pane: 'price' | 'subpane';
    readonly style?: 'line' | 'histogram';
    readonly values: ReadonlyArray<string | null>;
}

export interface ClassicStringPolylinePoint {
    readonly xloc: 'bar_index' | 'bar_time';
    readonly x: number;
    readonly price: string;
}

export interface ClassicStringPolyline {
    readonly key: string;
    readonly points: readonly ClassicStringPolylinePoint[];
}

export interface ClassicStringMarker {
    readonly time: number;
    readonly position: 'aboveBar' | 'belowBar' | 'inBar';
    readonly shape: string;
    readonly text?: string;
}

export interface ClassicStringEvaluationResult {
    readonly plots: readonly ClassicStringPlot[];
    readonly seriesSchema: Readonly<Record<string, ClassicSeriesSchemaEntry>>;
    readonly polylines: readonly ClassicStringPolyline[];
    readonly markers: readonly ClassicStringMarker[];
}

/**
 * Converts a finite IEEE-754 number to a plain base-10 decimal string (no scientific
 * notation, no `-0`, no trailing fractional zeros). Returns `null` for `NaN`/`Infinity`.
 */
export function numberToPlainDecimalString(value: number): string | null {
    if (!Number.isFinite(value)) return null;
    if (value === 0) return '0';
    const raw = String(value);
    const expIdx = raw.search(/[eE]/);
    if (expIdx === -1) {
        return raw;
    }
    const negative = raw.startsWith('-');
    const mantissa = negative ? raw.slice(1, expIdx) : raw.slice(0, expIdx);
    const exponent = Number(raw.slice(expIdx + 1));
    const dotIdx = mantissa.indexOf('.');
    const digits = dotIdx === -1 ? mantissa : mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1);
    const fracLen = dotIdx === -1 ? 0 : mantissa.length - dotIdx - 1;
    const decimalPos = digits.length - fracLen + exponent;
    let result: string;
    if (decimalPos <= 0) {
        result = `0.${'0'.repeat(-decimalPos)}${digits}`;
    } else if (decimalPos >= digits.length) {
        result = `${digits}${'0'.repeat(decimalPos - digits.length)}`;
    } else {
        result = `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
    }
    if (result.includes('.')) {
        result = result.replace(/\.?0+$/, '');
    }
    return negative ? `-${result}` : result;
}

/** Resolves a `MessageLike` descriptor to its plain English default string. */
export function resolveClassicMessageText(msgLike: MessageLike): string {
    if (typeof msgLike === 'string') return msgLike;
    let text = msgLike.defaultMessage;
    if (msgLike.values) {
        for (const [k, v] of Object.entries(msgLike.values)) {
            const replacement =
                typeof v === 'object' && v !== null ? resolveClassicMessageText(v) : String(v);
            text = text.replace(new RegExp(`\\{${k}(?:,[^}]*)?\\}`, 'g'), replacement);
        }
    }
    return text;
}

function isFillOnlyAnchorPlot(plot: ClassicPlot): boolean {
    return (
        plot.display?.pane === false &&
        plot.display?.legend === false &&
        plot.display?.dataWindow === false
    );
}

function hasNegativeOffset(plot: ClassicPlot): boolean {
    return plot.offset !== undefined && Math.trunc(plot.offset) < 0;
}

function assertSingleSymbolSupported(
    spec: ClassicIndicatorSpec,
    inputs: Record<string, InputValue>,
): void {
    if (spec.type === 'ichimoku-cloud') {
        const sym = typeof inputs.symbol === 'string' ? inputs.symbol.trim() : '';
        if (sym.length > 0) {
            throw new Error(
                `Classic indicator '${spec.type}' does not support external symbol '${sym}' in the single-symbol backend bridge`,
            );
        }
    }
}

const OFFSET_INT_KEY_PATTERN = /(?:^offset|Offset)$/;

const OPTIONAL_PLOT_SCHEMA_OVERRIDES: Readonly<Record<string, Readonly<Record<string, InputValue>>>> = {
    vwap: { band1: true, band2: true, band3: true },
    'pivot-points': { kind: 'Camarilla' },
    '52-week-high-low': { showAllTime: true },
    'on-balance-volume': { smoothing: true },
    'price-volume-trend': { showSignal: true },
    'ulcer-index': { showDrawdown: true },
    'moving-average': { showMa2: true },
};

function toSeriesEntry(spec: ClassicIndicatorSpec, plot: ClassicPlot): ClassicSeriesSchemaEntry {
    const label = resolveClassicMessageText(plot.displayTitle ?? plot.title);
    const pane: 'price' | 'subpane' = (plot.overlay ?? spec.overlay) ? 'price' : 'subpane';
    const style: 'line' | 'histogram' =
        plot.kind === 'histogram' || plot.kind === 'columns' ? 'histogram' : 'line';
    return { label, pane, style };
}

/** Converts plugin-style params (including DecimalStr floats) into classic `InputValue`s. */
export function toClassicInputValues(
    spec: ClassicIndicatorSpec,
    params: Readonly<Record<string, unknown>> = {},
): Record<string, InputValue> {
    const resolved: Record<string, InputValue> = {};
    for (const inp of spec.inputs) {
        if (spec.type === 'detrended-price-oscillator' && inp.key === 'centered') {
            resolved[inp.key] = false;
            continue;
        }
        const raw = params[inp.key] === undefined ? inp.defval : params[inp.key];
        if (inp.type === 'int') {
            const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
            const intVal = Number.isFinite(n) ? Math.trunc(n) : (inp.defval as number);
            resolved[inp.key] = OFFSET_INT_KEY_PATTERN.test(inp.key) ? Math.max(0, intVal) : intVal;
        } else if (inp.type === 'float' || inp.type === 'price') {
            const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
            resolved[inp.key] = Number.isFinite(n) ? n : (inp.defval as number);
        } else if (inp.type === 'bool') {
            resolved[inp.key] = Boolean(raw);
        } else {
            resolved[inp.key] = typeof raw === 'string' ? raw : String(raw);
        }
    }
    return resolved;
}

/** Describes all inputs of a `ClassicIndicatorSpec` using precision-safe string defaults for decimals. */
export function describeClassicInputs(spec: ClassicIndicatorSpec): readonly ClassicParamDescriptor[] {
    return spec.inputs.map((inp): ClassicParamDescriptor => {
        const label = resolveClassicMessageText(inp.title);
        const description = inp.tooltip !== undefined ? resolveClassicMessageText(inp.tooltip) : undefined;
        if (inp.type === 'int') {
            return {
                key: inp.key,
                label,
                ...(description ? { description } : {}),
                kind: 'integer',
                defaultValue: Math.trunc(Number(inp.defval)),
                ...(inp.min !== undefined ? { minInt: Math.trunc(inp.min) } : {}),
                ...(inp.max !== undefined ? { maxInt: Math.trunc(inp.max) } : {}),
            };
        }
        if (inp.type === 'float' || inp.type === 'price') {
            const defDec = numberToPlainDecimalString(Number(inp.defval)) ?? '0';
            const minDec = inp.min !== undefined ? numberToPlainDecimalString(inp.min) : null;
            const maxDec = inp.max !== undefined ? numberToPlainDecimalString(inp.max) : null;
            return {
                key: inp.key,
                label,
                ...(description ? { description } : {}),
                kind: 'decimal',
                defaultValue: defDec,
                ...(minDec !== null ? { minDec } : {}),
                ...(maxDec !== null ? { maxDec } : {}),
            };
        }
        if (inp.type === 'bool') {
            return {
                key: inp.key,
                label,
                ...(description ? { description } : {}),
                kind: 'boolean',
                defaultValue: Boolean(inp.defval),
            };
        }
        if (inp.options && inp.options.length > 0) {
            return {
                key: inp.key,
                label,
                ...(description ? { description } : {}),
                kind: 'enum',
                defaultValue: String(inp.defval),
                options: [...inp.options],
            };
        }
        return {
            key: inp.key,
            label,
            ...(description ? { description } : {}),
            kind: 'string',
            defaultValue: String(inp.defval),
        };
    });
}

/** Computes the static/parameterized series render schema for a `ClassicIndicatorSpec`. */
export function describeClassicSeriesSchema(
    spec: ClassicIndicatorSpec,
    params: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, ClassicSeriesSchemaEntry>> {
    const resolved = toClassicInputValues(spec, params);
    assertSingleSymbolSupported(spec, resolved);
    const out = spec.compute([], resolved);
    const schema: Record<string, ClassicSeriesSchemaEntry> = {};
    for (const plot of out.plots) {
        if (isFillOnlyAnchorPlot(plot) || hasNegativeOffset(plot)) continue;
        schema[plot.key] = toSeriesEntry(spec, plot);
    }
    const optionalOverrides = OPTIONAL_PLOT_SCHEMA_OVERRIDES[spec.type];
    if (optionalOverrides) {
        const expanded = spec.compute([], { ...resolved, ...optionalOverrides });
        for (const plot of expanded.plots) {
            if (plot.key in schema || isFillOnlyAnchorPlot(plot) || hasNegativeOffset(plot)) continue;
            schema[plot.key] = toSeriesEntry(spec, plot);
        }
    }
    return schema;
}

/** Evaluates a `ClassicIndicatorSpec` over string-typed OHLCV bars and returns plain decimal strings. */
export function evaluateClassicSpecFromStrings(
    spec: ClassicIndicatorSpec,
    bars: readonly StringBarInput[],
    params: Readonly<Record<string, unknown>> = {},
): ClassicStringEvaluationResult {
    const resolved = toClassicInputValues(spec, params);
    assertSingleSymbolSupported(spec, resolved);
    const ohlcv: OHLCV[] = bars.map((b) => ({
        time: b.time,
        open: Number(b.open),
        high: Number(b.high),
        low: Number(b.low),
        close: Number(b.close),
        ...(b.volume !== undefined ? { volume: Number(b.volume) } : {}),
    }));

    const out = spec.compute(ohlcv, resolved);
    const seriesSchema: Record<string, ClassicSeriesSchemaEntry> = {};
    const plots: ClassicStringPlot[] = [];

    for (const plot of out.plots) {
        if (isFillOnlyAnchorPlot(plot) || hasNegativeOffset(plot)) continue;
        const entry = toSeriesEntry(spec, plot);
        seriesSchema[plot.key] = entry;
        const shift = Math.trunc(plot.offset ?? 0);
        const aligned: Array<string | null> = new Array<string | null>(bars.length);
        for (let i = 0; i < bars.length; i += 1) {
            const srcIdx = i - shift;
            if (srcIdx < 0 || srcIdx >= plot.values.length) {
                aligned[i] = null;
            } else {
                aligned[i] = numberToPlainDecimalString(plot.values[srcIdx]!);
            }
        }
        plots.push({
            key: plot.key,
            title: entry.label,
            pane: entry.pane,
            style: entry.style,
            values: aligned,
        });
    }

    const polylines: ClassicStringPolyline[] = [];
    for (const poly of out.polylines ?? []) {
        const points: ClassicStringPolylinePoint[] = [];
        for (const pt of poly.points) {
            const price = numberToPlainDecimalString(pt.price);
            if (price !== null) {
                points.push({ xloc: pt.xloc, x: pt.x, price });
            }
        }
        if (points.length >= 2) {
            polylines.push({ key: poly.key, points });
        }
    }

    const markers: ClassicStringMarker[] = (out.markers ?? []).map((m) => ({
        time: m.time,
        position: m.position,
        shape: m.shape,
        ...(m.text !== undefined ? { text: m.text } : {}),
    }));

    return {
        plots,
        seriesSchema,
        polylines,
        markers,
    };
}

/**
 * Evaluates a generic indicator alert operator (`cross_above`, `cross_below`, `gt`, `gte`, `lt`, `lte`)
 * from decimal-string operands using standardized 9-decimal comparison rounding.
 * Safely returns `false` when any required `prev` or `curr` value is null/empty/non-finite.
 */
export function evaluateIndicatorOperatorFromStrings(
    op: IndicatorConditionOperator,
    prevLhs: string | null | undefined,
    prevRhs: string | null | undefined,
    currLhs: string | null | undefined,
    currRhs: string | null | undefined,
): boolean {
    if (currLhs == null || currRhs == null) return false;
    if (currLhs.trim() === '' || currRhs.trim() === '') return false;
    const cL = Number(currLhs);
    const cR = Number(currRhs);
    if (!Number.isFinite(cL) || !Number.isFinite(cR)) return false;

    if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
        return evaluateIndicatorOperator(op, 0, 0, cL, cR);
    }

    if (prevLhs == null || prevRhs == null) return false;
    if (prevLhs.trim() === '' || prevRhs.trim() === '') return false;
    const pL = Number(prevLhs);
    const pR = Number(prevRhs);
    if (!Number.isFinite(pL) || !Number.isFinite(pR)) return false;

    return evaluateIndicatorOperator(op, pL, pR, cL, cR);
}
