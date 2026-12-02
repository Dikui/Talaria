import { Decimal } from "decimal.js";
import {
  addDec,
  assertDecimalStr,
  cmpDec,
  roundToTick,
  type BarRecord,
  type DecimalStr,
  type OrderBookSummaryRecord,
} from "@talaria/types";
import {
  formatCompactUsd,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSeriesPoint,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_ORDERBOOK_LIQUIDITY_ID = "indicator.orderbook-liquidity" as const;

export interface OrderbookLiquidityParams {
  readonly minPersistenceMinutes?: number;
  readonly wallMatchTolerancePct?: DecimalStr;
  readonly wallZoneBandPct?: DecimalStr;
  readonly spreadAlertBps?: DecimalStr;
  readonly depthDropPct?: DecimalStr;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const ONE_MINUTE_MS = 60_000;
const DEFAULT_MIN_PERSISTENCE_MINUTES = 3;
const DEFAULT_WALL_MATCH_TOLERANCE_PCT = assertDecimalStr("0.1");
const DEFAULT_WALL_ZONE_BAND_PCT = assertDecimalStr("0.05");
const DEFAULT_SPREAD_ALERT_BPS = assertDecimalStr("10");
const DEFAULT_DEPTH_DROP_PCT = assertDecimalStr("50");

interface MinuteSummaryBucket {
  readonly bucket: number;
  readonly summary: OrderBookSummaryRecord;
}

function groupSummariesByUtcMinute(
  summaries: readonly OrderBookSummaryRecord[],
): readonly MinuteSummaryBucket[] {
  const byBucket = new Map<number, OrderBookSummaryRecord>();
  for (const summary of summaries) {
    const bucket = Math.floor(summary.tsEvent / ONE_MINUTE_MS);
    const existing = byBucket.get(bucket);
    if (
      !existing ||
      summary.tsEvent > existing.tsEvent ||
      (summary.tsEvent === existing.tsEvent &&
        (summary.tsAvailable > existing.tsAvailable ||
          (summary.tsAvailable === existing.tsAvailable &&
            (summary.revision ?? 0) >= (existing.revision ?? 0))))
    ) {
      byBucket.set(bucket, summary);
    }
  }
  return Array.from(byBucket.entries())
    .sort(([a], [b]) => a - b)
    .map(([bucket, summary]) => ({ bucket, summary }));
}

function snapStartTsToBars(bars: readonly BarRecord[], targetTs: number): number {
  let matched = bars[0]!.tsEvent;
  for (const bar of bars) {
    if (bar.tsEvent <= targetTs) {
      matched = bar.tsEvent;
    } else {
      break;
    }
  }
  return matched;
}

function evaluateWallSide(options: {
  readonly side: "bid" | "ask";
  readonly buckets: readonly MinuteSummaryBucket[];
  readonly bars: readonly BarRecord[];
  readonly priceTick: DecimalStr;
  readonly timeframe: PluginReadonlyContext["timeframe"];
  readonly minPersistenceMinutes: number;
  readonly wallMatchTolerancePct: InstanceType<typeof FinDecimal>;
  readonly wallZoneBandPct: InstanceType<typeof FinDecimal>;
}): {
  readonly overlay: ChartOverlayPrimitive;
  readonly signal: PluginSignalEmission | null;
} | null {
  const {
    side,
    buckets,
    bars,
    priceTick,
    timeframe,
    minPersistenceMinutes,
    wallMatchTolerancePct,
    wallZoneBandPct,
  } = options;
  if (buckets.length === 0 || bars.length === 0) {
    return null;
  }

  const latestBar = bars[bars.length - 1]!;
  const latestBucket = buckets[buckets.length - 1]!;
  if (latestBucket.summary.tsEvent < latestBar.tsEvent - ONE_MINUTE_MS) {
    return null;
  }

  const readWall = (summary: OrderBookSummaryRecord) =>
    side === "bid"
      ? { price: summary.bidWallPrice, notional: summary.bidWallNotional }
      : { price: summary.askWallPrice, notional: summary.askWallNotional };

  const latestWall = readWall(latestBucket.summary);
  const latestPriceDec = new FinDecimal(assertDecimalStr(latestWall.price));
  const latestNotionalDec = new FinDecimal(assertDecimalStr(latestWall.notional));
  if (latestPriceDec.lte("0") || latestNotionalDec.lte("0")) {
    return null;
  }

  let streak = 1;
  let prevBucketNum = latestBucket.bucket;
  let streakFirstTs = latestBucket.summary.tsEvent;

  for (let i = buckets.length - 2; i >= 0; i -= 1) {
    const entry = buckets[i]!;
    if (entry.bucket !== prevBucketNum - 1) {
      break;
    }
    const wall = readWall(entry.summary);
    const priceDec = new FinDecimal(assertDecimalStr(wall.price));
    const notionalDec = new FinDecimal(assertDecimalStr(wall.notional));
    if (priceDec.lte("0") || notionalDec.lte("0")) {
      break;
    }
    const diffPct = priceDec.minus(latestPriceDec).abs().dividedBy(latestPriceDec).times("100");
    if (diffPct.gt(wallMatchTolerancePct)) {
      break;
    }
    streak += 1;
    prevBucketNum = entry.bucket;
    streakFirstTs = entry.summary.tsEvent;
  }

  if (streak < minPersistenceMinutes) {
    return null;
  }

  const halfBand = latestPriceDec.times(wallZoneBandPct).dividedBy("200");
  const lowerPrice = roundToTick(
    assertDecimalStr(latestPriceDec.minus(halfBand).toFixed()),
    priceTick,
    "floor",
  );
  let upperPrice = roundToTick(
    assertDecimalStr(latestPriceDec.plus(halfBand).toFixed()),
    priceTick,
    "ceil",
  );
  if (cmpDec(upperPrice, lowerPrice) <= 0) {
    upperPrice = addDec(lowerPrice, priceTick);
  }

  const startTs = snapStartTsToBars(bars, streakFirstTs);
  const key = side === "bid" ? "bid-wall-active" : "ask-wall-active";
  const labelPrefix = side === "bid" ? "Bid Wall" : "Ask Wall";
  const title = `${labelPrefix} $${formatCompactUsd(latestWall.notional)} (${streak}m)`;

  const overlay: ChartOverlayPrimitive = {
    key,
    kind: "zone",
    title,
    timeframe,
    geometry: {
      kind: "zone",
      upperPrice,
      lowerPrice,
      startTs,
    },
  };

  const overlapsLatestBar =
    cmpDec(assertDecimalStr(latestBar.low), upperPrice) <= 0 &&
    cmpDec(assertDecimalStr(latestBar.high), lowerPrice) >= 0;

  const signal: PluginSignalEmission | null = overlapsLatestBar
    ? {
        signalName: side === "bid" ? "bid_wall_support" : "ask_wall_resistance",
        tsEvent: latestBar.tsEvent,
        price: latestWall.price,
        direction: side === "bid" ? "bullish" : "bearish",
        metadata: {
          structureKey: key,
          wallNotional: latestWall.notional,
          streakMinutes: String(streak),
        },
      }
    : null;

  return { overlay, signal };
}

export const ORDERBOOK_LIQUIDITY_MANIFEST: PluginManifest = {
  id: PLUGIN_ORDERBOOK_LIQUIDITY_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Order Book Depth & Liquidity Walls",
  description:
    "Computes aligned OBI, ±0.5% and ±2% order book depth, spread bps, persistence-filtered resting Bid/Ask Wall zones, and liquidity signals.",
  paramsSchema: {
    minPersistenceMinutes: {
      type: "integer",
      label: "Min Persistence (Minutes)",
      description: "Consecutive 1-minute snapshots a resting wall must persist before rendering.",
      defaultValue: DEFAULT_MIN_PERSISTENCE_MINUTES,
      min: 1,
      max: 60,
    },
    wallMatchTolerancePct: {
      type: "decimal",
      label: "Wall Match Tolerance (%)",
      description: "Maximum price drift (%) across consecutive minutes for a wall to stay matched.",
      defaultValue: DEFAULT_WALL_MATCH_TOLERANCE_PCT,
      min: assertDecimalStr("0.01"),
      max: assertDecimalStr("5"),
    },
    wallZoneBandPct: {
      type: "decimal",
      label: "Wall Zone Band (%)",
      description: "Total vertical thickness (%) of the emitted Bid/Ask Wall zone overlay.",
      defaultValue: DEFAULT_WALL_ZONE_BAND_PCT,
      min: assertDecimalStr("0.01"),
      max: assertDecimalStr("1"),
    },
    spreadAlertBps: {
      type: "decimal",
      label: "Spread Alert (bps)",
      description: "Minimum spread (bps) on the latest bar to emit liquidity_spread_widening.",
      defaultValue: DEFAULT_SPREAD_ALERT_BPS,
      min: assertDecimalStr("0.1"),
      max: assertDecimalStr("1000"),
    },
    depthDropPct: {
      type: "decimal",
      label: "Depth Drop Alert (%)",
      description: "Minimum percentage drop in ±0.5% total depth vs previous bar to emit liquidity_depth_drop.",
      defaultValue: DEFAULT_DEPTH_DROP_PCT,
      min: assertDecimalStr("5"),
      max: assertDecimalStr("99"),
    },
  },
  seriesSchema: {
    obi05: { label: "OBI (±0.5%)", pane: "subpane", style: "histogram" },
    bidDepth05: { label: "Bid Depth ±0.5% ($)", pane: "subpane", style: "line" },
    askDepth05: { label: "Ask Depth ±0.5% ($)", pane: "subpane", style: "line" },
    obi20: { label: "OBI (±2%)", pane: "subpane", style: "histogram" },
    bidDepth20: { label: "Bid Depth ±2% ($)", pane: "subpane", style: "line" },
    askDepth20: { label: "Ask Depth ±2% ($)", pane: "subpane", style: "line" },
    spreadBps: { label: "Spread (bps)", pane: "subpane", style: "line" },
  },
  dataRequirements: {
    requiresPerpetual: true,
    microstructureKinds: ["orderbook_summary"],
  },
};

export const orderbookLiquidityPlugin: TalariaPlugin<
  OrderbookLiquidityParams,
  PluginComputedResult
> = {
  manifest: ORDERBOOK_LIQUIDITY_MANIFEST,

  compute(
    ctx: PluginReadonlyContext,
    params: OrderbookLiquidityParams = {},
  ): PluginComputedResult {
    const minPersistenceMinutes =
      params.minPersistenceMinutes ?? DEFAULT_MIN_PERSISTENCE_MINUTES;
    if (
      !Number.isInteger(minPersistenceMinutes) ||
      minPersistenceMinutes < 1 ||
      minPersistenceMinutes > 60
    ) {
      throw new RangeError(
        `minPersistenceMinutes must be an integer between 1 and 60, got: ${minPersistenceMinutes}`,
      );
    }

    const wallMatchTolRaw = assertDecimalStr(
      params.wallMatchTolerancePct ?? DEFAULT_WALL_MATCH_TOLERANCE_PCT,
    );
    const wallMatchTolerancePct = new FinDecimal(wallMatchTolRaw);
    if (wallMatchTolerancePct.lt("0.01") || wallMatchTolerancePct.gt("5")) {
      throw new RangeError(
        `wallMatchTolerancePct must be between 0.01 and 5, got: ${wallMatchTolRaw}`,
      );
    }

    const wallZoneBandRaw = assertDecimalStr(
      params.wallZoneBandPct ?? DEFAULT_WALL_ZONE_BAND_PCT,
    );
    const wallZoneBandPct = new FinDecimal(wallZoneBandRaw);
    if (wallZoneBandPct.lt("0.01") || wallZoneBandPct.gt("1")) {
      throw new RangeError(
        `wallZoneBandPct must be between 0.01 and 1, got: ${wallZoneBandRaw}`,
      );
    }

    const spreadAlertRaw = assertDecimalStr(
      params.spreadAlertBps ?? DEFAULT_SPREAD_ALERT_BPS,
    );
    const spreadAlertDec = new FinDecimal(spreadAlertRaw);
    if (spreadAlertDec.lt("0.1") || spreadAlertDec.gt("1000")) {
      throw new RangeError(
        `spreadAlertBps must be between 0.1 and 1000, got: ${spreadAlertRaw}`,
      );
    }

    const depthDropRaw = assertDecimalStr(params.depthDropPct ?? DEFAULT_DEPTH_DROP_PCT);
    const depthDropDec = new FinDecimal(depthDropRaw);
    if (depthDropDec.lt("5") || depthDropDec.gt("99")) {
      throw new RangeError(
        `depthDropPct must be between 5 and 99, got: ${depthDropRaw}`,
      );
    }

    const bars = ctx.bars;
    const aligned = ctx.alignOrderBookSummariesToBars();
    const obi05: PluginSeriesPoint[] = [];
    const bidDepth05: PluginSeriesPoint[] = [];
    const askDepth05: PluginSeriesPoint[] = [];
    const obi20: PluginSeriesPoint[] = [];
    const bidDepth20: PluginSeriesPoint[] = [];
    const askDepth20: PluginSeriesPoint[] = [];
    const spreadBps: PluginSeriesPoint[] = [];

    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const ob = aligned[i] ?? null;
      obi05.push({ tsEvent: bar.tsEvent, value: ob ? ob.obi05Pct : null });
      bidDepth05.push({ tsEvent: bar.tsEvent, value: ob ? ob.bidDepth05Pct : null });
      askDepth05.push({ tsEvent: bar.tsEvent, value: ob ? ob.askDepth05Pct : null });
      obi20.push({ tsEvent: bar.tsEvent, value: ob ? ob.obi20Pct : null });
      bidDepth20.push({ tsEvent: bar.tsEvent, value: ob ? ob.bidDepth20Pct : null });
      askDepth20.push({ tsEvent: bar.tsEvent, value: ob ? ob.askDepth20Pct : null });
      spreadBps.push({ tsEvent: bar.tsEvent, value: ob ? ob.spreadBps : null });
    }

    const overlays: ChartOverlayPrimitive[] = [];
    const signals: PluginSignalEmission[] = [];

    if (bars.length > 0) {
      const latestBar = bars[bars.length - 1]!;
      const latestOb = aligned[bars.length - 1] ?? null;
      if (latestOb && cmpDec(latestOb.spreadBps, spreadAlertRaw) >= 0) {
        signals.push({
          signalName: "liquidity_spread_widening",
          tsEvent: latestBar.tsEvent,
          price: latestBar.close,
          direction: "bearish",
          metadata: {
            spreadBps: latestOb.spreadBps,
            spreadAlertBps: spreadAlertRaw,
          },
        });
      }

      const prevOb = bars.length >= 2 ? (aligned[bars.length - 2] ?? null) : null;
      if (latestOb && prevOb && prevOb.tsEvent < latestOb.tsEvent) {
        const prevTotal = new FinDecimal(assertDecimalStr(prevOb.bidDepth05Pct)).plus(
          assertDecimalStr(prevOb.askDepth05Pct),
        );
        const latestTotal = new FinDecimal(assertDecimalStr(latestOb.bidDepth05Pct)).plus(
          assertDecimalStr(latestOb.askDepth05Pct),
        );
        if (prevTotal.gt("0")) {
          const dropPct = prevTotal.minus(latestTotal).dividedBy(prevTotal).times("100");
          if (dropPct.gte(depthDropDec)) {
            signals.push({
              signalName: "liquidity_depth_drop",
              tsEvent: latestBar.tsEvent,
              price: latestBar.close,
              direction: "bearish",
              metadata: {
                dropPct: assertDecimalStr(dropPct.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed()),
                prevDepth05: assertDecimalStr(prevTotal.toFixed()),
                latestDepth05: assertDecimalStr(latestTotal.toFixed()),
              },
            });
          }
        }
      }

      const buckets = groupSummariesByUtcMinute(ctx.getOrderBookSummaries());
      for (const side of ["bid", "ask"] as const) {
        const res = evaluateWallSide({
          side,
          buckets,
          bars,
          priceTick: ctx.instrument.priceTick,
          timeframe: ctx.timeframe,
          minPersistenceMinutes,
          wallMatchTolerancePct,
          wallZoneBandPct,
        });
        if (res) {
          overlays.push(res.overlay);
          if (res.signal) {
            signals.push(res.signal);
          }
        }
      }
    }

    return {
      series: {
        obi05,
        bidDepth05,
        askDepth05,
        obi20,
        bidDepth20,
        askDepth20,
        spreadBps,
      },
      overlays,
      signals,
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = orderbookLiquidityPlugin;
export default orderbookLiquidityPlugin;
