import { Decimal } from "decimal.js";
import {
  assertDecimalStr,
  cmpDec,
  maxDec,
  minDec,
  type DecimalStr,
  type Timeframe,
} from "@talaria/types";
import {
  findConfirmedSwingPivots,
  isBarVisibleInContext,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type PluginDataRequirements,
  type PluginManifest,
  type PluginReadonlyContext,
  type SwingPivotKind,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_CONFLUENCE_BAND_ID = "structure.confluence-band" as const;

export type ConfluenceTimeframeGroup = "1h,4h,1d" | "15m,1h,4h" | "4h,1d,1w";

export interface ConfluenceBandParams {
  readonly timeframeGroup?: ConfluenceTimeframeGroup;
  readonly confirmBars?: number;
  readonly clusterTolerancePct?: DecimalStr;
  readonly minTimeframes?: number;
  readonly maxBands?: number;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const TIMEFRAME_GROUP_OPTIONS: readonly ConfluenceTimeframeGroup[] = [
  "1h,4h,1d",
  "15m,1h,4h",
  "4h,1d,1w",
] as const;

const TIMEFRAME_GROUP_MAP: Readonly<Record<ConfluenceTimeframeGroup, readonly Timeframe[]>> = {
  "1h,4h,1d": ["1h", "4h", "1d"],
  "15m,1h,4h": ["15m", "1h", "4h"],
  "4h,1d,1w": ["4h", "1d", "1w"],
};

const DEFAULT_TIMEFRAME_GROUP: ConfluenceTimeframeGroup = "1h,4h,1d";
const DEFAULT_CONFIRM_BARS = 3;
const MIN_CONFIRM_BARS = 1;
const MAX_CONFIRM_BARS = 50;
const DEFAULT_CLUSTER_TOLERANCE_PCT = assertDecimalStr("0.35");
const MIN_CLUSTER_TOLERANCE_PCT = assertDecimalStr("0.05");
const MAX_CLUSTER_TOLERANCE_PCT = assertDecimalStr("5");
const DEFAULT_MIN_TIMEFRAMES = 2;
const MIN_MIN_TIMEFRAMES = 2;
const MAX_MIN_TIMEFRAMES = 3;
const DEFAULT_MAX_BANDS = 8;
const MIN_MAX_BANDS = 1;
const MAX_MAX_BANDS = 30;
const HUNDRED = new FinDecimal("100");

export const CONFLUENCE_BAND_MANIFEST: PluginManifest = {
  id: PLUGIN_CONFLUENCE_BAND_ID,
  version: "0.1.0",
  kind: "structure",
  displayName: "MTF Confluence Bands",
  description:
    "Clusters lookahead-free confirmed swing key levels across multiple timeframes into price confluence bands.",
  paramsSchema: {
    timeframeGroup: {
      type: "enum",
      label: "Timeframe Group",
      description: "Comma-separated set of three timeframes evaluated for confluence.",
      defaultValue: DEFAULT_TIMEFRAME_GROUP,
      options: TIMEFRAME_GROUP_OPTIONS,
    },
    confirmBars: {
      type: "integer",
      label: "Confirmation Bars",
      description: "Number of closed bars required on each side of a swing pivot.",
      defaultValue: DEFAULT_CONFIRM_BARS,
      min: MIN_CONFIRM_BARS,
      max: MAX_CONFIRM_BARS,
    },
    clusterTolerancePct: {
      type: "decimal",
      label: "Cluster Tolerance %",
      description: "Maximum percentage price span allowed within a single confluence band.",
      defaultValue: DEFAULT_CLUSTER_TOLERANCE_PCT,
      min: MIN_CLUSTER_TOLERANCE_PCT,
      max: MAX_CLUSTER_TOLERANCE_PCT,
    },
    minTimeframes: {
      type: "integer",
      label: "Min Timeframes",
      description: "Minimum number of distinct timeframes required in a confluence band.",
      defaultValue: DEFAULT_MIN_TIMEFRAMES,
      min: MIN_MIN_TIMEFRAMES,
      max: MAX_MIN_TIMEFRAMES,
    },
    maxBands: {
      type: "integer",
      label: "Max Bands",
      description: "Maximum number of confluence bands to display.",
      defaultValue: DEFAULT_MAX_BANDS,
      min: MIN_MAX_BANDS,
      max: MAX_MAX_BANDS,
    },
  },
  dataRequirements: {
    extraTimeframes: ["1h", "4h", "1d"],
  },
};

interface NormalizedParams {
  readonly timeframeGroup: ConfluenceTimeframeGroup;
  readonly timeframes: readonly Timeframe[];
  readonly confirmBars: number;
  readonly clusterTolerancePct: DecimalStr;
  readonly minTimeframes: number;
  readonly maxBands: number;
}

function validateIntParam(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got: ${value}`);
  }
}

function resolveAndValidateParams(params: ConfluenceBandParams = {}): NormalizedParams {
  const timeframeGroup = params.timeframeGroup ?? DEFAULT_TIMEFRAME_GROUP;
  if (!(TIMEFRAME_GROUP_OPTIONS as readonly string[]).includes(timeframeGroup)) {
    throw new RangeError(
      `timeframeGroup must be one of ${TIMEFRAME_GROUP_OPTIONS.join(" | ")}, got: ${String(timeframeGroup)}`,
    );
  }
  const confirmBars = params.confirmBars ?? DEFAULT_CONFIRM_BARS;
  validateIntParam("confirmBars", confirmBars, MIN_CONFIRM_BARS, MAX_CONFIRM_BARS);

  const clusterTolerancePct = assertDecimalStr(
    params.clusterTolerancePct ?? DEFAULT_CLUSTER_TOLERANCE_PCT,
  );
  if (
    cmpDec(clusterTolerancePct, MIN_CLUSTER_TOLERANCE_PCT) < 0 ||
    cmpDec(clusterTolerancePct, MAX_CLUSTER_TOLERANCE_PCT) > 0
  ) {
    throw new RangeError(
      `clusterTolerancePct must be between ${MIN_CLUSTER_TOLERANCE_PCT} and ${MAX_CLUSTER_TOLERANCE_PCT}, got: ${clusterTolerancePct}`,
    );
  }

  const minTimeframes = params.minTimeframes ?? DEFAULT_MIN_TIMEFRAMES;
  validateIntParam("minTimeframes", minTimeframes, MIN_MIN_TIMEFRAMES, MAX_MIN_TIMEFRAMES);

  const maxBands = params.maxBands ?? DEFAULT_MAX_BANDS;
  validateIntParam("maxBands", maxBands, MIN_MAX_BANDS, MAX_MAX_BANDS);

  return {
    timeframeGroup,
    timeframes: TIMEFRAME_GROUP_MAP[timeframeGroup],
    confirmBars,
    clusterTolerancePct,
    minTimeframes,
    maxBands,
  };
}

interface PivotCandidate {
  readonly timeframe: Timeframe;
  readonly kind: SwingPivotKind;
  readonly price: DecimalStr;
  readonly tsEvent: number;
  readonly confirmTs: number;
  readonly constituentId: string;
}

interface ConfluenceCluster {
  readonly timeframeCount: number;
  readonly latestConfirmTs: number;
  readonly lowerPrice: DecimalStr;
  readonly overlay: ChartOverlayPrimitive;
}

function isWithinClusterTolerance(
  clusterMinPrice: DecimalStr,
  candidatePrice: DecimalStr,
  tolerancePctDec: InstanceType<typeof FinDecimal>,
): boolean {
  const minDec = new FinDecimal(clusterMinPrice);
  if (minDec.lte("0")) {
    return cmpDec(clusterMinPrice, candidatePrice) === 0;
  }
  const spanPct = new FinDecimal(candidatePrice).minus(minDec).dividedBy(minDec).times(HUNDRED);
  return spanPct.lte(tolerancePctDec);
}

function buildClusterCandidate(
  instrumentId: string,
  orderedTimeframes: readonly Timeframe[],
  members: readonly PivotCandidate[],
  minTimeframes: number,
): ConfluenceCluster | null {
  const distinctTfSet = new Set<Timeframe>(members.map((m) => m.timeframe));
  const participatingTfs = orderedTimeframes.filter((tf) => distinctTfSet.has(tf));
  if (participatingTfs.length < minTimeframes) {
    return null;
  }

  const prices = members.map((m) => m.price);
  const lowerPrice = minDec(prices[0]!, ...prices.slice(1));
  const upperPrice = maxDec(prices[0]!, ...prices.slice(1));

  const byConfirmAsc = members
    .slice()
    .sort((a, b) => a.confirmTs - b.confirmTs || a.tsEvent - b.tsEvent);
  const seenTfs = new Set<Timeframe>();
  let activationConfirmTs = byConfirmAsc[byConfirmAsc.length - 1]!.confirmTs;
  for (const m of byConfirmAsc) {
    seenTfs.add(m.timeframe);
    if (seenTfs.size >= minTimeframes) {
      activationConfirmTs = m.confirmTs;
      break;
    }
  }
  const latestConfirmTs = byConfirmAsc[byConfirmAsc.length - 1]!.confirmTs;

  const constituentIds = members
    .slice()
    .sort(
      (a, b) =>
        orderedTimeframes.indexOf(a.timeframe) - orderedTimeframes.indexOf(b.timeframe) ||
        a.tsEvent - b.tsEvent ||
        a.kind.localeCompare(b.kind),
    )
    .map((m) => m.constituentId);

  const key = `confluence-band:${instrumentId}:${participatingTfs.join("+")}:${lowerPrice}-${upperPrice}`;
  const title = `MTF Confluence [${participatingTfs.join(", ")}] (${lowerPrice}–${upperPrice})`;

  return {
    timeframeCount: participatingTfs.length,
    latestConfirmTs,
    lowerPrice,
    overlay: {
      key,
      kind: "confluence_band",
      title,
      geometry: {
        kind: "confluence_band",
        lowerPrice,
        upperPrice,
        startTs: activationConfirmTs,
        constituentIds,
      },
    },
  };
}

export const confluenceBandPlugin: TalariaPlugin<ConfluenceBandParams, PluginComputedResult> = {
  manifest: CONFLUENCE_BAND_MANIFEST,

  resolveDataRequirements(
    params: ConfluenceBandParams,
    primaryTimeframe: Timeframe,
  ): PluginDataRequirements {
    const normalized = resolveAndValidateParams(params);
    return {
      extraTimeframes: normalized.timeframes.filter((tf) => tf !== primaryTimeframe),
    };
  },

  validateParams(params: ConfluenceBandParams): void {
    resolveAndValidateParams(params);
  },

  compute(
    ctx: PluginReadonlyContext,
    params: ConfluenceBandParams = {},
  ): PluginComputedResult {
    const normalized = resolveAndValidateParams(params);
    const tolDec = new FinDecimal(normalized.clusterTolerancePct);

    const candidates: PivotCandidate[] = [];
    for (const tf of normalized.timeframes) {
      const tfBars = ctx
        .getTimeframeBars(tf)
        .filter((bar) => isBarVisibleInContext(bar, ctx));
      const pivots = findConfirmedSwingPivots(tfBars, normalized.confirmBars);
      for (const pivot of pivots) {
        candidates.push({
          timeframe: tf,
          kind: pivot.kind,
          price: pivot.price,
          tsEvent: pivot.tsEvent,
          confirmTs: pivot.confirmTs,
          constituentId: `swing-${pivot.kind}:${tf}:${pivot.tsEvent}`,
        });
      }
    }

    if (candidates.length === 0) {
      return { overlays: [] };
    }

    candidates.sort(
      (a, b) =>
        cmpDec(a.price, b.price) ||
        a.tsEvent - b.tsEvent ||
        a.timeframe.localeCompare(b.timeframe) ||
        a.kind.localeCompare(b.kind),
    );

    const clusters: PivotCandidate[][] = [];
    let currentCluster: PivotCandidate[] = [candidates[0]!];
    for (let i = 1; i < candidates.length; i += 1) {
      const candidate = candidates[i]!;
      const clusterMinPrice = currentCluster[0]!.price;
      if (isWithinClusterTolerance(clusterMinPrice, candidate.price, tolDec)) {
        currentCluster.push(candidate);
      } else {
        clusters.push(currentCluster);
        currentCluster = [candidate];
      }
    }
    clusters.push(currentCluster);

    const qualified: ConfluenceCluster[] = [];
    for (const members of clusters) {
      const built = buildClusterCandidate(
        ctx.instrument.instrumentId,
        normalized.timeframes,
        members,
        normalized.minTimeframes,
      );
      if (built) {
        qualified.push(built);
      }
    }

    qualified.sort(
      (a, b) =>
        b.timeframeCount - a.timeframeCount ||
        b.latestConfirmTs - a.latestConfirmTs ||
        cmpDec(a.lowerPrice, b.lowerPrice),
    );

    const bounded = qualified
      .slice(0, normalized.maxBands)
      .sort((a, b) => cmpDec(a.lowerPrice, b.lowerPrice));

    return {
      overlays: bounded.map((item) => item.overlay),
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = confluenceBandPlugin;
export default confluenceBandPlugin;
