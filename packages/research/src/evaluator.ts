import {
  DEFAULT_OVERLAY_EXTEND_RIGHT,
  addDec,
  assertDecimalStr,
  cmpDec,
  maxDec,
  minDec,
  subDec,
  type BarRecord,
  type ChartOverlayGeometry,
  type DecimalStr,
  type IndicatorAlertCondition,
} from "@talaria/types";
import type {
  ChartOverlayPrimitive,
  PluginKind,
  PluginSignalEmission,
} from "@talaria/plugin-sdk";
import {
  ZERO_DECIMAL,
  computeMean,
  computeMedian,
  computePctExcursion,
  computeRatio,
  formatFinDecimal,
  interpolateLinePrice,
  toFinDecimal,
  type FinDecimalInstance,
} from "./decimal-stats.js";
import type { ReactionMetricsSummary, ScanHitRecord } from "./types.js";

interface PriceBand {
  readonly low: DecimalStr;
  readonly high: DecimalStr;
  readonly mid: DecimalStr;
}

const BULLISH_HINT_RE = /\b(bullish|swing\s+low|support)\b/i;
const BEARISH_HINT_RE = /\b(bearish|swing\s+high|resistance)\b/i;

function makeBand(a: DecimalStr, b: DecimalStr): PriceBand {
  const low = cmpDec(a, b) <= 0 ? a : b;
  const high = cmpDec(a, b) <= 0 ? b : a;
  const mid = formatFinDecimal(toFinDecimal(low).plus(toFinDecimal(high)).dividedBy("2"));
  return { low, high, mid };
}

function projectStructureBandAtTs(
  geometry: ChartOverlayGeometry,
  targetTs: number,
): PriceBand | null {
  switch (geometry.kind) {
    case "key_level": {
      if (targetTs < geometry.startTs) return null;
      if (geometry.endTs !== undefined && targetTs > geometry.endTs) return null;
      const p = assertDecimalStr(geometry.price);
      return { low: p, high: p, mid: p };
    }
    case "zone":
    case "confluence_band": {
      if (targetTs < geometry.startTs) return null;
      if (geometry.endTs !== undefined && targetTs > geometry.endTs) return null;
      return makeBand(
        assertDecimalStr(geometry.lowerPrice),
        assertDecimalStr(geometry.upperPrice),
      );
    }
    case "trendline": {
      const projected = interpolateLinePrice(
        geometry.start.ts,
        assertDecimalStr(geometry.start.price),
        geometry.end.ts,
        assertDecimalStr(geometry.end.price),
        targetTs,
        geometry.extendRight ?? DEFAULT_OVERLAY_EXTEND_RIGHT,
        geometry.priceScaleMode ?? "linear",
      );
      if (projected === null) return null;
      return { low: projected, high: projected, mid: projected };
    }
    case "channel": {
      const extend = geometry.extendRight ?? DEFAULT_OVERLAY_EXTEND_RIGHT;
      const mode = geometry.priceScaleMode ?? "linear";
      const upper = interpolateLinePrice(
        geometry.upperStart.ts,
        assertDecimalStr(geometry.upperStart.price),
        geometry.upperEnd.ts,
        assertDecimalStr(geometry.upperEnd.price),
        targetTs,
        extend,
        mode,
      );
      const lower = interpolateLinePrice(
        geometry.lowerStart.ts,
        assertDecimalStr(geometry.lowerStart.price),
        geometry.lowerEnd.ts,
        assertDecimalStr(geometry.lowerEnd.price),
        targetTs,
        extend,
        mode,
      );
      if (upper === null || lower === null) return null;
      return makeBand(lower, upper);
    }
    case "annotation":
    case "drawing":
      return null;
  }
}

function computeToleranceAmount(bandMid: DecimalStr, touchTolerancePct: DecimalStr): DecimalStr {
  const midDec = toFinDecimal(bandMid);
  const pctDec = toFinDecimal(touchTolerancePct);
  if (midDec.lte("0") || pctDec.lte("0")) {
    return ZERO_DECIMAL;
  }
  return formatFinDecimal(midDec.times(pctDec).dividedBy("100"));
}

function inferDirectionFromApproach(
  approachClose: DecimalStr,
  band: PriceBand,
  title: string,
): "bullish" | "bearish" {
  if (cmpDec(approachClose, band.high) > 0) {
    return "bullish";
  }
  if (cmpDec(approachClose, band.low) < 0) {
    return "bearish";
  }
  if (BULLISH_HINT_RE.test(title)) {
    return "bullish";
  }
  if (BEARISH_HINT_RE.test(title)) {
    return "bearish";
  }
  return cmpDec(approachClose, band.mid) >= 0 ? "bullish" : "bearish";
}

function barTouchesOrCrossesBand(
  bar: BarRecord,
  prevClose: DecimalStr,
  lowerTol: DecimalStr,
  upperTol: DecimalStr,
): boolean {
  const barLow = assertDecimalStr(bar.low);
  const barHigh = assertDecimalStr(bar.high);
  if (cmpDec(barLow, upperTol) <= 0 && cmpDec(barHigh, lowerTol) >= 0) {
    return true;
  }
  const barClose = assertDecimalStr(bar.close);
  const crossedDown = cmpDec(prevClose, upperTol) > 0 && cmpDec(barClose, lowerTol) < 0;
  const crossedUp = cmpDec(prevClose, lowerTol) < 0 && cmpDec(barClose, upperTol) > 0;
  return crossedDown || crossedUp;
}

function resolveBandOutcome(
  barsFromTouch: readonly BarRecord[],
  side: "bullish" | "bearish",
  getBandAtTs: (ts: number) => PriceBand | null,
  touchTolerancePct: DecimalStr,
): { bounced: boolean; broken: boolean; resolutionTs?: number } {
  for (const bar of barsFromTouch) {
    const band = getBandAtTs(bar.tsEvent);
    if (!band) {
      continue;
    }
    const tol = computeToleranceAmount(band.mid, touchTolerancePct);
    const lowerTol = subDec(band.low, tol);
    const upperTol = addDec(band.high, tol);
    const close = assertDecimalStr(bar.close);

    if (side === "bullish") {
      if (cmpDec(close, lowerTol) < 0) {
        return { bounced: false, broken: true, resolutionTs: bar.tsEvent };
      }
      if (cmpDec(close, upperTol) > 0) {
        return { bounced: true, broken: false, resolutionTs: bar.tsEvent };
      }
    } else {
      if (cmpDec(close, upperTol) > 0) {
        return { bounced: false, broken: true, resolutionTs: bar.tsEvent };
      }
      if (cmpDec(close, lowerTol) < 0) {
        return { bounced: true, broken: false, resolutionTs: bar.tsEvent };
      }
    }
  }
  return { bounced: false, broken: false };
}

function computeDirectionalExcursions(
  entryPrice: DecimalStr,
  direction: "bullish" | "bearish",
  firstBar: BarRecord,
  subsequentBars: readonly BarRecord[],
  useFirstBarExtremes: boolean,
): { mfePct: DecimalStr; maePct: DecimalStr } {
  const entryDec = toFinDecimal(entryPrice);
  if (entryDec.lte("0")) {
    return { mfePct: ZERO_DECIMAL, maePct: ZERO_DECIMAL };
  }

  let bestFavorable: FinDecimalInstance;
  let worstAdverse: FinDecimalInstance;

  if (direction === "bullish") {
    const firstFav = useFirstBarExtremes
      ? assertDecimalStr(firstBar.high)
      : assertDecimalStr(firstBar.close);
    bestFavorable = toFinDecimal(maxDec(entryPrice, firstFav));
    worstAdverse = toFinDecimal(minDec(entryPrice, assertDecimalStr(firstBar.low)));
    for (const bar of subsequentBars) {
      const h = toFinDecimal(assertDecimalStr(bar.high));
      const l = toFinDecimal(assertDecimalStr(bar.low));
      if (h.gt(bestFavorable)) bestFavorable = h;
      if (l.lt(worstAdverse)) worstAdverse = l;
    }
    return {
      mfePct: computePctExcursion(bestFavorable.minus(entryDec), entryDec),
      maePct: computePctExcursion(entryDec.minus(worstAdverse), entryDec),
    };
  }

  const firstFav = useFirstBarExtremes
    ? assertDecimalStr(firstBar.low)
    : assertDecimalStr(firstBar.close);
  bestFavorable = toFinDecimal(minDec(entryPrice, firstFav));
  worstAdverse = toFinDecimal(maxDec(entryPrice, assertDecimalStr(firstBar.high)));
  for (const bar of subsequentBars) {
    const h = toFinDecimal(assertDecimalStr(bar.high));
    const l = toFinDecimal(assertDecimalStr(bar.low));
    if (l.lt(bestFavorable)) bestFavorable = l;
    if (h.gt(worstAdverse)) worstAdverse = h;
  }
  return {
    mfePct: computePctExcursion(entryDec.minus(bestFavorable), entryDec),
    maePct: computePctExcursion(worstAdverse.minus(entryDec), entryDec),
  };
}

export function isEvaluableStructureKind(kind: ChartOverlayPrimitive["kind"]): boolean {
  return (
    kind === "key_level" ||
    kind === "zone" ||
    kind === "trendline" ||
    kind === "channel" ||
    kind === "confluence_band"
  );
}

/**
 * Returns true when a structure overlay projects past `activationTs` so forward bars
 * can meaningfully interact with it (e.g., excludes already-ended non-extending break lines).
 */
export function hasForwardStructureProjection(
  geometry: ChartOverlayGeometry,
  activationTs: number,
): boolean {
  switch (geometry.kind) {
    case "key_level":
    case "zone":
    case "confluence_band":
      return geometry.endTs === undefined || geometry.endTs > activationTs;
    case "trendline":
      return (
        (geometry.extendRight ?? DEFAULT_OVERLAY_EXTEND_RIGHT) ||
        geometry.end.ts > activationTs
      );
    case "channel":
      return (
        (geometry.extendRight ?? DEFAULT_OVERLAY_EXTEND_RIGHT) ||
        (geometry.upperEnd.ts > activationTs && geometry.lowerEnd.ts > activationTs)
      );
    case "annotation":
    case "drawing":
      return false;
  }
}

export interface EvaluateStructureReactionInput {
  readonly pluginId: string;
  readonly pluginKind: PluginKind;
  readonly overlay: ChartOverlayPrimitive;
  readonly activationBar: BarRecord;
  readonly forwardBars: readonly BarRecord[];
  readonly touchTolerancePct: DecimalStr;
}

/**
 * Evaluates forward price reaction (touch, bounce, break-through, MFE, MAE)
 * for a newly activated market structure overlay over `forwardBars`.
 */
export function evaluateStructureOverlayReaction(
  input: EvaluateStructureReactionInput,
): ScanHitRecord {
  const { pluginId, pluginKind, overlay, activationBar, forwardBars, touchTolerancePct } = input;
  const activationBand = projectStructureBandAtTs(overlay.geometry, activationBar.tsEvent);
  const fallbackRefPrice = assertDecimalStr(activationBar.close);
  const activationRefPrice = activationBand?.mid ?? fallbackRefPrice;
  const defaultDirection = inferDirectionFromApproach(
    fallbackRefPrice,
    activationBand ?? { low: fallbackRefPrice, high: fallbackRefPrice, mid: fallbackRefPrice },
    overlay.title,
  );

  const hitId = `${pluginId}:${overlay.key}:${activationBar.tsEvent}`;

  let firstTouchIdx = -1;
  let touchBand: PriceBand | null = null;
  let touchDirection: "bullish" | "bearish" = defaultDirection;
  let prevClose = fallbackRefPrice;

  for (let i = 0; i < forwardBars.length; i += 1) {
    const bar = forwardBars[i]!;
    const band = projectStructureBandAtTs(overlay.geometry, bar.tsEvent);
    if (band) {
      const tol = computeToleranceAmount(band.mid, touchTolerancePct);
      const lowerTol = subDec(band.low, tol);
      const upperTol = addDec(band.high, tol);
      if (barTouchesOrCrossesBand(bar, prevClose, lowerTol, upperTol)) {
        firstTouchIdx = i;
        touchBand = band;
        touchDirection = inferDirectionFromApproach(prevClose, band, overlay.title);
        break;
      }
    }
    prevClose = assertDecimalStr(bar.close);
  }

  if (firstTouchIdx < 0 || !touchBand) {
    return {
      hitId,
      pluginId,
      pluginKind,
      hitKind: "structure",
      key: overlay.key,
      title: overlay.title,
      direction: defaultDirection,
      structureKind: overlay.kind,
      activationTs: activationBar.tsEvent,
      activationAvailableTs: activationBar.tsAvailable,
      referencePrice: activationRefPrice,
      touched: false,
      bounced: false,
      broken: false,
      evaluatedForwardBars: forwardBars.length,
      mfePct: ZERO_DECIMAL,
      maePct: ZERO_DECIMAL,
    };
  }

  const touchBar = forwardBars[firstTouchIdx]!;
  const barsFromTouch = forwardBars.slice(firstTouchIdx);
  const outcome = resolveBandOutcome(
    barsFromTouch,
    touchDirection,
    (ts) => projectStructureBandAtTs(overlay.geometry, ts),
    touchTolerancePct,
  );
  const excursions = computeDirectionalExcursions(
    touchBand.mid,
    touchDirection,
    touchBar,
    forwardBars.slice(firstTouchIdx + 1),
    false,
  );

  return {
    hitId,
    pluginId,
    pluginKind,
    hitKind: "structure",
    key: overlay.key,
    title: overlay.title,
    direction: touchDirection,
    structureKind: overlay.kind,
    activationTs: activationBar.tsEvent,
    activationAvailableTs: activationBar.tsAvailable,
    referencePrice: touchBand.mid,
    touched: true,
    bounced: outcome.bounced,
    broken: outcome.broken,
    touchTs: touchBar.tsEvent,
    ...(outcome.resolutionTs !== undefined ? { resolutionTs: outcome.resolutionTs } : {}),
    evaluatedForwardBars: barsFromTouch.length,
    mfePct: excursions.mfePct,
    maePct: excursions.maePct,
  };
}

function extractSignalStructureBand(signal: PluginSignalEmission): PriceBand | null {
  const meta = signal.metadata;
  if (!meta) return null;
  if (typeof meta.levelPrice === "string") {
    const price = assertDecimalStr(meta.levelPrice);
    return { low: price, high: price, mid: price };
  }
  if (typeof meta.zoneLower === "string" && typeof meta.zoneUpper === "string") {
    return makeBand(assertDecimalStr(meta.zoneLower), assertDecimalStr(meta.zoneUpper));
  }
  return null;
}

export interface EvaluateSignalReactionInput {
  readonly pluginId: string;
  readonly pluginKind: PluginKind;
  readonly signal: PluginSignalEmission;
  readonly activationBar: BarRecord;
  readonly forwardBars: readonly BarRecord[];
  readonly touchTolerancePct: DecimalStr;
}

/**
 * Evaluates forward excursion and bounce/break outcomes for an emitted plugin signal.
 */
export function evaluateSignalEmissionReaction(
  input: EvaluateSignalReactionInput,
): ScanHitRecord {
  const { pluginId, pluginKind, signal, activationBar, forwardBars, touchTolerancePct } = input;
  const entryPrice = assertDecimalStr(signal.price);
  const structureKey =
    typeof signal.metadata?.structureKey === "string"
      ? signal.metadata.structureKey
      : signal.signalName;
  const key = `${signal.signalName}:${structureKey}`;
  const hitId = `${pluginId}:${key}:${signal.tsEvent}`;
  const band = extractSignalStructureBand(signal);
  const eventKind = signal.metadata?.eventKind;

  let mfePct = ZERO_DECIMAL;
  let maePct = ZERO_DECIMAL;
  let bounced = false;
  let broken = false;
  let resolutionTs: number | undefined;

  if (forwardBars.length > 0) {
    if (signal.direction === "neutral") {
      const bull = computeDirectionalExcursions(
        entryPrice,
        "bullish",
        forwardBars[0]!,
        forwardBars.slice(1),
        true,
      );
      const bear = computeDirectionalExcursions(
        entryPrice,
        "bearish",
        forwardBars[0]!,
        forwardBars.slice(1),
        true,
      );
      mfePct = maxDec(bull.mfePct, bear.mfePct);
      maePct = minDec(bull.maePct, bear.maePct);
    } else {
      const excursions = computeDirectionalExcursions(
        entryPrice,
        signal.direction,
        forwardBars[0]!,
        forwardBars.slice(1),
        true,
      );
      mfePct = excursions.mfePct;
      maePct = excursions.maePct;
    }

    if (eventKind === "break") {
      broken = true;
      resolutionTs = activationBar.tsEvent;
    } else if (band && signal.direction !== "neutral") {
      const outcome = resolveBandOutcome(
        forwardBars,
        signal.direction,
        () => band,
        touchTolerancePct,
      );
      bounced = outcome.bounced;
      broken = outcome.broken;
      resolutionTs = outcome.resolutionTs;
    } else if (signal.direction !== "neutral") {
      const lastClose = assertDecimalStr(forwardBars[forwardBars.length - 1]!.close);
      if (
        (signal.direction === "bullish" && cmpDec(lastClose, entryPrice) > 0) ||
        (signal.direction === "bearish" && cmpDec(lastClose, entryPrice) < 0)
      ) {
        bounced = true;
        resolutionTs = forwardBars[forwardBars.length - 1]!.tsEvent;
      }
    }
  } else if (eventKind === "break") {
    broken = true;
    resolutionTs = activationBar.tsEvent;
  }

  return {
    hitId,
    pluginId,
    pluginKind,
    hitKind: "signal",
    key,
    title: signal.signalName,
    direction: signal.direction,
    activationTs: signal.tsEvent,
    activationAvailableTs: activationBar.tsAvailable,
    referencePrice: entryPrice,
    touched: true,
    bounced,
    broken,
    touchTs: activationBar.tsEvent,
    ...(resolutionTs !== undefined ? { resolutionTs } : {}),
    evaluatedForwardBars: forwardBars.length,
    mfePct,
    maePct,
  };
}

export interface EvaluateIndicatorConditionReactionInput {
  readonly pluginId: string;
  readonly pluginKind: PluginKind;
  readonly conditionKey: string;
  readonly title: string;
  readonly condition: IndicatorAlertCondition;
  readonly activationBar: BarRecord;
  readonly forwardBars: readonly BarRecord[];
}

/**
 * Evaluates forward excursion (MFE/MAE) and directional follow-through for a triggered
 * `indicator_condition` evaluated strictly on closed bar (`on_bar_close`).
 */
export function evaluateIndicatorConditionReaction(
  input: EvaluateIndicatorConditionReactionInput,
): ScanHitRecord {
  const {
    pluginId,
    pluginKind,
    conditionKey,
    title,
    condition,
    activationBar,
    forwardBars,
  } = input;
  const direction: "bullish" | "bearish" =
    condition.op === "cross_above" || condition.op === "gt" ? "bullish" : "bearish";
  const entryPrice = assertDecimalStr(activationBar.close);
  const hitId = `${pluginId}:${conditionKey}:${activationBar.tsEvent}`;

  let mfePct = ZERO_DECIMAL;
  let maePct = ZERO_DECIMAL;
  let bounced = false;
  let resolutionTs: number | undefined;

  if (forwardBars.length > 0) {
    const excursions = computeDirectionalExcursions(
      entryPrice,
      direction,
      forwardBars[0]!,
      forwardBars.slice(1),
      true,
    );
    mfePct = excursions.mfePct;
    maePct = excursions.maePct;

    const lastClose = assertDecimalStr(forwardBars[forwardBars.length - 1]!.close);
    if (
      (direction === "bullish" && cmpDec(lastClose, entryPrice) > 0) ||
      (direction === "bearish" && cmpDec(lastClose, entryPrice) < 0)
    ) {
      bounced = true;
      resolutionTs = forwardBars[forwardBars.length - 1]!.tsEvent;
    }
  }

  return {
    hitId,
    pluginId,
    pluginKind,
    hitKind: "signal",
    key: conditionKey,
    title,
    direction,
    activationTs: activationBar.tsEvent,
    activationAvailableTs: activationBar.tsAvailable,
    referencePrice: entryPrice,
    touched: true,
    bounced,
    broken: false,
    touchTs: activationBar.tsEvent,
    ...(resolutionTs !== undefined ? { resolutionTs } : {}),
    evaluatedForwardBars: forwardBars.length,
    mfePct,
    maePct,
  };
}

/**
 * Computes aggregate reaction statistics (rates and MFE/MAE) using decimal.js exclusively.
 */
export function summarizeHits(hits: readonly ScanHitRecord[]): ReactionMetricsSummary {
  const totalEvents = hits.length;
  let touches = 0;
  let bounces = 0;
  let breaks = 0;

  const mfeValues: DecimalStr[] = [];
  const maeValues: DecimalStr[] = [];

  for (const hit of hits) {
    if (hit.touched) {
      touches += 1;
    }
    if (hit.bounced) {
      bounces += 1;
    }
    if (hit.broken) {
      breaks += 1;
    }
    if (hit.touched && hit.evaluatedForwardBars > 0) {
      mfeValues.push(hit.mfePct);
      maeValues.push(hit.maePct);
    }
  }

  return {
    totalEvents,
    evaluatedCount: mfeValues.length,
    touches,
    bounces,
    breaks,
    touchRate: computeRatio(touches, totalEvents),
    bounceRate: computeRatio(bounces, touches),
    breakRate: computeRatio(breaks, touches),
    meanMfePct: computeMean(mfeValues),
    medianMfePct: computeMedian(mfeValues),
    meanMaePct: computeMean(maeValues),
    medianMaePct: computeMedian(maeValues),
  };
}
