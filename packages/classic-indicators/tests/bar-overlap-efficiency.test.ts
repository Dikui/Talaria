import { describe, expect, it } from 'vitest';
import { classicSpecs, evaluateClassicSpecFromStrings, type OHLCV, type StringBarInput } from '../src/index.js';

function makeTrendingBars(count: number): OHLCV[] {
    const start = 1_700_000_000_000;
    const bars: OHLCV[] = [];
    for (let i = 0; i < count; i++) {
        const open = 100 + i * 5;
        const close = open + 4.8;
        bars.push({
            time: start + i * 60_000,
            open,
            high: close + 0.2,
            low: open - 0.1,
            close,
            volume: 1_000,
        });
    }
    return bars;
}

function makeBarbedWireBars(count: number): OHLCV[] {
    const start = 1_700_000_000_000;
    const bars: OHLCV[] = [];
    for (let i = 0; i < count; i++) {
        const up = i % 2 === 0;
        const open = up ? 100.2 : 101.8;
        const close = up ? 101.8 : 100.2;
        bars.push({
            time: start + i * 60_000,
            open,
            high: 105,
            low: 97,
            close,
            volume: 1_000,
        });
    }
    return bars;
}

describe('bar-overlap-efficiency classic indicator', () => {
    const spec = classicSpecs.find((s) => s.type === 'bar-overlap-efficiency');

    it('is registered as a subpane study in classicSpecs', () => {
        expect(spec).toBeDefined();
        expect(spec!.overlay).toBe(false);
    });

    it('distinguishes clean trend pushes from overlapping barbed-wire chop', () => {
        const trendOut = spec!.compute(makeTrendingBars(20), { length: 10, barbedWireLevel: 0.75, trendLevel: 0.4 });
        const trendOverlap = trendOut.plots.find((p) => p.key === 'overlap')!.values;
        const trendEff = trendOut.plots.find((p) => p.key === 'efficiency')!.values;

        expect(trendOverlap[9]).toBeNaN();
        expect(trendOverlap[19]!).toBeLessThan(0.4);
        expect(trendEff[19]!).toBeGreaterThan(0.8);

        const chopOut = spec!.compute(makeBarbedWireBars(20), { length: 10, barbedWireLevel: 0.75, trendLevel: 0.4 });
        const chopOverlapPlot = chopOut.plots.find((p) => p.key === 'overlap')!;
        const chopEffPlot = chopOut.plots.find((p) => p.key === 'efficiency')!;

        expect(chopOverlapPlot.values[19]!).toBeGreaterThanOrEqual(0.75);
        expect(chopEffPlot.values[19]!).toBeLessThan(0.25);
        expect(chopOverlapPlot.colors?.[19]).toBe('#f23645');
        expect(chopOut.levels?.map((l) => l.key)).toEqual(['barbedWire', 'trend']);
    });

    it('handles zero-range bars, short sequences, and string bridge evaluation safely', () => {
        expect(spec!.compute([], { length: 10 }).plots[0]!.values).toEqual([]);

        const flatBars: OHLCV[] = Array.from({ length: 15 }, (_, i) => ({
            time: 1_700_000_000_000 + i * 60_000,
            open: 100,
            high: 100,
            low: 100,
            close: 100,
        }));
        const flatOut = spec!.compute(flatBars, { length: 10 });
        expect(flatOut.plots[0]!.values[14]).toBe(1);
        expect(flatOut.plots[1]!.values[14]).toBe(0);

        const stringBars: StringBarInput[] = makeBarbedWireBars(16).map((b) => ({
            time: b.time,
            open: String(b.open),
            high: String(b.high),
            low: String(b.low),
            close: String(b.close),
            volume: String(b.volume),
        }));
        const bridged = evaluateClassicSpecFromStrings(spec!, stringBars, { length: 10 });
        expect(bridged.plots.map((p) => p.key)).toEqual(['overlap', 'efficiency']);
        expect(Number(bridged.plots[0]!.values[15])).toBeGreaterThanOrEqual(0.75);
    });
});
