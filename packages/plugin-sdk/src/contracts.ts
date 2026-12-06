import type {
  BarRecord,
  ChartOverlayGeometry,
  ChartOverlayKind,
  DecimalStr,
  DerivativeKind,
  DerivativeRecord,
  Instrument,
  LiquidationRecord,
  LiquidationSide,
  OrderBookSummaryRecord,
  PluginKind,
  PluginSignalDirection,
  PluginSignalSpec,
  Timeframe,
} from "@talaria/types";

export type { PluginKind, PluginSignalDirection, PluginSignalSpec };

export type ParamFieldSpec =
  | {
      readonly type: "integer";
      readonly label: string;
      readonly description?: string;
      readonly defaultValue: number;
      readonly min?: number;
      readonly max?: number;
      readonly required?: boolean;
    }
  | {
      readonly type: "decimal";
      readonly label: string;
      readonly description?: string;
      readonly defaultValue: DecimalStr;
      readonly min?: DecimalStr;
      readonly max?: DecimalStr;
      readonly required?: boolean;
    }
  | {
      readonly type: "boolean";
      readonly label: string;
      readonly description?: string;
      readonly defaultValue: boolean;
      readonly required?: boolean;
    }
  | {
      readonly type: "string";
      readonly label: string;
      readonly description?: string;
      readonly defaultValue: string;
      readonly required?: boolean;
    }
  | {
      readonly type: "enum";
      readonly label: string;
      readonly description?: string;
      readonly defaultValue: string;
      readonly options: readonly string[];
      readonly required?: boolean;
    };

export interface PluginSeriesSpec {
  readonly label: string;
  readonly pane: "price" | "subpane";
  readonly style?: "line" | "histogram";
  readonly subpaneGroup?: string;
}

export interface PluginDataRequirements {
  readonly derivativeKinds?: readonly DerivativeKind[];
  readonly microstructureKinds?: readonly ("liquidations" | "orderbook_summary")[];
  readonly prefersBarTakerBuyVolume?: boolean;
  readonly requiresPerpetual?: boolean;
  readonly extraTimeframes?: readonly Timeframe[];
}

export interface PluginManifest {
  readonly id: string;
  readonly version: string;
  readonly kind: PluginKind;
  readonly displayName: string;
  readonly description?: string;
  readonly paramsSchema: Readonly<Record<string, ParamFieldSpec>>;
  readonly seriesSchema?: Readonly<Record<string, PluginSeriesSpec>>;
  readonly signalsSchema?: Readonly<Record<string, PluginSignalSpec>>;
  readonly dataRequirements?: PluginDataRequirements;
}

export interface BarLiquidationSummary {
  readonly barTsEvent: number;
  readonly longNotional: DecimalStr;
  readonly shortNotional: DecimalStr;
  readonly longQty: DecimalStr;
  readonly shortQty: DecimalStr;
  readonly longCount: number;
  readonly shortCount: number;
  readonly maxSingleNotional: DecimalStr;
}

export interface PluginReadonlyContext {
  readonly instrument: Instrument;
  readonly timeframe: Timeframe;
  readonly cutoffTs: number;
  readonly bars: readonly BarRecord[];
  readonly derivatives: readonly DerivativeRecord[];
  readonly liquidations: readonly LiquidationRecord[];
  readonly orderBookSummaries: readonly OrderBookSummaryRecord[];
  getTimeframeBars(timeframe: Timeframe): readonly BarRecord[];
  getDerivatives(kind: DerivativeKind): readonly DerivativeRecord[];
  getAlignedDerivative(kind: DerivativeKind, targetTs: number): DerivativeRecord | null;
  alignDerivativesToBars(kind: DerivativeKind): readonly (DerivativeRecord | null)[];
  getDerivativesInBarWindows(kind: DerivativeKind): readonly (readonly DerivativeRecord[])[];
  getLiquidations(filter?: {
    readonly side?: LiquidationSide;
    readonly minNotional?: DecimalStr;
  }): readonly LiquidationRecord[];
  aggregateLiquidationsToBars(): readonly BarLiquidationSummary[];
  getOrderBookSummaries(): readonly OrderBookSummaryRecord[];
  alignOrderBookSummariesToBars(): readonly (OrderBookSummaryRecord | null)[];
}

export interface ChartOverlayPrimitive {
  readonly key: string;
  readonly kind: ChartOverlayKind;
  readonly title: string;
  readonly geometry: ChartOverlayGeometry;
  readonly timeframe?: Timeframe;
}

export interface PluginSeriesPoint {
  readonly tsEvent: number;
  readonly value: DecimalStr | null;
}

export interface PluginSignalEmission {
  readonly signalName: string;
  readonly tsEvent: number;
  readonly price: DecimalStr;
  readonly direction: "bullish" | "bearish" | "neutral";
  readonly metadata?: Readonly<Record<string, string | boolean | DecimalStr>>;
}

export interface PluginComputedResult {
  readonly series?: Readonly<Record<string, readonly PluginSeriesPoint[]>>;
  readonly overlays?: readonly ChartOverlayPrimitive[];
  readonly signals?: readonly PluginSignalEmission[];
}

export interface TalariaPlugin<
  TParams = Record<string, unknown>,
  TOutput extends PluginComputedResult = PluginComputedResult,
> {
  readonly manifest: PluginManifest;
  resolveDataRequirements?(params: TParams, primaryTimeframe: Timeframe): PluginDataRequirements;
  validateParams?(params: TParams): void;
  compute(ctx: PluginReadonlyContext, params: TParams): TOutput;
  describeChartOverlays?(output: TOutput): readonly ChartOverlayPrimitive[];
}
