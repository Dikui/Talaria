import { describe, expect, it } from 'vitest';
import {
    INDICATOR_COMPARE_DECIMALS,
    compareIndicatorValues,
    detectSeriesCrossing,
    evaluateIndicatorOperator,
    roundIndicatorValue9,
} from '../src/compare.js';
import { evaluateIndicatorOperatorFromStrings } from '../src/bridge.js';

describe('9-decimal indicator comparison & crossing helpers', () => {
    it('exports the TradingView-aligned 9-decimal scale constant', () => {
        expect(INDICATOR_COMPARE_DECIMALS).toBe(9);
    });

    it('rounds finite values to 9 fractional digits and eliminates IEEE-754 mantissa noise', () => {
        expect(roundIndicatorValue9(0.1 + 0.2)).toBe(0.3);
        expect(roundIndicatorValue9(50.0000000004)).toBe(50);
        expect(roundIndicatorValue9(50.0000000006)).toBe(50.000000001);
        expect(roundIndicatorValue9(49.9999999996)).toBe(50);
        expect(roundIndicatorValue9(1.2345678904)).toBe(1.23456789);
        expect(roundIndicatorValue9(1.2345678905)).toBe(1.234567891);
    });

    it('preserves symmetry for negatives and normalizes -0 to +0', () => {
        expect(roundIndicatorValue9(-0.1 - 0.2)).toBe(-0.3);
        expect(roundIndicatorValue9(-1.2345678904)).toBe(-1.23456789);
        expect(roundIndicatorValue9(-1.2345678905)).toBe(-1.234567891);
        expect(Object.is(roundIndicatorValue9(-0), 0)).toBe(true);
        expect(Object.is(roundIndicatorValue9(-1e-17), 0)).toBe(true);
    });

    it('handles large price magnitudes without overflowing MAX_SAFE_INTEGER', () => {
        expect(roundIndicatorValue9(100_000.1234567891)).toBe(100_000.123456789);
        expect(roundIndicatorValue9(10_000_000.5)).toBe(10_000_000.5);
    });

    it('returns NaN for non-finite inputs', () => {
        expect(roundIndicatorValue9(Number.NaN)).toBeNaN();
        expect(roundIndicatorValue9(Number.POSITIVE_INFINITY)).toBeNaN();
        expect(roundIndicatorValue9(Number.NEGATIVE_INFINITY)).toBeNaN();
    });

    it('compares values using 9-decimal rounding and returns null on non-finite operands', () => {
        expect(compareIndicatorValues(0.1 + 0.2, 0.3)).toBe(0);
        expect(compareIndicatorValues(100.0000000004, 100)).toBe(0);
        expect(compareIndicatorValues(100.000000001, 100)).toBe(1);
        expect(compareIndicatorValues(99.999999999, 100)).toBe(-1);
        expect(compareIndicatorValues(Number.NaN, 50)).toBeNull();
        expect(compareIndicatorValues(50, Number.NaN)).toBeNull();
        expect(compareIndicatorValues(Number.POSITIVE_INFINITY, 50)).toBeNull();
    });

    it('detects strict cross_above and cross_below', () => {
        expect(detectSeriesCrossing(99, 100, 101, 100)).toBe('cross_above');
        expect(detectSeriesCrossing(101, 100, 99, 100)).toBe('cross_below');
    });

    it('detects crossings after an exact or 9-decimal-equal touch bar', () => {
        expect(detectSeriesCrossing(50.0000000001, 50, 50.000000001, 50)).toBe('cross_above');
        expect(detectSeriesCrossing(49.9999999999, 50, 49.999999999, 50)).toBe('cross_below');
    });

    it('eliminates false crossings caused by IEEE-754 rounding noise', () => {
        expect(detectSeriesCrossing(0.1 + 0.2, 0.3, 0.3, 0.1 + 0.2)).toBeNull();
        expect(detectSeriesCrossing(50, 50.0000000002, 50.0000000002, 50)).toBeNull();
    });

    it('returns null when landing on equality, staying on one side, or encountering warmup NaN', () => {
        expect(detectSeriesCrossing(99, 100, 100, 100)).toBeNull();
        expect(detectSeriesCrossing(101, 100, 100, 100)).toBeNull();
        expect(detectSeriesCrossing(101, 100, 102, 100)).toBeNull();
        expect(detectSeriesCrossing(99, 100, 98, 100)).toBeNull();
        expect(detectSeriesCrossing(Number.NaN, 50, 51, 50)).toBeNull();
        expect(detectSeriesCrossing(49, 50, Number.NaN, 50)).toBeNull();
    });

    it('evaluates gt, gte, lt, lte, cross_above, and cross_below uniformly', () => {
        expect(evaluateIndicatorOperator('gt', 0, 0, 50.000000001, 50)).toBe(true);
        expect(evaluateIndicatorOperator('gt', 0, 0, 0.1 + 0.2, 0.3)).toBe(false);
        expect(evaluateIndicatorOperator('gte', 0, 0, 50, 50)).toBe(true);
        expect(evaluateIndicatorOperator('gte', 0, 0, 0.1 + 0.2, 0.3)).toBe(true);
        expect(evaluateIndicatorOperator('gte', 0, 0, 49.999999999, 50)).toBe(false);
        expect(evaluateIndicatorOperator('gte', 0, 0, Number.NaN, 50)).toBe(false);
        expect(evaluateIndicatorOperator('lt', 0, 0, 49.999999999, 50)).toBe(true);
        expect(evaluateIndicatorOperator('lt', 0, 0, Number.NaN, 50)).toBe(false);
        expect(evaluateIndicatorOperator('lte', 0, 0, 50, 50)).toBe(true);
        expect(evaluateIndicatorOperator('lte', 0, 0, 0.1 + 0.2, 0.3)).toBe(true);
        expect(evaluateIndicatorOperator('lte', 0, 0, 50.000000001, 50)).toBe(false);
        expect(evaluateIndicatorOperator('lte', 0, 0, Number.NaN, 50)).toBe(false);
        expect(evaluateIndicatorOperator('cross_above', 49, 50, 51, 50)).toBe(true);
        expect(evaluateIndicatorOperator('cross_below', 49, 50, 51, 50)).toBe(false);
        expect(evaluateIndicatorOperator('cross_below', 51, 50, 49, 50)).toBe(true);
    });

    it('evaluates gte and lte from strings without requiring prev operands', () => {
        expect(evaluateIndicatorOperatorFromStrings('lte', null, null, '48828.3', '48828.3')).toBe(true);
        expect(evaluateIndicatorOperatorFromStrings('lte', null, null, '48828.2', '48828.3')).toBe(true);
        expect(evaluateIndicatorOperatorFromStrings('lte', null, null, '48828.4', '48828.3')).toBe(false);
        expect(evaluateIndicatorOperatorFromStrings('lte', null, null, null, '48828.3')).toBe(false);
        expect(evaluateIndicatorOperatorFromStrings('gte', null, null, '48828.3', '48828.3')).toBe(true);
        expect(evaluateIndicatorOperatorFromStrings('gte', null, null, '48828.4', '48828.3')).toBe(true);
        expect(evaluateIndicatorOperatorFromStrings('gte', null, null, '48828.2', '48828.3')).toBe(false);
    });
});
