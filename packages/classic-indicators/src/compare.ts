/**
 * Standardized 9-decimal comparison and crossing helpers for statistical indicator
 * series (aligned with TradingView Pine Script comparison precision).
 *
 * Eliminates IEEE-754 mantissa noise (e.g. 0.1 + 0.2 vs 0.3) without forcing
 * high-frequency OHLCV math into heap-allocated arbitrary-precision decimals.
 */

export const INDICATOR_COMPARE_DECIMALS = 9;
const INDICATOR_SCALE = 1e9;
const SAFE_DIRECT_SCALE_LIMIT = 9_000_000;

export type IndicatorComparison = -1 | 0 | 1;
export type CrossingDirection = 'cross_above' | 'cross_below';
export type IndicatorConditionOperator = CrossingDirection | 'gt' | 'gte' | 'lt' | 'lte';

/**
 * Round a finite number to 9 fractional digits, normalizing `-0` to `0`.
 * Returns `NaN` for non-finite inputs (`NaN`, `Infinity`, `-Infinity`).
 */
export function roundIndicatorValue9(value: number): number {
    if (!Number.isFinite(value)) return Number.NaN;
    if (value === 0) return 0;
    const abs = Math.abs(value);
    const sign = value < 0 ? -1 : 1;
    if (abs <= SAFE_DIRECT_SCALE_LIMIT) {
        const rounded = (Math.round(abs * INDICATOR_SCALE) / INDICATOR_SCALE) * sign;
        return rounded === 0 ? 0 : rounded;
    }
    // Beyond ~9e6, `abs * 1e9` exceeds MAX_SAFE_INTEGER; split integer and fraction.
    const intPart = Math.trunc(value);
    const fracPart = value - intPart;
    const roundedFrac = Math.round(Math.abs(fracPart) * INDICATOR_SCALE) / INDICATOR_SCALE;
    const result = value < 0 ? intPart - roundedFrac : intPart + roundedFrac;
    return result === 0 ? 0 : result;
}

/**
 * Compare two indicator values after 9-decimal rounding.
 * Returns `-1` (`lhs < rhs`), `0` (`lhs === rhs` within 9 decimals), `1` (`lhs > rhs`),
 * or `null` when either operand is non-finite (warmup / whitespace gap).
 */
export function compareIndicatorValues(lhs: number, rhs: number): IndicatorComparison | null {
    const a = roundIndicatorValue9(lhs);
    const b = roundIndicatorValue9(rhs);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
}

/**
 * Detect whether `lhs` crossed `rhs` between `prev` and `curr` closed bars using
 * 9-decimal comparison rounding:
 * - `'cross_above'`: `prevLhs <= prevRhs` and `currLhs > currRhs`
 * - `'cross_below'`: `prevLhs >= prevRhs` and `currLhs < currRhs`
 * - `null`: no crossing, or any operand is non-finite.
 */
export function detectSeriesCrossing(
    prevLhs: number,
    prevRhs: number,
    currLhs: number,
    currRhs: number,
): CrossingDirection | null {
    const prevCmp = compareIndicatorValues(prevLhs, prevRhs);
    const currCmp = compareIndicatorValues(currLhs, currRhs);
    if (prevCmp === null || currCmp === null) return null;
    if (prevCmp <= 0 && currCmp > 0) return 'cross_above';
    if (prevCmp >= 0 && currCmp < 0) return 'cross_below';
    return null;
}

/**
 * Evaluate a generic indicator alert operator (`cross_above`, `cross_below`, `gt`, `gte`, `lt`, `lte`)
 * using 9-decimal comparison rounding. Non-finite operands safely return `false`.
 */
export function evaluateIndicatorOperator(
    op: IndicatorConditionOperator,
    prevLhs: number,
    prevRhs: number,
    currLhs: number,
    currRhs: number,
): boolean {
    if (op === 'gt') return compareIndicatorValues(currLhs, currRhs) === 1;
    if (op === 'gte') {
        const cmp = compareIndicatorValues(currLhs, currRhs);
        return cmp !== null && cmp >= 0;
    }
    if (op === 'lt') return compareIndicatorValues(currLhs, currRhs) === -1;
    if (op === 'lte') {
        const cmp = compareIndicatorValues(currLhs, currRhs);
        return cmp !== null && cmp <= 0;
    }
    return detectSeriesCrossing(prevLhs, prevRhs, currLhs, currRhs) === op;
}
