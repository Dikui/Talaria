import { describe, expect, it } from 'vitest';
import { classicSpecs, type OHLCV } from '../src/index.js';

function makeSeries(closes: readonly number[]): OHLCV[] {
    const start = 1_700_000_000_000;
    return closes.map((close, i) => ({
        time: start + i * 60_000,
        open: close,
        high: close + 1,
        low: close - 1,
        close,
        volume: 1000,
    }));
}

describe('disparity-index classic indicator', () => {
    const spec = classicSpecs.find((s) => s.type === 'disparity-index');

    it('is registered in classicSpecs', () => {
        expect(spec).toBeDefined();
        expect(spec!.overlay).toBe(false);
    });

    it('computes exact Disparity and Divergence values with +100% equivalence', () => {
        const bars = makeSeries([100, 100, 100, 110, 90]);
        const disp = spec!.compute(bars, { length: 3, maType: 'SMA', source: 'Close', mode: 'Disparity', bandMode: 'Fixed', fixedOverbought: 15, fixedOversold: -15 });
        const div = spec!.compute(bars, { length: 3, maType: 'SMA', source: 'Close', mode: 'Divergence', bandMode: 'Fixed', fixedOverbought: 15, fixedOversold: -15 });

        const dispVals = disp.plots.find((p) => p.key === 'disparity')!.values;
        const divVals = div.plots.find((p) => p.key === 'disparity')!.values;
        expect(dispVals.length).toBe(bars.length);
        expect(dispVals[0]).toBeNaN();
        expect(dispVals[1]).toBeNaN();
        // Bar 2: close=100, SMA(3)=100 -> 0%
        expect(dispVals[2]).toBeCloseTo(0, 10);
        expect(divVals[2]).toBeCloseTo(100, 10);
        // Bar 3: close=110, SMA(3)=103.333333... -> (110 - 103.333333) / 103.333333 * 100
        const expectedDisp3 = ((110 - 310 / 3) / (310 / 3)) * 100;
        expect(dispVals[3]).toBeCloseTo(expectedDisp3, 10);
        expect(divVals[3]).toBeCloseTo(expectedDisp3 + 100, 10);

        expect(disp.levels?.[0]?.price).toBe(0);
        expect(div.levels?.[0]?.price).toBe(100);
        expect(div.plots.find((p) => p.key === 'upperBand')!.values[4]).toBe(115);
        expect(div.plots.find((p) => p.key === 'lowerBand')!.values[4]).toBe(85);
    });

    it('computes rolling percentile confidence bands without crashing on short or zero-MA inputs', () => {
        const closes = Array.from({ length: 45 }, (_, i) => 100 + Math.sin(i / 2) * 10);
        const bars = makeSeries(closes);
        const out = spec!.compute(bars, {
            length: 5,
            maType: 'EMA',
            source: 'Close',
            mode: 'Disparity',
            bandMode: 'Percentile',
            bandWindow: 25,
            upperPercentile: 95,
            lowerPercentile: 5,
        });

        const upper = out.plots.find((p) => p.key === 'upperBand')!.values;
        const lower = out.plots.find((p) => p.key === 'lowerBand')!.values;
        expect(upper.length).toBe(45);
        expect(upper[0]).toBeNaN();
        expect(Number.isFinite(upper[44])).toBe(true);
        expect(Number.isFinite(lower[44])).toBe(true);
        expect(upper[44]!).toBeGreaterThan(lower[44]!);

        const zeroBars = makeSeries([0, 0, 0, 0]);
        const zeroOut = spec!.compute(zeroBars, { length: 2, bandMode: 'Percentile' });
        expect(zeroOut.plots[0]!.values.every((v) => Number.isNaN(v))).toBe(true);
    });
});
