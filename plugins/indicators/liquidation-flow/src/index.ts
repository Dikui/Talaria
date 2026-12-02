import {
  assertDecimalStr,
  cmpDec,
  roundToTick,
  subDec,
  type DecimalStr,
} from "@talaria/types";
import {
  computeBarCloseTs,
  formatCompactUsd,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSeriesPoint,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_LIQUIDATION_FLOW_ID = "indicator.liquidation-flow" as const;

export interface LiquidationFlowParams {
  readonly minMarkerNotional?: DecimalStr;
  readonly cascadeBarNotional?: DecimalStr;
}

const ONE_DOLLAR = assertDecimalStr("1");
const DEFAULT_MIN_MARKER_NOTIONAL = assertDecimalStr("100000");
const DEFAULT_CASCADE_BAR_NOTIONAL = assertDecimalStr("500000");

export const LIQUIDATION_FLOW_MANIFEST: PluginManifest = {
  id: PLUGIN_LIQUIDATION_FLOW_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Real Liquidation Flow & Markers",
  description:
    "Aggregates real long/short liquidation notional per bar, plots large single-liquidation main-chart markers, and detects cascade bars.",
  paramsSchema: {
    minMarkerNotional: {
      type: "decimal",
      label: "Min Marker Notional ($)",
      description: "Minimum single-liquidation notional ($) to emit a main-chart annotation marker.",
      defaultValue: DEFAULT_MIN_MARKER_NOTIONAL,
      min: ONE_DOLLAR,
    },
    cascadeBarNotional: {
      type: "decimal",
      label: "Cascade Bar Notional ($)",
      description: "Minimum per-bar long or short liquidation notional ($) to emit a cascade signal.",
      defaultValue: DEFAULT_CASCADE_BAR_NOTIONAL,
      min: ONE_DOLLAR,
    },
  },
  seriesSchema: {
    longLiqNotional: { label: "Long Liquidations ($)", pane: "subpane", style: "histogram" },
    shortLiqNotional: { label: "Short Liquidations ($)", pane: "subpane", style: "histogram" },
    netLiqDelta: { label: "Net Liquidation Delta ($)", pane: "subpane", style: "histogram" },
  },
  dataRequirements: {
    requiresPerpetual: true,
    microstructureKinds: ["liquidations"],
  },
};

export const liquidationFlowPlugin: TalariaPlugin<
  LiquidationFlowParams,
  PluginComputedResult
> = {
  manifest: LIQUIDATION_FLOW_MANIFEST,

  compute(
    ctx: PluginReadonlyContext,
    params: LiquidationFlowParams = {},
  ): PluginComputedResult {
    const minMarkerNotional = assertDecimalStr(
      params.minMarkerNotional ?? DEFAULT_MIN_MARKER_NOTIONAL,
    );
    if (cmpDec(minMarkerNotional, ONE_DOLLAR) < 0) {
      throw new RangeError(`minMarkerNotional must be >= 1, got: ${minMarkerNotional}`);
    }

    const cascadeBarNotional = assertDecimalStr(
      params.cascadeBarNotional ?? DEFAULT_CASCADE_BAR_NOTIONAL,
    );
    if (cmpDec(cascadeBarNotional, ONE_DOLLAR) < 0) {
      throw new RangeError(`cascadeBarNotional must be >= 1, got: ${cascadeBarNotional}`);
    }

    const bars = ctx.bars;
    const barByTs = new Map(bars.map((b) => [b.tsEvent, b]));
    const summaries = ctx.aggregateLiquidationsToBars();

    const longLiqNotional: PluginSeriesPoint[] = [];
    const shortLiqNotional: PluginSeriesPoint[] = [];
    const netLiqDelta: PluginSeriesPoint[] = [];
    const signals: PluginSignalEmission[] = [];

    for (const summary of summaries) {
      longLiqNotional.push({ tsEvent: summary.barTsEvent, value: summary.longNotional });
      shortLiqNotional.push({ tsEvent: summary.barTsEvent, value: summary.shortNotional });
      netLiqDelta.push({
        tsEvent: summary.barTsEvent,
        value: subDec(summary.shortNotional, summary.longNotional),
      });

      const bar = barByTs.get(summary.barTsEvent);
      if (!bar) {
        continue;
      }

      if (cmpDec(summary.longNotional, cascadeBarNotional) >= 0) {
        signals.push({
          signalName: "long_liquidation_cascade",
          tsEvent: bar.tsEvent,
          price: bar.close,
          direction: "bearish",
          metadata: {
            longNotional: summary.longNotional,
            count: String(summary.longCount),
          },
        });
      }
      if (cmpDec(summary.shortNotional, cascadeBarNotional) >= 0) {
        signals.push({
          signalName: "short_liquidation_squeeze",
          tsEvent: bar.tsEvent,
          price: bar.close,
          direction: "bullish",
          metadata: {
            shortNotional: summary.shortNotional,
            count: String(summary.shortCount),
          },
        });
      }
    }

    const overlays: ChartOverlayPrimitive[] = [];
    if (bars.length > 0) {
      const markerLiqs = ctx.getLiquidations({ minNotional: minMarkerNotional });
      let barIdx = 0;
      const seenPerSlot = new Map<string, number>();

      for (const liq of markerLiqs) {
        while (
          barIdx < bars.length &&
          computeBarCloseTs(bars[barIdx]!.tsEvent, ctx.timeframe) <= liq.tsEvent
        ) {
          barIdx += 1;
        }
        if (barIdx >= bars.length) {
          break;
        }
        const bar = bars[barIdx]!;
        if (liq.tsEvent < bar.tsEvent) {
          continue;
        }

        const slotKey = `${liq.side}-${liq.tsEvent}`;
        const occ = seenPerSlot.get(slotKey) ?? 0;
        seenPerSlot.set(slotKey, occ + 1);

        const sideLabel = liq.side === "long" ? "LONG" : "SHORT";
        const title = `Liq ${sideLabel} $${formatCompactUsd(liq.notional)}`;
        const price = roundToTick(assertDecimalStr(liq.price), ctx.instrument.priceTick, "nearest");

        overlays.push({
          key: `liq-${slotKey}-${occ}`,
          kind: "annotation",
          title,
          timeframe: ctx.timeframe,
          geometry: {
            kind: "annotation",
            anchor: {
              ts: bar.tsEvent,
              price,
            },
            text: title,
          },
        });
      }
    }

    return {
      series: {
        longLiqNotional,
        shortLiqNotional,
        netLiqDelta,
      },
      overlays,
      signals,
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = liquidationFlowPlugin;
export default liquidationFlowPlugin;
