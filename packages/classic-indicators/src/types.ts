/**
 * Renderer-neutral, zero-I/O, zero-DOM types and localization descriptors for
 * pure OHLCV classic indicators. Structurally compatible with `@talaria/vela`
 * model and i18n contracts without depending on any UI or chart package.
 */

/** A single OHLCV bar; `time` is epoch milliseconds. */
export interface OHLCV {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
    seq?: number;
}

/** Values bound to a translatable message descriptor. */
export type MessageArgs = Readonly<Record<string, string | number | MessageDescriptor>>;

/** A translatable message descriptor (inert data). */
export interface MessageDescriptor {
    readonly id: string;
    readonly defaultMessage: string;
    readonly values?: MessageArgs;
}

/** Display text: plain string or translatable descriptor. */
export type MessageLike = string | MessageDescriptor;

/** Declare a translatable message descriptor without runtime I/O. */
export function msg(id: string, defaultMessage: string): MessageDescriptor {
    return Object.freeze({ id, defaultMessage });
}

/** Bind argument values onto a translatable message descriptor. */
export function withValues(message: MessageDescriptor, values: MessageArgs): MessageDescriptor {
    return Object.freeze({
        id: message.id,
        defaultMessage: message.defaultMessage,
        values: { ...message.values, ...values },
    });
}

export type InputType =
    | 'int'
    | 'float'
    | 'bool'
    | 'string'
    | 'source'
    | 'color'
    | 'price'
    | 'time'
    | 'session'
    | 'timeframe'
    | 'symbol'
    | 'text_area';

export type InputValue = number | string | boolean;

export interface InputDisplay {
    title?: MessageLike;
    tooltip?: MessageLike;
    group?: MessageLike;
    options?: Readonly<Record<string, MessageLike>>;
}

export interface InputMultiple {
    separator: string;
    locked?: readonly string[];
}

export interface InputGroupHelp {
    text?: MessageLike;
    url?: string;
}

export interface InputCondition {
    key: string;
    equals?: InputValue;
    anyOf?: readonly InputValue[];
}

export type InputWhen = InputCondition | readonly InputCondition[];

export interface InputSchema {
    key: string;
    title: string;
    type: InputType;
    defval: InputValue;
    min?: number;
    max?: number;
    step?: number;
    options?: readonly string[];
    group?: string;
    inline?: string;
    tab?: string;
    when?: InputWhen;
    tooltip?: string;
    display?: InputDisplay;
    multiple?: InputMultiple;
    groupHelp?: InputGroupHelp;
    confirm?: boolean;
}

/** An input whose title and tooltip may carry localizable descriptors. */
export type LocalizableInput = Omit<InputSchema, 'title' | 'tooltip'> & {
    title: MessageLike;
    tooltip?: MessageLike;
};

/** Display labels shared by many inputs, keyed by identity. */
export interface InputLabels {
    groups?: Readonly<Record<string, MessageLike>>;
    options?: Readonly<Record<string, MessageLike>>;
}

export type LineLikeKind = 'line' | 'area' | 'step' | 'histogram' | 'columns' | 'circles' | 'cross';

export type LineStyle = 'solid' | 'dashed' | 'dotted';

export interface SeriesDisplay {
    pane?: boolean;
    priceScale?: boolean;
    legend?: boolean;
    dataWindow?: boolean;
}

export interface MarkerPoint {
    time: number;
    position: 'aboveBar' | 'belowBar' | 'inBar';
    shape: string;
    color: string;
    text?: string;
    size?: 'tiny' | 'small' | 'normal' | 'large' | 'huge';
}

export interface FillGradientStop {
    topValue: number;
    bottomValue: number;
    topColor: string;
    bottomColor: string;
}

export type DrawingXLoc = 'bar_index' | 'bar_time';

export interface PolylinePoint {
    xloc: DrawingXLoc;
    x: number;
    price: number;
}

export interface DrawingPolyline {
    id: string;
    paneId: string;
    points: PolylinePoint[];
    curved: boolean;
    closed: boolean;
    lineColor?: string;
    fillColor?: string;
    lineWidth: number;
    lineStyle: LineStyle;
    arrowLeft: boolean;
    arrowRight: boolean;
    overlay?: boolean;
}

export type ClassicPolyline = Omit<DrawingPolyline, 'id' | 'paneId'> & { key: string };
