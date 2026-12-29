import { describe, expect, it } from 'vitest';
import {
    classicSpecs,
    describeClassicSeriesSchema,
    evaluateClassicSpecFromStrings,
    toClassicInputValues,
    type ClassicIndicatorSpec,
    type StringBarInput,
} from '../src/index.js';

function getSpec(type: string): ClassicIndicatorSpec {
    const spec = classicSpecs.find((s) => s.type === type);
    if (!spec) {
        throw new Error(`Missing classic spec: ${type}`);
    }
    return spec;
}

function makeStringBars(count: number): StringBarInput[] {
    const start = 1_700_000_000_000;
    const bars: StringBarInput[] = [];
    for (let i = 0; i < count; i += 1) {
        const close = 100 + Math.sin(i / 4) * 5 + i * 0.25;
        const open = close - Math.cos(i / 3) * 0.8;
        bars.push({
            time: start + i * 3_600_000,
            open: open.toFixed(4),
            high: (Math.max(open, close) + 1.5).toFixed(4),
            low: (Math.min(open, close) - 1.4).toFixed(4),
            close: close.toFixed(4),
            volume: (1000 + i * 25).toFixed(2),
        });
    }
    return bars;
}

describe('@talaria/classic-indicators backend bridge invariants', () => {
    it('omits negative-offset lagging plot in backend bridge while keeping canvas compute intact', () => {
        const ichimoku = getSpec('ichimoku-cloud');
        const bars = makeStringBars(100);

        const schema = describeClassicSeriesSchema(ichimoku);
        expect(schema.lagging).toBeUndefined();
        expect(schema.conversion).toBeDefined();
        expect(schema.base).toBeDefined();
        expect(schema.spanA).toBeDefined();
        expect(schema.spanB).toBeDefined();

        const evaluated = evaluateClassicSpecFromStrings(ichimoku, bars);
        const plotKeys = evaluated.plots.map((p) => p.key);
        expect(plotKeys).not.toContain('lagging');
        expect(plotKeys).toContain('conversion');
        expect(plotKeys).toContain('base');
        expect(plotKeys).toContain('spanA');
        expect(plotKeys).toContain('spanB');

        // Canvas compute() must keep emitting the lagging span with negative offset (-25).
        const ohlcv = bars.map((b) => ({
            time: b.time,
            open: Number(b.open),
            high: Number(b.high),
            low: Number(b.low),
            close: Number(b.close),
            volume: Number(b.volume),
        }));
        const rawOut = ichimoku.compute(ohlcv, toClassicInputValues(ichimoku));
        const lagging = rawOut.plots.find((p) => p.key === 'lagging');
        expect(lagging).toBeDefined();
        expect(lagging?.offset).toBe(-25);
    });

    it('clamps negative offset inputs to >= 0 and forces centered=false on DPO for future-append invariance', () => {
        const barsFull = makeStringBars(90);
        const barsPrefix = barsFull.slice(0, 60);

        for (const [specType, params, plotKey] of [
            ['sma', { length: 10, offset: -12 }, 'sma'],
            ['ema', { length: 10, offset: -8 }, 'ema'],
            ['moving-average', { length: 10, offset: -5 }, 'ma'],
            ['moving-average-channel', { upperLength: 10, lowerLength: 10, upperOffset: -6, lowerOffset: -4 }, 'upper'],
            ['detrended-price-oscillator', { length: 14, centered: true }, 'dpo'],
        ] as const) {
            const spec = getSpec(specType);
            const resolved = toClassicInputValues(spec, params);
            if (specType === 'detrended-price-oscillator') {
                expect(resolved.centered).toBe(false);
            } else if (specType === 'moving-average-channel') {
                expect(resolved.upperOffset).toBe(0);
                expect(resolved.lowerOffset).toBe(0);
            } else {
                expect(resolved.offset).toBe(0);
            }

            const prefEval = evaluateClassicSpecFromStrings(spec, barsPrefix, params);
            const fullEval = evaluateClassicSpecFromStrings(spec, barsFull, params);
            const prefValues = prefEval.plots.find((p) => p.key === plotKey)!.values;
            const fullValues = fullEval.plots.find((p) => p.key === plotKey)!.values;
            expect(fullValues.slice(0, barsPrefix.length), specType).toEqual(prefValues);
        }
    });

    it('rejects non-empty external symbol on ichimoku-cloud in the single-symbol backend bridge', () => {
        const ichimoku = getSpec('ichimoku-cloud');
        const bars = makeStringBars(60);

        expect(() =>
            evaluateClassicSpecFromStrings(ichimoku, bars, { symbol: 'ETHUSDT' }),
        ).toThrow(/ichimoku-cloud.*ETHUSDT/);
        expect(() =>
            describeClassicSeriesSchema(ichimoku, { symbol: ' ETHUSDT ' }),
        ).toThrow(/ichimoku-cloud.*ETHUSDT/);

        // Blank/whitespace symbol stays allowed on the chart symbol.
        expect(() =>
            evaluateClassicSpecFromStrings(ichimoku, bars, { symbol: '   ' }),
        ).not.toThrow();
    });

    it('exposes toggle-controlled optional plot keys in describeClassicSeriesSchema', () => {
        expect(Object.keys(describeClassicSeriesSchema(getSpec('vwap')))).toEqual(
            expect.arrayContaining(['vwap', 'up0', 'down0', 'up1', 'down1', 'up2', 'down2']),
        );
        expect(Object.keys(describeClassicSeriesSchema(getSpec('pivot-points')))).toEqual(
            expect.arrayContaining(['p', 'r1', 's1', 'r2', 's2', 'r3', 's3', 'r4', 's4']),
        );
        expect(Object.keys(describeClassicSeriesSchema(getSpec('52-week-high-low')))).toEqual(
            expect.arrayContaining(['high', 'low', 'ath', 'atl']),
        );
        expect(Object.keys(describeClassicSeriesSchema(getSpec('on-balance-volume')))).toEqual(
            expect.arrayContaining(['obv', 'ma']),
        );
        expect(Object.keys(describeClassicSeriesSchema(getSpec('price-volume-trend')))).toEqual(
            expect.arrayContaining(['pvt', 'signal']),
        );
        const ulcerSchema = describeClassicSeriesSchema(getSpec('ulcer-index'));
        expect(Object.keys(ulcerSchema)).toEqual(expect.arrayContaining(['ui', 'dd']));
        expect(ulcerSchema.zeroAnchor).toBeUndefined();
        expect(Object.keys(describeClassicSeriesSchema(getSpec('moving-average')))).toEqual(
            expect.arrayContaining(['ma', 'ma2']),
        );
    });
});
