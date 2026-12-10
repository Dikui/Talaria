import type { ClassicIndicatorSpec } from './spec.js';
import { averageSpecs } from './averages.js';
import { bandSpecs } from './bands.js';
import { oscillatorSpecs } from './oscillators.js';
import { trendSpecs } from './trend.js';
import { volatilitySpecs } from './volatility.js';
import { volumeSpecs } from './volume.js';
import { overlaySpecs } from './overlays.js';
import { correlationSpecs } from './correlation.js';

/**
 * The complete built-in classic indicator catalog (~102 single-symbol studies +
 * 2 dual-symbol correlation studies), pure zero-I/O OHLCV computations shared by
 * `@talaria/vela` (60fps rendering) and headless core/research evaluators.
 */
export const classicSpecs: ClassicIndicatorSpec[] = [
    ...averageSpecs,
    ...bandSpecs,
    ...oscillatorSpecs,
    ...trendSpecs,
    ...volatilitySpecs,
    ...volumeSpecs,
    ...overlaySpecs,
    ...correlationSpecs,
];

export {
    averageSpecs,
    bandSpecs,
    oscillatorSpecs,
    trendSpecs,
    volatilitySpecs,
    volumeSpecs,
    overlaySpecs,
    correlationSpecs,
};
export { MA_TYPES, movingAverageOf, type MaOptions } from './averages.js';
export { CLASSIC_INPUT_LABELS } from './labels.js';
export { BULLISH, BEARISH, NEUTRAL, WARNING, INFO } from './palette.js';
export {
    msg,
    withValues,
    type OHLCV,
    type MessageArgs,
    type MessageDescriptor,
    type MessageLike,
    type InputType,
    type InputValue,
    type InputDisplay,
    type InputMultiple,
    type InputGroupHelp,
    type InputCondition,
    type InputWhen,
    type InputSchema,
    type LocalizableInput,
    type InputLabels,
    type LineLikeKind,
    type LineStyle,
    type SeriesDisplay,
    type MarkerPoint,
    type FillGradientStop,
    type DrawingXLoc,
    type PolylinePoint,
    type DrawingPolyline,
    type ClassicPolyline,
} from './types.js';
export {
    num,
    str,
    bool,
    type ClassicIndicatorSpec,
    type ClassicOutput,
    type ClassicPlot,
    type ClassicBand,
    type ClassicLevel,
    type ClassicInput,
} from './spec.js';
export {
    INDICATOR_COMPARE_DECIMALS,
    roundIndicatorValue9,
    compareIndicatorValues,
    detectSeriesCrossing,
    evaluateIndicatorOperator,
    type IndicatorComparison,
    type CrossingDirection,
    type IndicatorConditionOperator,
} from './compare.js';
export {
    numberToPlainDecimalString,
    resolveClassicMessageText,
    toClassicInputValues,
    describeClassicInputs,
    describeClassicSeriesSchema,
    evaluateClassicSpecFromStrings,
    evaluateIndicatorOperatorFromStrings,
    type StringBarInput,
    type ClassicParamDescriptor,
    type ClassicSeriesSchemaEntry,
    type ClassicStringPlot,
    type ClassicStringPolylinePoint,
    type ClassicStringPolyline,
    type ClassicStringMarker,
    type ClassicStringEvaluationResult,
} from './bridge.js';
export * from './math.js';
export * from './shared.js';
