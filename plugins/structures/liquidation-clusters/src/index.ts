import { Decimal } from "decimal.js";
import { assertDecimalStr, roundToTick, type DecimalStr } from "@talaria/types";
import {
  isBarVisibleInContext,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_LIQUIDATION_CLUSTERS_ID = "structure.liquidation-clusters" as const;

export interface LiquidationClustersParams {
  readonly maxClustersPerSide?: number;
  readonly binWidthPct?: DecimalStr;
  readonly mmr?: DecimalStr;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const DEFAULT_MAX_CLUSTERS = 2;
const MIN_MAX_CLUSTERS = 1;
const MAX_MAX_CLUSTERS = 5;
const DEFAULT_BIN_WIDTH_PCT = assertDecimalStr("0.3");
const MIN_BIN_WIDTH_PCT = assertDecimalStr("0.05");
const MAX_BIN_WIDTH_PCT = assertDecimalStr("5");
const DEFAULT_MMR = assertDecimalStr("0.004");
const MIN_MMR = assertDecimalStr("0.001");
const MAX_MMR = assertDecimalStr("0.05");

function validateDecParam(
  name: string,
  raw: DecimalStr,
  minStr: DecimalStr,
  maxStr: DecimalStr,
): InstanceType<typeof FinDecimal> {
  const normalized = assertDecimalStr(raw);
  const dec = new FinDecimal(normalized);
  if (dec.lt(minStr) || dec.gt(maxStr)) {
    throw new RangeError(`${name} must be between ${minStr} and ${maxStr}, got: ${normalized}`);
  }
  return dec;
}

function resolveAndValidateParams(params: LiquidationClustersParams = {}): {
  readonly maxClustersPerSide: number;
  readonly binWidthPct: InstanceType<typeof FinDecimal>;
  readonly mmr: InstanceType<typeof FinDecimal>;
} {
  const maxClustersPerSide = params.maxClustersPerSide ?? DEFAULT_MAX_CLUSTERS;
  if (
    !Number.isInteger(maxClustersPerSide) ||
    maxClustersPerSide < MIN_MAX_CLUSTERS ||
    maxClustersPerSide > MAX_MAX_CLUSTERS
  ) {
    throw new RangeError(
      `maxClustersPerSide must be an integer between ${MIN_MAX_CLUSTERS} and ${MAX_MAX_CLUSTERS}, got: ${maxClustersPerSide}`,
    );
  }
  return {
    maxClustersPerSide,
    binWidthPct: validateDecParam(
      "binWidthPct",
      params.binWidthPct ?? DEFAULT_BIN_WIDTH_PCT,
      MIN_BIN_WIDTH_PCT,
      MAX_BIN_WIDTH_PCT,
    ),
    mmr: validateDecParam("mmr", params.mmr ?? DEFAULT_MMR, MIN_MMR, MAX_MMR),
  };
}

const LEVERAGE_TIERS: ReadonlyArray<{
  readonly leverage: number;
  readonly label: string;
  readonly weight: DecimalStr;
}> = [
  { leverage: 10, label: "10x", weight: assertDecimalStr("0.2") },
  { leverage: 25, label: "25x", weight: assertDecimalStr("0.35") },
  { leverage: 50, label: "50x", weight: assertDecimalStr("0.3") },
  { leverage: 100, label: "100x", weight: assertDecimalStr("0.15") },
];

export const LIQUIDATION_CLUSTERS_MANIFEST: PluginManifest = {
  id: PLUGIN_LIQUIDATION_CLUSTERS_ID,
  version: "0.1.0",
  kind: "structure",
  displayName: "Estimated Liquidation Clusters",
  description:
    "Estimates unswept long and short liquidation density bands from volume, OI changes, and standard leverage tiers.",
  paramsSchema: {
    maxClustersPerSide: {
      type: "integer",
      label: "Max Clusters Per Side",
      description: "Maximum top liquidation clusters emitted above and below price.",
      defaultValue: DEFAULT_MAX_CLUSTERS,
      min: MIN_MAX_CLUSTERS,
      max: MAX_MAX_CLUSTERS,
    },
    binWidthPct: {
      type: "decimal",
      label: "Bin Width (%)",
      description: "Price bin width as a percentage of latest close price.",
      defaultValue: DEFAULT_BIN_WIDTH_PCT,
      min: MIN_BIN_WIDTH_PCT,
      max: MAX_BIN_WIDTH_PCT,
    },
    mmr: {
      type: "decimal",
      label: "Maintenance Margin Rate",
      description: "Assumed maintenance margin rate for liquidation projection.",
      defaultValue: DEFAULT_MMR,
      min: MIN_MMR,
      max: MAX_MMR,
    },
  },
  dataRequirements: {
    requiresPerpetual: true,
    derivativeKinds: ["open_interest"],
  },
};

interface ProjectedLevel {
  readonly side: "long" | "short";
  readonly price: InstanceType<typeof FinDecimal>;
  readonly weight: InstanceType<typeof FinDecimal>;
  readonly tsEvent: number;
  readonly leverageLabel: string;
}

interface BinBucket {
  readonly binIndex: number;
  readonly lowerPrice: DecimalStr;
  readonly upperPrice: DecimalStr;
  heat: InstanceType<typeof FinDecimal>;
  earliestTs: number;
  readonly leverageCounts: Map<string, InstanceType<typeof FinDecimal>>;
}

function buildSideClusters(params: {
  readonly levels: readonly ProjectedLevel[];
  readonly binWidth: InstanceType<typeof FinDecimal>;
  readonly priceTick: DecimalStr;
  readonly maxClusters: number;
  readonly side: "long" | "short";
  readonly instrumentId: string;
  readonly timeframe: PluginReadonlyContext["timeframe"];
}): ChartOverlayPrimitive[] {
  if (params.levels.length === 0) {
    return [];
  }

  const buckets = new Map<number, BinBucket>();
  for (const lvl of params.levels) {
    const idxStr = lvl.price.dividedBy(params.binWidth).floor().toFixed(0);
    const binIndex = Number.parseInt(idxStr, 10);
    const rawLower = params.binWidth.times(String(binIndex));
    const rawUpper = rawLower.plus(params.binWidth);
    const lowerPrice = roundToTick(
      assertDecimalStr(rawLower.toFixed()),
      params.priceTick,
      "floor",
    );
    const upperPrice = roundToTick(
      assertDecimalStr(rawUpper.toFixed()),
      params.priceTick,
      "ceil",
    );

    let bucket = buckets.get(binIndex);
    if (!bucket) {
      bucket = {
        binIndex,
        lowerPrice,
        upperPrice:
          new FinDecimal(upperPrice).gt(new FinDecimal(lowerPrice))
            ? upperPrice
            : roundToTick(
                assertDecimalStr(new FinDecimal(lowerPrice).plus(params.priceTick).toFixed()),
                params.priceTick,
                "ceil",
              ),
        heat: new FinDecimal("0"),
        earliestTs: lvl.tsEvent,
        leverageCounts: new Map(),
      };
      buckets.set(binIndex, bucket);
    }

    bucket.heat = bucket.heat.plus(lvl.weight);
    if (lvl.tsEvent < bucket.earliestTs) {
      bucket.earliestTs = lvl.tsEvent;
    }
    const prevTierW = bucket.leverageCounts.get(lvl.leverageLabel) ?? new FinDecimal("0");
    bucket.leverageCounts.set(lvl.leverageLabel, prevTierW.plus(lvl.weight));
  }

  const sorted = Array.from(buckets.values()).sort((a, b) => {
    const cmp = b.heat.cmp(a.heat);
    return cmp !== 0 ? cmp : a.binIndex - b.binIndex;
  });
  const maxHeat = sorted[0]?.heat ?? new FinDecimal("1");
  const top = sorted.slice(0, params.maxClusters);

  return top.map((bucket) => {
    const heatPct = maxHeat.gt("0")
      ? bucket.heat.dividedBy(maxHeat).times("100").round().toFixed(0)
      : "0";
    const topTiers = Array.from(bucket.leverageCounts.entries())
      .sort((a, b) => b[1].cmp(a[1]))
      .slice(0, 2)
      .map(([lbl]) => lbl)
      .join("/");
    const sideLabel = params.side === "short" ? "Short Liq Cluster" : "Long Liq Cluster";
    return {
      key: `liq-${params.side}:${params.instrumentId}:${params.timeframe}:${bucket.binIndex}`,
      kind: "zone",
      title: `${sideLabel} [${topTiers}] (Heat ${heatPct}%)`,
      timeframe: params.timeframe,
      geometry: {
        kind: "zone",
        lowerPrice: bucket.lowerPrice,
        upperPrice: bucket.upperPrice,
        startTs: bucket.earliestTs,
      },
    };
  });
}

export const liquidationClustersPlugin: TalariaPlugin<
  LiquidationClustersParams,
  PluginComputedResult
> = {
  manifest: LIQUIDATION_CLUSTERS_MANIFEST,

  validateParams(params: LiquidationClustersParams = {}): void {
    resolveAndValidateParams(params);
  },

  compute(
    ctx: PluginReadonlyContext,
    params: LiquidationClustersParams = {},
  ): PluginComputedResult {
    const { maxClustersPerSide, binWidthPct, mmr } = resolveAndValidateParams(params);

    if (ctx.instrument.contractType !== "perpetual") {
      return { overlays: [] };
    }

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length === 0) {
      return { overlays: [] };
    }

    const latestBar = bars[bars.length - 1]!;
    const latestClose = new FinDecimal(assertDecimalStr(latestBar.close));
    if (latestClose.lte("0")) {
      return { overlays: [] };
    }

    const rawBinWidth = latestClose.times(binWidthPct).dividedBy("100");
    const tickDec = new FinDecimal(assertDecimalStr(ctx.instrument.priceTick));
    const binWidth = rawBinWidth.gt(tickDec) ? rawBinWidth : tickDec;

    const alignedOis = ctx.alignDerivativesToBars("open_interest");
    let prevOi: InstanceType<typeof FinDecimal> | null = null;
    let prevOiTs = -1;

    const suffixMinLow = new Array<InstanceType<typeof FinDecimal>>(bars.length);
    const suffixMaxHigh = new Array<InstanceType<typeof FinDecimal>>(bars.length);
    let runMinLow = new FinDecimal(assertDecimalStr(bars[bars.length - 1]!.low));
    let runMaxHigh = new FinDecimal(assertDecimalStr(bars[bars.length - 1]!.high));
    suffixMinLow[bars.length - 1] = runMinLow;
    suffixMaxHigh[bars.length - 1] = runMaxHigh;
    for (let i = bars.length - 2; i >= 0; i -= 1) {
      const barLow = new FinDecimal(assertDecimalStr(bars[i]!.low));
      const barHigh = new FinDecimal(assertDecimalStr(bars[i]!.high));
      if (barLow.lt(runMinLow)) {
        runMinLow = barLow;
      }
      if (barHigh.gt(runMaxHigh)) {
        runMaxHigh = barHigh;
      }
      suffixMinLow[i] = runMinLow;
      suffixMaxHigh[i] = runMaxHigh;
    }

    const tierFactors = LEVERAGE_TIERS.map((tier) => {
      const invLev = new FinDecimal("1").dividedBy(String(tier.leverage));
      return {
        label: tier.label,
        weight: tier.weight,
        longMult: new FinDecimal("1").minus(invLev).plus(mmr),
        shortMult: new FinDecimal("1").plus(invLev).minus(mmr),
      };
    });

    const unsweptLongs: ProjectedLevel[] = [];
    const unsweptShorts: ProjectedLevel[] = [];

    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const typical = new FinDecimal(assertDecimalStr(bar.high))
        .plus(new FinDecimal(assertDecimalStr(bar.low)))
        .plus(new FinDecimal(assertDecimalStr(bar.close)))
        .dividedBy("3");

      let activityWeight = new FinDecimal(assertDecimalStr(bar.volume));
      const oiRec = alignedOis[i] ?? null;
      if (oiRec) {
        const curOi = new FinDecimal(assertDecimalStr(oiRec.value));
        if (prevOi !== null && curOi.gt(prevOi) && curOi.gt("0") && oiRec.tsEvent > prevOiTs) {
          const oiRatio = curOi.minus(prevOi).dividedBy(curOi);
          activityWeight = activityWeight.times(new FinDecimal("1").plus(oiRatio));
        }
        if (oiRec.tsEvent > prevOiTs) {
          prevOi = curOi;
          prevOiTs = oiRec.tsEvent;
        }
      }

      if (activityWeight.lte("0")) {
        continue;
      }

      const futureMinLow = i + 1 < bars.length ? suffixMinLow[i + 1]! : null;
      const futureMaxHigh = i + 1 < bars.length ? suffixMaxHigh[i + 1]! : null;

      for (const tier of tierFactors) {
        const longLiq = typical.times(tier.longMult);
        const shortLiq = typical.times(tier.shortMult);
        const tierWeight = activityWeight.times(tier.weight);

        const longSwept = futureMinLow !== null && futureMinLow.lte(longLiq);
        const shortSwept = futureMaxHigh !== null && futureMaxHigh.gte(shortLiq);

        if (!longSwept && longLiq.lt(latestClose) && longLiq.gt("0")) {
          unsweptLongs.push({
            side: "long",
            price: longLiq,
            weight: tierWeight,
            tsEvent: bar.tsEvent,
            leverageLabel: tier.label,
          });
        }
        if (!shortSwept && shortLiq.gt(latestClose)) {
          unsweptShorts.push({
            side: "short",
            price: shortLiq,
            weight: tierWeight,
            tsEvent: bar.tsEvent,
            leverageLabel: tier.label,
          });
        }
      }
    }

    const shortOverlays = buildSideClusters({
      levels: unsweptShorts,
      binWidth,
      priceTick: ctx.instrument.priceTick,
      maxClusters: maxClustersPerSide,
      side: "short",
      instrumentId: ctx.instrument.instrumentId,
      timeframe: ctx.timeframe,
    });
    const longOverlays = buildSideClusters({
      levels: unsweptLongs,
      binWidth,
      priceTick: ctx.instrument.priceTick,
      maxClusters: maxClustersPerSide,
      side: "long",
      instrumentId: ctx.instrument.instrumentId,
      timeframe: ctx.timeframe,
    });

    return {
      overlays: [...shortOverlays, ...longOverlays],
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = liquidationClustersPlugin;
export default liquidationClustersPlugin;
