import { classicSpecs } from '@talaria/classic-indicators';
import { registerNativeIndicator } from '../NativeIndicator';
import { classicDescriptor } from './define';

/**
 * The classic indicator catalog — pure compute specs live in `@talaria/classic-indicators`
 * and ride Vela's native-indicator pipeline (picker, legend, panes, settings, persistence).
 */
export { classicSpecs };

/** Register the classic indicator catalog (idempotent). Called by the composition root. */
export function registerClassicIndicators(): void {
    for (const spec of classicSpecs) registerNativeIndicator(classicDescriptor(spec));
}

export { classicDescriptor } from './define';
export type { ClassicIndicatorSpec, ClassicOutput, ClassicPlot, ClassicBand, ClassicLevel } from '@talaria/classic-indicators';
