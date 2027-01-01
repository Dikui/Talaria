import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AgentReplayDecisionInputSchema,
  AgentReplayRequestSchema,
  AgentReplaySessionRecordSchema,
  AgentReplaySessionSummarySchema,
  NOOP_HEALTH_READER,
  assertDecimalStr,
  resolveBacktestAvailabilityMode,
  type BacktestAvailabilityMode,
  type AgentReplayActionType,
  type AgentReplayBaselineComparison,
  type AgentReplayDecisionInput,
  type AgentReplayExecutionOutcome,
  type AgentReplayHigherTfStructure,
  type AgentReplayKeyLevel,
  type AgentReplayKeyLevelRole,
  type AgentReplayKeyLevelSource,
  type AgentReplayMonteCarloSummary,
  type AgentReplayProgress,
  type AgentReplayRegimeContext,
  type AgentReplayRegimeLabel,
  type AgentReplayRequest,
  type AgentReplayRunResult,
  type AgentReplaySessionRecord,
  type AgentReplaySessionStatus,
  type AgentReplaySessionSummary,
  type AgentReplayTraceEntry,
  type AgentReplayTrendBias,
  type AgentReplayTriggerMode,
  type AgentReplayWakeupBar,
  type AgentReplayWakeupPacket,
  type AgentReplayWakeupPosition,
  type BacktestEquityPoint,
  type BacktestReport,
  type BacktestRequest,
  type BacktestTradeExitFill,
  type BacktestTradeRecord,
  type BarRecord,
  type DecimalStr,
  type ExecutionOrder,
  type HistoricalRangeDataset,
  type Instrument,
  type PositionRound,
  type ResearchCoverageWarning,
  type SubAccountConfig,
  type Timeframe,
  type TradeDirection,
  type TradePlanPayload,
} from "@talaria/types";
import {
  PluginRegistry,
  PositionRoundMachine,
  TwoPhaseLedger,
  calculateIsolatedLiquidationPrice,
  calculateUnrealizedPnl,
  createDefaultSubAccountConfig,
  dec,
  evaluateRiskPipeline,
  fmtDec,
  resolveExecutionInstrumentSpec,
  roundDownToStep,
  roundPriceToTick,
  shouldTriggerIsolatedLiquidation,
  ZERO_DEC,
} from "@talaria/core";
import {
  createPluginReadonlyContext,
  detectMarketStructureBreaks,
  findConfirmedSwingPivots,
} from "@talaria/plugin-sdk";
import { barCloseTs, timeframeToMs } from "@talaria/data-foundation";
import { resolveIndicatorConditionsPlan } from "../indicator-condition.js";
import { createSeededPrng } from "../synthetic-noise.js";
import {
  BacktestEngine,
  STRICT_PIT_REALTIME_GRACE_MS,
  StrictPitUnverifiableError,
  applyDelayedFundingAdjustmentsToTrades,
  applyFundingSettlementWindow,
  buildEarliestAvailByEventTs,
  closeProtectiveStopIntervalByOrderId,
  closeProtectiveStopIntervals,
  collectBarMarkSamples,
  computeAtrDecimal,
  getBacktestAvailabilityAssumption,
  getRoundStateAtTs,
  isLiquidationSampleInterceptedByStop,
  normalizeHistoricalBackfillDataset,
  recordProtectiveStopInterval,
  recordRoundStateSnapshot,
  recordSettledExecBar,
  resolveEventClockDelayMs,
  resolveExecBarAtMarkSample,
  resolveStrictDecisionCutoffTs,
  resolveStrictPitMaxDelayMs,
  type FundingBoundarySnapshot,
  type ObservableMarkSample,
  type PreloadedRawHistoricalDataset,
  type ProtectiveStopInterval,
  type RoundStateSnapshot,
  type SettledExecBarSnapshot,
} from "./backtest-engine.js";
import { BacktestMatchingAdapter, type BacktestSimulatedFill } from "./honest-matching-adapter.js";
import { computeBacktestMetrics, computeSixDimWaterfall } from "./metrics-waterfall.js";
import { PitBarTimeline, getEffectiveAvailableTs } from "./pit-timeline.js";

const DEFAULT_MAX_REPLAY_SESSIONS = 50;
const ANONYMIZED_EPOCH_START_MS = 946_684_800_000; // 2000-01-01T00:00:00.000Z

export class AgentReplayNotFoundError extends Error {
  readonly code = "NOT_FOUND";
  constructor(sessionId: string) {
    super(`Agent replay session not found: ${sessionId}`);
    this.name = "AgentReplayNotFoundError";
  }
}

export class AgentReplayConflictError extends Error {
  readonly code = "CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "AgentReplayConflictError";
  }
}

export class AgentReplayCancelledError extends Error {
  constructor(message = "Agent replay session cancelled") {
    super(message);
    this.name = "AgentReplayCancelledError";
  }
}

/**
 * Strips any API key from llmEndpoint before storing or returning session records.
 */
export function sanitizeAgentReplayRequest(request: AgentReplayRequest): AgentReplayRequest {
  if (!request.llmEndpoint) {
    return request;
  }
  const { apiKey: _strippedKey, ...safeEndpoint } = request.llmEndpoint;
  return {
    ...request,
    llmEndpoint: safeEndpoint,
  };
}

function stableDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function normalizeLlmEndpointUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    const p = parsed.pathname.replace(/\/+$/, "");
    if (p === "" || p === "/v1") {
      parsed.pathname = `${p}/chat/completions`;
      return parsed.toString();
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

interface RoundAnalyticsState {
  readonly signalRefPrice: DecimalStr;
  readonly initialStopLossPrice: DecimalStr;
  readonly plannedRiskAmount: DecimalStr;
  grossTheoreticalPnl: ReturnType<typeof dec>;
  latencyDriftCost: ReturnType<typeof dec>;
  slippageCost: ReturnType<typeof dec>;
  bestHigh: ReturnType<typeof dec>;
  worstLow: ReturnType<typeof dec>;
  lastExitPrice: DecimalStr;
  exitReason: string;
  readonly exitFills: BacktestTradeExitFill[];
}

interface PendingStopUpdate {
  readonly roundId: string;
  readonly newStopLossPrice: DecimalStr;
  readonly eligibleTs: number;
}

export interface PriceTimeTransform {
  readonly anonymized: boolean;
  readonly displaySymbol: string;
  readonly toDisplayPrice: (realPrice: DecimalStr) => DecimalStr;
  readonly toDisplayQty: (realQty: DecimalStr) => DecimalStr;
  readonly toDisplayPnl: (realPnl: DecimalStr) => DecimalStr;
  readonly fromDisplayPrice: (
    displayPrice: DecimalStr,
    tick: DecimalStr,
    rounding?: "nearest" | "floor" | "ceil",
  ) => DecimalStr;
  readonly toDisplayTs: (realTs: number) => number;
}

export function resolveAgentReplayWarmupBars(
  totalBars: number,
  requestedWarmupBars: number | undefined,
): number {
  const defaultWarmup = totalBars > 15 ? 10 : Math.max(0, Math.floor(totalBars / 5));
  return Math.min(Math.max(0, totalBars - 2), requestedWarmupBars ?? defaultWarmup);
}

function createPriceTimeTransform(
  request: AgentReplayRequest,
  firstClose: DecimalStr,
): PriceTimeTransform {
  if (!request.anonymize?.enabled) {
    return {
      anonymized: false,
      displaySymbol: request.instrumentId,
      toDisplayPrice: (p) => p,
      toDisplayQty: (q) => q,
      toDisplayPnl: (p) => p,
      fromDisplayPrice: (p, tick, rounding = "nearest") =>
        roundPriceToTick(dec(p), tick, rounding),
      toDisplayTs: (ts) => ts,
    };
  }

  const aliasSymbol = request.anonymize.aliasSymbol ?? "ASSET-A";
  const normBase = dec(request.anonymize.normalizePriceBase ?? assertDecimalStr("100"));
  const firstDec = dec(firstClose);
  const priceScale = firstDec.gt("0") ? normBase.dividedBy(firstDec) : dec("1");
  const rawTimeShiftMs =
    request.anonymize.timeOffsetMs !== undefined
      ? request.anonymize.timeOffsetMs
      : ANONYMIZED_EPOCH_START_MS - request.startTs;
  const timeShiftMs = rawTimeShiftMs === 0 ? -365 * 86_400_000 : rawTimeShiftMs;

  return {
    anonymized: true,
    displaySymbol: aliasSymbol,
    toDisplayPrice: (realPrice) =>
      fmtDec(dec(realPrice).times(priceScale).toDecimalPlaces(6)),
    // Scale display qty inversely to priceScale so displayQty * (displayMark - displayEntry) === displayUnrealizedPnl
    // and notional/equity/initialRiskAmount stay in matching normalized units without leaking priceScale.
    toDisplayQty: (realQty) =>
      priceScale.gt("0")
        ? fmtDec(dec(realQty).dividedBy(priceScale).toDecimalPlaces(6))
        : realQty,
    toDisplayPnl: (realPnl) => fmtDec(dec(realPnl).toDecimalPlaces(4)),
    fromDisplayPrice: (displayPrice, tick, rounding = "nearest") => {
      const unscaled = priceScale.gt("0")
        ? dec(displayPrice).dividedBy(priceScale)
        : dec(displayPrice);
      return roundPriceToTick(unscaled, tick, rounding);
    },
    toDisplayTs: (realTs) => realTs + timeShiftMs,
  };
}

function regimeLabelForCode(code: number): AgentReplayRegimeLabel {
  switch (code) {
    case 2:
      return "TREND_EXPANSION";
    case 1:
      return "TREND_MODERATE";
    case -1:
      return "COMPRESSION";
    case -2:
      return "WHIPSAW_CHOP";
    default:
      return "WIDE_RANGE";
  }
}

function resolveHigherTimeframe(tf: Timeframe): Timeframe | null {
  switch (tf) {
    case "1m":
      return "15m";
    case "3m":
    case "5m":
    case "15m":
      return "1h";
    case "30m":
    case "1h":
      return "4h";
    case "2h":
    case "4h":
      return "1d";
    default:
      return null;
  }
}

/**
 * Evaluates strictly causal `indicator.market-regime` across closed bars and indexes
 * each bar's discrete regime state, BFTR, cleanliness score, and volatility ratio by `tsEvent`.
 */
function computeCausalRegimeMap(
  registry: PluginRegistry,
  bars: readonly BarRecord[],
  instrument: Instrument,
  timeframe: Timeframe,
  availabilityMode: BacktestAvailabilityMode = "event_clock",
): ReadonlyMap<number, AgentReplayRegimeContext> {
  const out = new Map<number, AgentReplayRegimeContext>();
  const plugin = registry.get("indicator.market-regime");
  if (!plugin || bars.length === 0) {
    return out;
  }
  const closedOrdered = bars
    .filter((b) => b.isClosed)
    .slice()
    .sort((a, b) => a.tsEvent - b.tsEvent);
  if (closedOrdered.length === 0) {
    return out;
  }

  let maxAvail = 0;
  for (const b of closedOrdered) {
    const avail = getEffectiveAvailableTs(b, availabilityMode);
    if (avail > maxAvail) maxAvail = avail;
    const closeTs = barCloseTs(b.tsEvent, timeframe);
    if (closeTs > maxAvail) maxAvail = closeTs;
  }

  const validatedParams = registry.validateParams(plugin.manifest.id, {});
  const ctx = createPluginReadonlyContext(
    {
      instrument,
      timeframe,
      cutoffTs: maxAvail,
      bars: closedOrdered,
      derivatives: [],
    },
    { useSourceTsAvailable: availabilityMode === "strict_pit" },
  );
  const computed = plugin.compute(ctx, validatedParams);
  const series = computed.series;
  if (!series) {
    return out;
  }

  const bftrByTs = new Map<number, DecimalStr>();
  const cleanByTs = new Map<number, DecimalStr>();
  const vrByTs = new Map<number, DecimalStr>();
  for (const pt of series.bftr ?? []) {
    if (pt.value !== null) bftrByTs.set(pt.tsEvent, pt.value);
  }
  for (const pt of series.cleanScore ?? []) {
    if (pt.value !== null) cleanByTs.set(pt.tsEvent, pt.value);
  }
  for (const pt of series.volRatio ?? []) {
    if (pt.value !== null) vrByTs.set(pt.tsEvent, pt.value);
  }

  for (const pt of series.regimeCode ?? []) {
    if (pt.value === null) continue;
    const code = Math.max(-2, Math.min(2, Math.round(Number(pt.value))));
    out.set(pt.tsEvent, {
      timeframe,
      regimeCode: code,
      regimeLabel: regimeLabelForCode(code),
      bftr: bftrByTs.get(pt.tsEvent) ?? assertDecimalStr("0"),
      cleanScore: cleanByTs.get(pt.tsEvent) ?? assertDecimalStr("0"),
      volRatio: vrByTs.get(pt.tsEvent) ?? assertDecimalStr("1"),
    });
  }
  return out;
}

interface RawKeyLevelCandidate {
  readonly timeframe: Timeframe;
  readonly source: AgentReplayKeyLevelSource;
  readonly rawPrice: DecimalStr;
  readonly role: AgentReplayKeyLevelRole;
  readonly distPct: ReturnType<typeof dec>;
  readonly absDistPct: ReturnType<typeof dec>;
  readonly touchCount?: number;
  readonly barsAgo?: number;
}

const KEY_LEVEL_SOURCE_PRIORITY: Readonly<Record<AgentReplayKeyLevelSource, number>> = {
  swing_high: 0,
  swing_low: 0,
  range_high: 1,
  range_low: 1,
  range_mid: 2,
};

function countCausalLevelTouches(
  bars: readonly BarRecord[],
  levelDec: ReturnType<typeof dec>,
): number {
  const upper = levelDec.times("1.0035");
  const lower = levelDec.times("0.9965");
  let touches = 0;
  for (const b of bars) {
    if (dec(b.low).lte(upper) && dec(b.high).gte(lower)) {
      touches += 1;
    }
  }
  return Math.max(1, touches);
}

function appendTimeframeLevelCandidates(params: {
  readonly bars: readonly BarRecord[];
  readonly timeframe: Timeframe;
  readonly minBarsForRange: number;
  readonly curPriceDec: ReturnType<typeof dec>;
  readonly out: RawKeyLevelCandidate[];
}): void {
  const { bars, timeframe, minBarsForRange, curPriceDec, out } = params;
  const closedBars = bars.filter((b) => b.isClosed).slice().sort((a, b) => a.tsEvent - b.tsEvent);
  if (closedBars.length === 0) return;

  const pushCandidate = (
    source: AgentReplayKeyLevelSource,
    rawPrice: DecimalStr,
    touchCount?: number,
    barsAgo?: number,
  ): void => {
    const pDec = dec(rawPrice);
    if (!pDec.gt("0")) return;
    const distPct = pDec.minus(curPriceDec).dividedBy(curPriceDec).times(dec("100"));
    const absDistPct = distPct.abs();
    const role: AgentReplayKeyLevelRole = absDistPct.lte("0.15")
      ? "pivot"
      : pDec.gt(curPriceDec)
        ? "resistance"
        : "support";
    out.push({
      timeframe,
      source,
      rawPrice,
      role,
      distPct,
      absDistPct,
      ...(touchCount !== undefined ? { touchCount } : {}),
      ...(barsAgo !== undefined ? { barsAgo } : {}),
    });
  };

  if (closedBars.length >= 7) {
    const pivots = findConfirmedSwingPivots(closedBars, 3);
    for (const p of pivots) {
      const pDec = dec(p.price);
      const barsAgo = Math.max(0, closedBars.length - 1 - p.pivotIndex);
      if (p.kind === "high") {
        let firstBreakIdx = -1;
        for (let j = p.pivotIndex + 1; j < closedBars.length; j += 1) {
          if (dec(closedBars[j]!.close).gt(pDec)) {
            firstBreakIdx = j;
            break;
          }
        }
        if (firstBreakIdx === -1) {
          const touches = countCausalLevelTouches(closedBars.slice(p.pivotIndex), pDec);
          pushCandidate("swing_high", p.price, touches, barsAgo);
        } else if (firstBreakIdx >= closedBars.length - 10 && pDec.lt(curPriceDec)) {
          const touches = countCausalLevelTouches(closedBars.slice(p.pivotIndex), pDec);
          pushCandidate("swing_high", p.price, touches, barsAgo);
        }
      } else {
        let firstBreakIdx = -1;
        for (let j = p.pivotIndex + 1; j < closedBars.length; j += 1) {
          if (dec(closedBars[j]!.close).lt(pDec)) {
            firstBreakIdx = j;
            break;
          }
        }
        if (firstBreakIdx === -1) {
          const touches = countCausalLevelTouches(closedBars.slice(p.pivotIndex), pDec);
          pushCandidate("swing_low", p.price, touches, barsAgo);
        } else if (firstBreakIdx >= closedBars.length - 10 && pDec.gt(curPriceDec)) {
          const touches = countCausalLevelTouches(closedBars.slice(p.pivotIndex), pDec);
          pushCandidate("swing_low", p.price, touches, barsAgo);
        }
      }
    }
  }

  if (closedBars.length > minBarsForRange) {
    const priorBars = closedBars.slice(0, -1);
    const recent = priorBars.slice(-20);
    let rHigh = dec(recent[0]!.high);
    let rLow = dec(recent[0]!.low);
    for (const b of recent) {
      const h = dec(b.high);
      const l = dec(b.low);
      if (h.gt(rHigh)) rHigh = h;
      if (l.lt(rLow)) rLow = l;
    }
    const rMid = rHigh.plus(rLow).dividedBy(dec("2"));
    if (rHigh.gt(curPriceDec)) {
      pushCandidate("range_high", fmtDec(rHigh), countCausalLevelTouches(recent, rHigh), 0);
    }
    if (rLow.lt(curPriceDec)) {
      pushCandidate("range_low", fmtDec(rLow), countCausalLevelTouches(recent, rLow), 0);
    }
    if (curPriceDec.lt(rHigh) && curPriceDec.gt(rLow)) {
      pushCandidate("range_mid", fmtDec(rMid), countCausalLevelTouches(recent, rMid), 0);
    }
  }
}

function extractCausalKeyLevelsWithRaw(params: {
  readonly baseBars: readonly BarRecord[];
  readonly barIndex: number;
  readonly baseTf: Timeframe;
  readonly htfBars: readonly BarRecord[];
  readonly htfTf: Timeframe | null;
  readonly barEndTs: number;
  readonly availCutoffTs?: number;
  readonly curPrice: DecimalStr;
  readonly transform: PriceTimeTransform;
  readonly availabilityMode?: BacktestAvailabilityMode;
}): {
  readonly raw: readonly RawKeyLevelCandidate[];
  readonly levels: readonly AgentReplayKeyLevel[];
} {
  const {
    baseBars,
    barIndex,
    baseTf,
    htfBars,
    htfTf,
    barEndTs,
    availCutoffTs = barEndTs,
    curPrice,
    transform,
    availabilityMode = "event_clock",
  } = params;
  const curPriceDec = dec(curPrice);
  if (!curPriceDec.gt("0")) return { raw: [], levels: [] };

  const visibleBase = baseBars
    .slice(0, barIndex + 1)
    .filter((b) => b.isClosed && getEffectiveAvailableTs(b, availabilityMode) <= availCutoffTs);
  const rawCandidates: RawKeyLevelCandidate[] = [];
  appendTimeframeLevelCandidates({
    bars: visibleBase,
    timeframe: baseTf,
    minBarsForRange: 6,
    curPriceDec,
    out: rawCandidates,
  });

  if (htfTf !== null && htfBars.length > 0) {
    const visibleHtf = htfBars.filter(
      (b) =>
        b.isClosed &&
        barCloseTs(b.tsEvent, htfTf) <= barEndTs &&
        getEffectiveAvailableTs(b, availabilityMode) <= availCutoffTs,
    );
    appendTimeframeLevelCandidates({
      bars: visibleHtf,
      timeframe: htfTf,
      minBarsForRange: 4,
      curPriceDec,
      out: rawCandidates,
    });
  }

  // Deduplicate nearby levels within 0.35% on the same timeframe
  const deduped: RawKeyLevelCandidate[] = [];
  for (const tf of htfTf ? [htfTf, baseTf] : [baseTf]) {
    const tfCands = rawCandidates
      .filter((c) => c.timeframe === tf)
      .sort((a, b) => {
        const cmpDist = a.absDistPct.cmp(b.absDistPct);
        if (cmpDist !== 0) return cmpDist;
        return KEY_LEVEL_SOURCE_PRIORITY[a.source] - KEY_LEVEL_SOURCE_PRIORITY[b.source];
      });
    const keptForTf: RawKeyLevelCandidate[] = [];
    for (const c of tfCands) {
      const cPrice = dec(c.rawPrice);
      const tooClose = keptForTf.some((k) =>
        cPrice.minus(dec(k.rawPrice)).abs().dividedBy(curPriceDec).lte("0.0035"),
      );
      if (!tooClose) {
        keptForTf.push(c);
        deduped.push(c);
      }
    }
  }

  deduped.sort((a, b) => a.absDistPct.cmp(b.absDistPct));
  const selected: RawKeyLevelCandidate[] = [];
  const pickedSet = new Set<RawKeyLevelCandidate>();
  const pickBucket = (predicate: (c: RawKeyLevelCandidate) => boolean, limit: number): void => {
    let taken = 0;
    for (const c of deduped) {
      if (pickedSet.has(c) || !predicate(c)) continue;
      pickedSet.add(c);
      selected.push(c);
      taken += 1;
      if (taken >= limit || selected.length >= 8) break;
    }
  };

  if (htfTf) {
    pickBucket((c) => c.timeframe === htfTf && c.role === "support", 2);
    pickBucket((c) => c.timeframe === htfTf && c.role === "resistance", 2);
  }
  pickBucket((c) => c.timeframe === baseTf && c.role === "support", 2);
  pickBucket((c) => c.timeframe === baseTf && c.role === "resistance", 2);
  pickBucket(() => true, 8);

  selected.sort((a, b) => a.absDistPct.cmp(b.absDistPct));
  const topRaw = selected.slice(0, 8);
  const levels = topRaw.map((c) => ({
    timeframe: c.timeframe,
    source: c.source,
    role: c.role,
    price: transform.toDisplayPrice(c.rawPrice),
    distancePct: fmtDec(c.distPct.toDecimalPlaces(2)),
    ...(c.touchCount !== undefined ? { touchCount: c.touchCount } : {}),
    ...(c.barsAgo !== undefined ? { barsAgo: c.barsAgo } : {}),
  }));
  return { raw: topRaw, levels };
}

/**
 * Extracts strictly causal multi-timeframe swing pivots and closed range boundaries,
 * deduplicates nearby levels per timeframe, and projects prices through `transform.toDisplayPrice`.
 */
export function extractCausalKeyLevels(params: {
  readonly baseBars: readonly BarRecord[];
  readonly barIndex: number;
  readonly baseTf: Timeframe;
  readonly htfBars: readonly BarRecord[];
  readonly htfTf: Timeframe | null;
  readonly barEndTs: number;
  readonly availCutoffTs?: number;
  readonly curPrice: DecimalStr;
  readonly transform: PriceTimeTransform;
  readonly availabilityMode?: BacktestAvailabilityMode;
}): readonly AgentReplayKeyLevel[] {
  return extractCausalKeyLevelsWithRaw(params).levels;
}

/**
 * Extracts strictly causal directional structure summary (BOS/CHoCH, swings, EMA20 slope, trendBias)
 * from closed higher-timeframe bars and projects prices through `transform.toDisplayPrice`.
 */
export function computeCausalHigherTfStructure(params: {
  readonly htfBars: readonly BarRecord[];
  readonly htfTf: Timeframe;
  readonly barEndTs: number;
  readonly availCutoffTs?: number;
  readonly transform: PriceTimeTransform;
  readonly availabilityMode?: BacktestAvailabilityMode;
}): AgentReplayHigherTfStructure | undefined {
  const {
    htfBars,
    htfTf,
    barEndTs,
    availCutoffTs = barEndTs,
    transform,
    availabilityMode = "event_clock",
  } = params;
  const visibleHtf = htfBars
    .filter(
      (b) =>
        b.isClosed &&
        barCloseTs(b.tsEvent, htfTf) <= barEndTs &&
        getEffectiveAvailableTs(b, availabilityMode) <= availCutoffTs,
    )
    .slice()
    .sort((a, b) => a.tsEvent - b.tsEvent);
  if (visibleHtf.length === 0) {
    return undefined;
  }

  const period = Math.min(20, visibleHtf.length);
  const alpha = dec("2").dividedBy(dec(String(period + 1)));
  const oneMinusAlpha = dec("1").minus(alpha);
  const emaValues: Array<ReturnType<typeof dec>> = [];
  for (let i = 0; i < visibleHtf.length; i += 1) {
    const closeDec = dec(visibleHtf[i]!.close);
    if (i === 0) {
      emaValues.push(closeDec);
    } else {
      emaValues.push(closeDec.times(alpha).plus(emaValues[i - 1]!.times(oneMinusAlpha)));
    }
  }
  const emaNow = emaValues[emaValues.length - 1]!;
  let emaSlopeDec: ReturnType<typeof dec> | undefined;
  if (emaValues.length >= 6) {
    const ema5Ago = emaValues[emaValues.length - 6]!;
    if (ema5Ago.gt("0")) {
      emaSlopeDec = emaNow.minus(ema5Ago).dividedBy(ema5Ago).times(dec("100"));
    }
  }

  let lastBreakKind: "bos" | "choch" | undefined;
  let lastBreakDirection: "bullish" | "bearish" | undefined;
  let lastBreakLevelRaw: DecimalStr | undefined;
  let recentSwingHighRaw: DecimalStr | undefined;
  let recentSwingLowRaw: DecimalStr | undefined;

  if (visibleHtf.length >= 5) {
    const confirmBars = visibleHtf.length >= 7 ? 3 : 2;
    const pivots = findConfirmedSwingPivots(visibleHtf, confirmBars);
    for (let i = pivots.length - 1; i >= 0; i -= 1) {
      const p = pivots[i]!;
      if (p.kind === "high" && recentSwingHighRaw === undefined) {
        recentSwingHighRaw = p.price;
      } else if (p.kind === "low" && recentSwingLowRaw === undefined) {
        recentSwingLowRaw = p.price;
      }
      if (recentSwingHighRaw !== undefined && recentSwingLowRaw !== undefined) {
        break;
      }
    }
    const breaks = detectMarketStructureBreaks(visibleHtf, confirmBars);
    const lastBreak = breaks[breaks.length - 1];
    if (lastBreak) {
      lastBreakKind = lastBreak.breakKind;
      lastBreakDirection = lastBreak.direction;
      lastBreakLevelRaw = lastBreak.levelPrice;
    }
  }

  const lastClose = dec(visibleHtf[visibleHtf.length - 1]!.close);
  let trendBias: AgentReplayTrendBias = "range";
  if (lastBreakDirection) {
    trendBias = lastBreakDirection;
    if (lastBreakDirection === "bullish") {
      if (recentSwingLowRaw !== undefined && lastClose.lt(dec(recentSwingLowRaw))) {
        trendBias = "bearish";
      } else if (lastClose.lt(emaNow) && emaSlopeDec !== undefined && emaSlopeDec.lt("-1.0")) {
        trendBias = "range";
      }
    } else if (recentSwingHighRaw !== undefined && lastClose.gt(dec(recentSwingHighRaw))) {
      trendBias = "bullish";
    } else if (lastClose.gt(emaNow) && emaSlopeDec !== undefined && emaSlopeDec.gt("1.0")) {
      trendBias = "range";
    }
  } else if (visibleHtf.length >= 6 && emaSlopeDec !== undefined) {
    if (lastClose.gt(emaNow) && emaSlopeDec.gt("0.8")) {
      trendBias = "bullish";
    } else if (lastClose.lt(emaNow) && emaSlopeDec.lt("-0.8")) {
      trendBias = "bearish";
    }
  }

  if (visibleHtf.length >= 8 && (trendBias === "bearish" || trendBias === "bullish")) {
    const tail6 = visibleHtf.slice(-6);
    const prior = visibleHtf.slice(-Math.min(12, visibleHtf.length), -6);
    if (prior.length > 0) {
      let tail6High = dec(tail6[0]!.high);
      let tail6Low = dec(tail6[0]!.low);
      let tail6MinClose = dec(tail6[0]!.close);
      let tail6MaxClose = dec(tail6[0]!.close);
      for (const b of tail6) {
        const h = dec(b.high);
        const l = dec(b.low);
        const c = dec(b.close);
        if (h.gt(tail6High)) tail6High = h;
        if (l.lt(tail6Low)) tail6Low = l;
        if (c.lt(tail6MinClose)) tail6MinClose = c;
        if (c.gt(tail6MaxClose)) tail6MaxClose = c;
      }
      const tail6Mid = tail6High.plus(tail6Low).dividedBy(dec("2"));
      let priorMinLow = dec(prior[0]!.low);
      let priorMaxHigh = dec(prior[0]!.high);
      for (const b of prior) {
        const h = dec(b.high);
        const l = dec(b.low);
        if (l.lt(priorMinLow)) priorMinLow = l;
        if (h.gt(priorMaxHigh)) priorMaxHigh = h;
      }
      const tail6Open = dec(tail6[0]!.open);
      const net6Pct = tail6Open.gt("0")
        ? lastClose.minus(tail6Open).dividedBy(tail6Open).times(dec("100"))
        : dec("0");
      if (
        trendBias === "bearish" &&
        tail6MinClose.gte(priorMinLow) &&
        (lastClose.gte(tail6Mid) || net6Pct.gte("-2"))
      ) {
        trendBias = "range";
      } else if (
        trendBias === "bullish" &&
        tail6MaxClose.lte(priorMaxHigh) &&
        (lastClose.lte(tail6Mid) || net6Pct.lte("2"))
      ) {
        trendBias = "range";
      }
    }
  }

  return {
    timeframe: htfTf,
    trendBias,
    ...(lastBreakKind ? { lastBreakKind } : {}),
    ...(lastBreakDirection ? { lastBreakDirection } : {}),
    ...(lastBreakLevelRaw !== undefined
      ? { lastBreakLevel: transform.toDisplayPrice(lastBreakLevelRaw) }
      : {}),
    ...(recentSwingHighRaw !== undefined
      ? { recentSwingHigh: transform.toDisplayPrice(recentSwingHighRaw) }
      : {}),
    ...(recentSwingLowRaw !== undefined
      ? { recentSwingLow: transform.toDisplayPrice(recentSwingLowRaw) }
      : {}),
    ...(emaSlopeDec !== undefined
      ? { ema20SlopePct: fmtDec(emaSlopeDec.toDecimalPlaces(2)) }
      : {}),
  };
}

interface VisibleHtfHistory {
  readonly bars: readonly BarRecord[];
  readonly warning?: AgentReplayWakeupPacket["higherTfWarning"];
}

export type StepAdvanceOutcome =
  | { readonly done: false; readonly wakeup: AgentReplayWakeupPacket }
  | { readonly done: true; readonly result: AgentReplayRunResult };

/**
 * Single-run pausable historical stepping simulation reusing @talaria/core
 * TwoPhaseLedger, PositionRoundMachine, evaluateRiskPipeline, and BacktestMatchingAdapter.
 */
export class AgentReplayRunStepper {
  private readonly sessionId: string;
  private readonly runIndex: number;
  private readonly runSeed: number;
  private readonly request: AgentReplayRequest;
  private readonly dataset: HistoricalRangeDataset;
  private readonly backtestEngine: BacktestEngine;
  private readonly registry: PluginRegistry;
  private readonly ledger: TwoPhaseLedger;
  private readonly subAccount: SubAccountConfig;
  private readonly machine: PositionRoundMachine;
  private readonly matcher: BacktestMatchingAdapter;
  private readonly conditionPlan: ReturnType<typeof resolveIndicatorConditionsPlan> | null;
  private readonly spec: ReturnType<typeof resolveExecutionInstrumentSpec>;
  private readonly effLiqFeeRate: DecimalStr;
  private readonly initialCapital: DecimalStr;
  private readonly warmupBars: number;
  private readonly decisionStrideBars: number;
  private readonly positionStrideBars: number;
  private readonly maxWakeups: number;
  private readonly triggerMode: AgentReplayTriggerMode;
  private readonly baseThinkingLatencyMs: number;
  private readonly orderLatencyMs: number;
  private readonly eventClockDelayMs: number;
  private readonly strictPitMaxFirstArrivalDelayMs: number;
  private readonly availabilityMode: BacktestAvailabilityMode;
  private readonly availabilityAssumption: string;

  private currentBarIndex = 0;
  private subBarIdx = 0;
  private markIdx = 0;
  private fundingIdx = 0;
  private readonly processedMarkIndices = new Set<number>();
  private readonly processedFundingIndices = new Set<number>();
  private readonly fundingBoundarySnapshots = new Map<number, FundingBoundarySnapshot>();
  private readonly settledExecBars: SettledExecBarSnapshot[] = [];
  private readonly roundStateTimelines = new Map<string, RoundStateSnapshot[]>();
  private readonly stopIntervalsByRound = new Map<string, ProtectiveStopInterval[]>();
  private readonly warnings: ResearchCoverageWarning[] = [];
  private lateMarkWarningAdded = false;
  private lastVisiblePrimaryBar: BarRecord | undefined;
  private latestMarkPrice: DecimalStr;
  private latestMarkPriceTs = -Infinity;
  private latestFundingRate: DecimalStr | undefined;
  private orderSeq = 0;
  private planSeq = 0;
  private wakeupCount = 0;
  private pendingBarIndex: number | null = null;
  private pendingVisibleBars: readonly BarRecord[] | null = null;
  private pendingWakeup: AgentReplayWakeupPacket | null = null;
  private pendingRealAtr14: DecimalStr | null = null;
  private pendingRealClose: DecimalStr | null = null;
  private pendingRealRecentCloses: readonly DecimalStr[] | null = null;
  private pendingDecisionCutoffTs: number | null = null;
  private pendingTriggerReason = "";
  private lastKeyLevelWakeupBarIndex = -100;
  private finalizedResult: AgentReplayRunResult | null = null;
  private disposed = false;

  private readonly roundAnalytics = new Map<string, RoundAnalyticsState>();
  private readonly pendingStopUpdates: PendingStopUpdate[] = [];
  private readonly completedTrades: BacktestTradeRecord[] = [];
  private readonly equityCurve: BacktestEquityPoint[] = [];
  private readonly traces: AgentReplayTraceEntry[] = [];
  private readonly actionCounts: Record<string, number> = {};
  private totalThinkingLatencyMs = 0;

  private totalGrossTheo = dec("0");
  private totalLatencyDrift = dec("0");
  private totalSlippage = dec("0");
  private totalTradingFees = dec("0");
  private totalNetFunding = dec("0");
  private totalLiqPenalty = dec("0");
  private turnoverNotional = dec("0");
  private peakEq: ReturnType<typeof dec>;
  private lastLossCloseTs: number | null = null;
  private simAvailClockTs = -Infinity;
  private firstClose: DecimalStr;
  private firstCloseLocked = false;
  private transform: PriceTimeTransform;
  private buyHoldFirstClose: DecimalStr | null = null;
  private readonly pitTimeline: PitBarTimeline;
  private readonly exec1mPitTimeline: PitBarTimeline;
  private readonly earliestExec1mAvailByEventTs: ReadonlyMap<number, number>;
  private readonly exec1mEventTimes: readonly number[];
  private readonly hasDelayedBarRevisions: boolean;
  private readonly earliestPrimaryAvailByEventTs: ReadonlyMap<number, number>;
  private readonly baseRegimeByTs: ReadonlyMap<number, AgentReplayRegimeContext>;
  private readonly htfTf: Timeframe | null;
  private readonly htfPitTimeline: PitBarTimeline | null;

  constructor(params: {
    readonly sessionId: string;
    readonly runIndex: number;
    readonly runSeed: number;
    readonly request: AgentReplayRequest;
    readonly dataset: HistoricalRangeDataset;
    readonly htfBars?: readonly BarRecord[];
    readonly htfBarRevisions?: readonly BarRecord[];
    readonly backtestEngine: BacktestEngine;
    readonly registry: PluginRegistry;
  }) {
    this.sessionId = params.sessionId;
    this.runIndex = params.runIndex;
    this.runSeed = params.runSeed;
    this.request = params.request;
    this.dataset = params.dataset;
    this.backtestEngine = params.backtestEngine;
    this.registry = params.registry;

    this.initialCapital = params.request.initialCapital ?? assertDecimalStr("10000");
    this.peakEq = dec(this.initialCapital);
    this.availabilityMode = resolveBacktestAvailabilityMode(params.request);
    this.eventClockDelayMs = resolveEventClockDelayMs(params.request);
    this.strictPitMaxFirstArrivalDelayMs = resolveStrictPitMaxDelayMs(params.request);
    this.availabilityAssumption = getBacktestAvailabilityAssumption(this.availabilityMode, {
      eventClockDelayMs: this.eventClockDelayMs,
      strictPitMaxFirstArrivalDelayMs: this.strictPitMaxFirstArrivalDelayMs,
    });

    this.pitTimeline = new PitBarTimeline(this.dataset.bars, this.dataset.barRevisions, {
      availabilityMode: this.availabilityMode,
    });
    this.hasDelayedBarRevisions = this.pitTimeline.hasDelayedRevisions(this.request.timeframe);
    this.earliestPrimaryAvailByEventTs = buildEarliestAvailByEventTs(
      this.dataset.bars,
      this.dataset.barRevisions,
      this.availabilityMode,
    );

    const exec1mSourceRevs =
      this.dataset.executionBarRevisions1m && this.dataset.executionBarRevisions1m.length > 0
        ? this.dataset.executionBarRevisions1m
        : this.dataset.executionBars1m;
    this.exec1mPitTimeline = new PitBarTimeline(
      this.dataset.executionBars1m,
      this.dataset.executionBarRevisions1m,
      { availabilityMode: this.availabilityMode },
    );
    this.earliestExec1mAvailByEventTs = buildEarliestAvailByEventTs(
      this.dataset.executionBars1m,
      this.dataset.executionBarRevisions1m,
      this.availabilityMode,
    );
    this.exec1mEventTimes = Array.from(
      new Set(exec1mSourceRevs.filter((b) => b.isClosed).map((b) => b.tsEvent)),
    ).sort((a, b) => a - b);

    // Initialize firstClose from pitTimeline at bar 0's decision cutoff (never end-of-range dataset.bars[0]).
    if (params.dataset.bars.length > 0) {
      const bar0 = params.dataset.bars[0]!;
      const bar0EndTs = barCloseTs(bar0.tsEvent, params.request.timeframe);
      const bar0CutoffTs = resolveStrictDecisionCutoffTs(
        bar0EndTs,
        this.earliestPrimaryAvailByEventTs.get(bar0.tsEvent),
        this.availabilityMode,
        this.strictPitMaxFirstArrivalDelayMs,
        this.eventClockDelayMs,
      );
      const vis0 = this.pitTimeline.getVisibleBarsUpTo(bar0CutoffTs, bar0.tsEvent);
      this.firstClose =
        vis0.find((b) => b.tsEvent === bar0.tsEvent)?.close ??
        vis0[vis0.length - 1]?.close ??
        bar0.close;
    } else {
      this.firstClose = assertDecimalStr("1");
      this.firstCloseLocked = true;
    }
    this.latestMarkPrice = this.firstClose;
    this.transform = createPriceTimeTransform(params.request, this.firstClose);

    this.ledger = new TwoPhaseLedger({ dbPath: ":memory:" });
    const subAccountId = `ar-${params.sessionId}-r${params.runIndex}`;
    this.subAccount = createDefaultSubAccountConfig(subAccountId, params.request.startTs, {
      displayName: `Agent Replay ${params.request.instrumentId}`,
      mode: "backtest",
      venue: params.dataset.instrument.venue,
      marginMode: params.request.strategy.marginMode ?? "isolated",
      initialBalance: this.initialCapital,
      quoteAsset: params.dataset.instrument.quoteAsset,
      maxLeverage: params.request.strategy.leverage ?? 50,
      defaultRUnitPct: params.request.strategy.rUnitPct ?? assertDecimalStr("1"),
      minNetRR: assertDecimalStr("0"),
      maxConsecutiveLosses: params.request.strategy.maxConsecutiveLosses ?? 5,
      peakDrawdownSoftPct: assertDecimalStr("50"),
      peakDrawdownHardPct: assertDecimalStr("60"),
    });
    this.ledger.ensureSubAccount(this.subAccount);
    this.machine = new PositionRoundMachine(this.ledger);
    this.matcher = new BacktestMatchingAdapter({
      slippageModel: params.request.slippageModel,
      makerFeeRate: params.request.makerFeeRate,
      takerFeeRate: params.request.takerFeeRate,
      seed: params.runSeed,
    });

    this.conditionPlan = params.request.strategy.indicatorConditions
      ? resolveIndicatorConditionsPlan(this.registry, params.request.strategy.indicatorConditions)
      : null;
    this.spec = resolveExecutionInstrumentSpec(params.dataset.instrument);
    this.effLiqFeeRate = params.request.liquidationFeeRate ?? this.spec.liquidationFeeRate;

    const totalBars = params.dataset.bars.length;
    this.warmupBars = resolveAgentReplayWarmupBars(totalBars, params.request.warmupBars);
    this.decisionStrideBars = Math.max(1, params.request.decisionStrideBars ?? 4);
    this.positionStrideBars = Math.max(1, params.request.positionStrideBars ?? 2);
    this.maxWakeups = Math.max(1, params.request.maxWakeups ?? 60);
    this.triggerMode = params.request.triggerMode ?? "hybrid";
    this.baseThinkingLatencyMs = params.request.thinkingLatencyMs ?? 5000;
    this.orderLatencyMs = params.request.orderLatencyMs ?? 1000;
    this.htfTf = resolveHigherTimeframe(this.request.timeframe);
    const isNativeHtf = (b: BarRecord) =>
      b.isClosed && b.instrumentId === this.request.instrumentId && b.timeframe === this.htfTf;
    this.htfPitTimeline =
      this.htfTf !== null
        ? new PitBarTimeline(
            (params.htfBars ?? []).filter(isNativeHtf),
            params.htfBarRevisions?.filter(isNativeHtf),
            { availabilityMode: this.availabilityMode },
          )
        : null;

    if (!this.hasDelayedBarRevisions && this.availabilityMode !== "strict_pit") {
      this.baseRegimeByTs = computeCausalRegimeMap(
        this.registry,
        this.dataset.bars,
        this.dataset.instrument,
        this.request.timeframe,
        this.availabilityMode,
      );
    } else {
      this.baseRegimeByTs = new Map<number, AgentReplayRegimeContext>();
    }
  }

  private resolveVisibleBarsAt(barIndex: number, barEndTs: number): readonly BarRecord[] {
    const curBar = this.dataset.bars[barIndex]!;
    if (this.hasDelayedBarRevisions || this.availabilityMode === "strict_pit") {
      return this.pitTimeline
        .getVisibleBarsUpTo(barEndTs, curBar.tsEvent)
        .filter((b) => b.isClosed && getEffectiveAvailableTs(b, this.availabilityMode) <= barEndTs);
    }
    return this.dataset.bars
      .slice(0, barIndex + 1)
      .filter((b) => b.isClosed && getEffectiveAvailableTs(b, this.availabilityMode) <= barEndTs);
  }

  private ensureFirstCloseLocked(barClose: DecimalStr): void {
    if (this.firstCloseLocked) return;
    this.firstClose = barClose;
    this.firstCloseLocked = true;
    this.transform = createPriceTimeTransform(this.request, this.firstClose);
    if (this.latestMarkPriceTs === -Infinity) {
      this.latestMarkPrice = barClose;
    }
  }

  getStochasticContext(): {
    readonly priceTick: DecimalStr;
    readonly realCurrentPrice: DecimalStr;
    readonly realAtr14: DecimalStr;
    readonly realRecentCloses?: readonly DecimalStr[];
    readonly realActivePosition: {
      readonly direction: TradeDirection;
      readonly entryAvgPrice: DecimalStr;
      readonly stopLossPrice: DecimalStr;
    } | null;
    readonly toDisplayPrice: (realPrice: DecimalStr) => DecimalStr;
  } {
    const openRound = this.findOpenPositionRound();
    return {
      priceTick: this.dataset.instrument.priceTick,
      realCurrentPrice: this.pendingRealClose ?? this.firstClose,
      realAtr14: this.pendingRealAtr14 ?? assertDecimalStr("0"),
      ...(this.pendingRealRecentCloses ? { realRecentCloses: this.pendingRealRecentCloses } : {}),
      realActivePosition: openRound
        ? {
            direction: openRound.direction,
            entryAvgPrice: openRound.entryAvgPrice,
            stopLossPrice: openRound.stopLossPrice,
          }
        : null,
      toDisplayPrice: this.transform.toDisplayPrice,
    };
  }

  private nextCid(prefix: string): string {
    this.orderSeq += 1;
    return `${prefix}${this.orderSeq}`;
  }

  getTraces(): readonly AgentReplayTraceEntry[] {
    return [...this.traces];
  }

  getProgressSnapshot(): {
    readonly barsProcessed: number;
    readonly totalBars: number;
    readonly wakeupsProcessed: number;
  } {
    return {
      barsProcessed: Math.min(this.currentBarIndex, this.dataset.bars.length),
      totalBars: this.dataset.bars.length,
      wakeupsProcessed: this.wakeupCount,
    };
  }

  private getCurrentEquity(refMark: DecimalStr): ReturnType<typeof dec> {
    const snap = this.ledger.getBalanceSnapshot(
      this.subAccount.subAccountId,
      this.subAccount.venue,
      this.subAccount.quoteAsset,
    );
    let upnl = dec("0");
    for (const r of this.ledger.listRounds({
      subAccountId: this.subAccount.subAccountId,
      activeOnly: true,
    })) {
      if (dec(r.currentQty).gt("0")) {
        upnl = upnl.plus(
          dec(
            calculateUnrealizedPnl({
              direction: r.direction,
              entryAvgPrice: r.entryAvgPrice,
              currentQty: r.currentQty,
              markPrice: refMark,
            }),
          ),
        );
      }
    }
    return dec(snap.balances.ASSET_AVAILABLE)
      .plus(dec(snap.balances.ASSET_PENDING_RESERVE))
      .plus(dec(snap.balances.ASSET_MARGIN_LOCKED))
      .plus(upnl);
  }

  private applyFundingWindow(
    maxTs: number,
    settleTs: number,
    settleCutoffTs: number,
    markWindowStartTs: number,
  ): void {
    const res = applyFundingSettlementWindow({
      ledger: this.ledger,
      subAccount: this.subAccount,
      fundingRates: this.dataset.fundingRates,
      fundingIdx: this.fundingIdx,
      maxTs,
      settleTs,
      settleCutoffTs,
      transferIdPrefix: "arfund",
      availabilityMode: this.availabilityMode,
      markPrices: this.dataset.markPrices,
      causalClosedBars: this.settledExecBars,
      roundStateTimelines: this.roundStateTimelines,
      markWindowStartTs,
      processedFundingIndices: this.processedFundingIndices,
      boundarySnapshots: this.fundingBoundarySnapshots,
      onRecordSeen: (fr) => {
        this.latestFundingRate = fr.value;
      },
    });
    this.fundingIdx = res.nextFundingIdx;
    this.totalNetFunding = this.totalNetFunding.plus(res.netFundingDelta);
    applyDelayedFundingAdjustmentsToTrades(
      this.completedTrades,
      this.roundAnalytics,
      res.settledAdjustments,
    );
  }

  private submitProtectiveOrders(
    round: PositionRound,
    eligibleTs: number,
    options?: { readonly stopOnly?: boolean; readonly tpEligibleTs?: number },
  ): void {
    const stopOnly = options?.stopOnly === true;
    const effTpEligibleTs = options?.tpEligibleTs ?? eligibleTs;
    const activeOrders = this.ledger.listOrders({
      roundId: round.roundId,
      activeOnly: true,
    });
    const prevStop = activeOrders.find(
      (o) => o.purpose === "HARD_STOP" || o.purpose === "TRAILING_STOP",
    );
    const stopPurpose: ExecutionOrder["purpose"] =
      stopOnly && prevStop?.purpose === "TRAILING_STOP" ? "TRAILING_STOP" : "HARD_STOP";
    const cancelledProtective = this.matcher.cancelOrdersForRound(
      round.roundId,
      stopOnly
        ? ["HARD_STOP", "TRAILING_STOP"]
        : ["HARD_STOP", "TRAILING_STOP", "TAKE_PROFIT"],
    );
    closeProtectiveStopIntervals(
      this.stopIntervalsByRound,
      round.roundId,
      cancelledProtective,
      eligibleTs,
    );
    for (const existing of activeOrders) {
      if (
        existing.purpose === "HARD_STOP" ||
        existing.purpose === "TRAILING_STOP" ||
        (!stopOnly && existing.purpose === "TAKE_PROFIT")
      ) {
        this.ledger.saveOrder({
          ...existing,
          status: "CANCELLED",
          updatedTs: eligibleTs,
        });
      }
    }

    const exitSide = round.direction === "long" ? "SELL" : "BUY";
    const slCid = this.nextCid("sl");
    const slOrder: ExecutionOrder = {
      orderId: `ar-${this.runIndex}-${slCid}`,
      clientOrderId: slCid,
      subAccountId: this.subAccount.subAccountId,
      roundId: round.roundId,
      instrumentId: this.dataset.instrument.instrumentId,
      side: exitSide,
      type: "STOP_MARKET",
      purpose: stopPurpose,
      status: "OPEN",
      stopPrice: round.stopLossPrice,
      requestedQty: round.currentQty,
      filledQty: ZERO_DEC,
      fee: ZERO_DEC,
      feeAsset: this.subAccount.quoteAsset,
      reduceOnly: true,
      postOnly: false,
      createdTs: eligibleTs,
      updatedTs: eligibleTs,
    };
    this.ledger.saveOrder(slOrder);
    this.matcher.submitOrder({
      order: slOrder,
      eligibleTs,
      signalRefPrice: round.stopLossPrice,
    });
    recordProtectiveStopInterval(this.stopIntervalsByRound, slOrder, eligibleTs);

    if (!stopOnly && round.takeProfitTargets.length > 0) {
      const totalQ = dec(round.currentQty);
      for (const tp of round.takeProfitTargets) {
        const rawTpQ = totalQ.times(dec(tp.ratioPct).dividedBy(dec("100")));
        const tpQ = dec(tp.ratioPct).lt("100")
          ? dec(roundDownToStep(rawTpQ, this.dataset.instrument.qtyStep))
          : rawTpQ;
        if (tpQ.lte("0")) continue;
        const tpCid = this.nextCid("tp");
        const tpOrder: ExecutionOrder = {
          orderId: `ar-${this.runIndex}-${tpCid}`,
          clientOrderId: tpCid,
          subAccountId: this.subAccount.subAccountId,
          roundId: round.roundId,
          instrumentId: this.dataset.instrument.instrumentId,
          side: exitSide,
          type: "TAKE_PROFIT_MARKET",
          purpose: "TAKE_PROFIT",
          status: "OPEN",
          stopPrice: tp.price,
          requestedQty: fmtDec(tpQ),
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: this.subAccount.quoteAsset,
          reduceOnly: true,
          postOnly: false,
          createdTs: effTpEligibleTs,
          updatedTs: effTpEligibleTs,
        };
        this.ledger.saveOrder(tpOrder);
        this.matcher.submitOrder({
          order: tpOrder,
          eligibleTs: effTpEligibleTs,
          signalRefPrice: tp.price,
        });
      }
    }
  }

  private rescaleOpenTakeProfitOrders(
    round: PositionRound,
    preExitQty: ReturnType<typeof dec>,
    eligibleTs: number,
  ): void {
    const activeTpOrders = this.ledger
      .listOrders({ roundId: round.roundId, activeOnly: true })
      .filter((o) => o.purpose === "TAKE_PROFIT");
    if (activeTpOrders.length === 0) {
      return;
    }

    this.matcher.cancelOrdersForRound(round.roundId, ["TAKE_PROFIT"]);
    for (const old of activeTpOrders) {
      this.ledger.saveOrder({
        ...old,
        status: "CANCELLED",
        updatedTs: eligibleTs,
      });
    }

    const scaleRatio = dec(round.currentQty).dividedBy(preExitQty);
    let remainingBudget = dec(round.currentQty);
    const exitSide = round.direction === "long" ? "SELL" : "BUY";

    for (const old of activeTpOrders) {
      if (remainingBudget.lte("0")) break;
      const prevRem = dec(old.requestedQty).minus(dec(old.filledQty));
      if (prevRem.lte("0") || !old.stopPrice) continue;
      const stepped = dec(
        roundDownToStep(prevRem.times(scaleRatio), this.dataset.instrument.qtyStep),
      );
      const scaledQty = stepped.gt(remainingBudget) ? remainingBudget : stepped;
      if (scaledQty.lte("0")) continue;
      remainingBudget = remainingBudget.minus(scaledQty);

      const tpCid = this.nextCid("tp");
      const tpOrder: ExecutionOrder = {
        orderId: `ar-${this.runIndex}-${tpCid}`,
        clientOrderId: tpCid,
        subAccountId: this.subAccount.subAccountId,
        roundId: round.roundId,
        instrumentId: this.dataset.instrument.instrumentId,
        side: exitSide,
        type: "TAKE_PROFIT_MARKET",
        purpose: "TAKE_PROFIT",
        status: "OPEN",
        stopPrice: old.stopPrice,
        requestedQty: fmtDec(scaledQty),
        filledQty: ZERO_DEC,
        fee: ZERO_DEC,
        feeAsset: this.subAccount.quoteAsset,
        reduceOnly: true,
        postOnly: false,
        createdTs: eligibleTs,
        updatedTs: eligibleTs,
      };
      this.ledger.saveOrder(tpOrder);
      this.matcher.submitOrder({
        order: tpOrder,
        eligibleTs,
        signalRefPrice: old.stopPrice,
      });
    }
  }

  private applyDuePendingStopUpdates(cutoffTs: number, orderEligibleTs: number = cutoffTs): void {
    for (let i = this.pendingStopUpdates.length - 1; i >= 0; i -= 1) {
      const upd = this.pendingStopUpdates[i]!;
      if (cutoffTs < upd.eligibleTs) continue;
      this.pendingStopUpdates.splice(i, 1);
      const round = this.ledger.getRound(upd.roundId);
      if (
        !round ||
        dec(round.currentQty).lte("0") ||
        round.status === "CLOSED" ||
        round.status === "CANCELLED" ||
        round.status === "LIQUIDATED"
      ) {
        continue;
      }
      const curSl = dec(round.stopLossPrice);
      const nextSl = dec(upd.newStopLossPrice);
      const isTighter = round.direction === "long" ? nextSl.gt(curSl) : nextSl.lt(curSl);
      if (!isTighter) {
        continue;
      }
      const updated: PositionRound = {
        ...round,
        stopLossPrice: upd.newStopLossPrice,
        interventionCount: round.interventionCount + 1,
      };
      this.ledger.saveRound(updated, orderEligibleTs);
      this.submitProtectiveOrders(updated, orderEligibleTs, { stopOnly: true });
    }
  }

  private recordClosedRoundTrade(
    round: PositionRound,
    meta: RoundAnalyticsState,
    exitTs: number,
  ): void {
    const netPnl = dec(round.realizedPnl)
      .minus(dec(round.totalFees))
      .plus(dec(round.netFunding))
      .minus(dec(round.liquidationPenalty));
    if (netPnl.lt("0")) {
      this.lastLossCloseTs = exitTs;
    }
    const initRisk = dec(meta.plannedRiskAmount);
    const rMultiple = initRisk.gt("0") ? netPnl.dividedBy(initRisk) : dec("0");
    const entryAvg = dec(round.entryAvgPrice).gt("0")
      ? dec(round.entryAvgPrice)
      : dec(meta.signalRefPrice);
    const mfePct = entryAvg.gt("0")
      ? round.direction === "long"
        ? meta.bestHigh.minus(entryAvg).dividedBy(entryAvg).times(dec("100"))
        : entryAvg.minus(meta.worstLow).dividedBy(entryAvg).times(dec("100"))
      : dec("0");
    const maePct = entryAvg.gt("0")
      ? round.direction === "long"
        ? entryAvg.minus(meta.worstLow).dividedBy(entryAvg).times(dec("100"))
        : meta.bestHigh.minus(entryAvg).dividedBy(entryAvg).times(dec("100"))
      : dec("0");

    this.completedTrades.push({
      roundId: round.roundId,
      side: round.direction,
      entryTs: round.firstFillTs ?? round.openedTs,
      exitTs,
      entryPrice: round.entryAvgPrice,
      exitPrice: meta.lastExitPrice,
      qty: round.peakQty,
      stopLossPrice: round.stopLossPrice,
      ...(round.takeProfitTargets[0]
        ? { takeProfitPrice: round.takeProfitTargets[0].price }
        : {}),
      status: round.status,
      grossPnl: round.realizedPnl,
      netPnl: fmtDec(netPnl),
      fees: round.totalFees,
      slippageCost: fmtDec(meta.slippageCost),
      latencyDriftCost: fmtDec(meta.latencyDriftCost),
      netFunding: round.netFunding,
      liquidationPenalty: round.liquidationPenalty,
      rMultiple: fmtDec(rMultiple),
      mfePct: fmtDec(mfePct.gt("0") ? mfePct : dec("0")),
      maePct: fmtDec(maePct.gt("0") ? maePct : dec("0")),
      holdingMs: Math.max(0, exitTs - (round.firstFillTs ?? round.openedTs)),
      exitReason: meta.exitReason,
      ...(meta.exitFills.length > 0 ? { exitFills: [...meta.exitFills] } : {}),
    });
  }

  private applySimulatedFills(
    fills: readonly BacktestSimulatedFill[],
    execBar: BarRecord,
    execCloseTs: number,
  ): readonly BacktestSimulatedFill[] {
    const entryFills: BacktestSimulatedFill[] = [];
    for (const fill of fills) {
      const isEntry = fill.order.purpose === "ENTRY" || fill.order.purpose === "ADD_ON";
      let effectiveFillQty = fill.fillQty;
      let effectiveFee = fill.fee;
      let effectiveSlippageCost = fill.slippageCost;
      let effectiveLatencyDriftCost = fill.latencyDriftCost;
      let preExitQty: ReturnType<typeof dec> | undefined;

      if (!isEntry) {
        const preRound = this.ledger.getRound(fill.order.roundId);
        if (!preRound || dec(preRound.currentQty).lte("0")) {
          continue;
        }
        const preQty = dec(preRound.currentQty);
        preExitQty = preQty;
        const rawQty = dec(fill.fillQty);
        if (rawQty.gt("0") && preQty.lt(rawQty)) {
          effectiveFillQty = fmtDec(preQty);
          effectiveFee = fmtDec(
            dec(fill.fee).times(preQty).dividedBy(rawQty).toDecimalPlaces(12),
          );
          effectiveSlippageCost = fmtDec(
            dec(fill.slippageCost).times(preQty).dividedBy(rawQty).toDecimalPlaces(12),
          );
          effectiveLatencyDriftCost = fmtDec(
            dec(fill.latencyDriftCost).times(preQty).dividedBy(rawQty).toDecimalPlaces(12),
          );
        }
      }

      const res = this.machine.recordFill({
        roundId: fill.order.roundId,
        orderId: fill.order.orderId,
        fillPrice: fill.fillPrice,
        fillQty: effectiveFillQty,
        fee: effectiveFee,
        feeAsset: fill.feeAsset,
        isMaker: fill.isMaker,
        slippageCost: effectiveSlippageCost,
        latencyDriftCost: effectiveLatencyDriftCost,
        tsUtc: fill.tsUtc,
        subAccount: this.subAccount,
        pendingTransferId: fill.order.planId ? `pend-${fill.order.planId}` : undefined,
      });
      recordRoundStateSnapshot(this.roundStateTimelines, res.round, fill.tsUtc);
      if (
        !this.matcher
          .listOpenOrders(fill.order.roundId)
          .some((o) => o.order.orderId === fill.order.orderId)
      ) {
        closeProtectiveStopIntervalByOrderId(
          this.stopIntervalsByRound,
          fill.order.roundId,
          fill.order.orderId,
          fill.tsUtc,
        );
      }
      this.turnoverNotional = this.turnoverNotional.plus(
        dec(effectiveFillQty).times(dec(fill.fillPrice)),
      );
      this.totalTradingFees = this.totalTradingFees.plus(dec(effectiveFee));
      this.totalSlippage = this.totalSlippage.plus(dec(effectiveSlippageCost));
      this.totalLatencyDrift = this.totalLatencyDrift.plus(dec(effectiveLatencyDriftCost));

      const meta = this.roundAnalytics.get(fill.order.roundId);
      if (meta) {
        meta.slippageCost = meta.slippageCost.plus(dec(effectiveSlippageCost));
        meta.latencyDriftCost = meta.latencyDriftCost.plus(dec(effectiveLatencyDriftCost));
      }

      if (isEntry && res.protectiveStopNeeded && dec(res.round.currentQty).gt("0")) {
        if (execBar.timeframe === "1m") {
          this.submitProtectiveOrders(res.round, execCloseTs);
        } else {
          this.submitProtectiveOrders(res.round, fill.tsUtc, { tpEligibleTs: execCloseTs + 1 });
        }
        entryFills.push(fill);
      } else if (!isEntry) {
        if (meta) {
          const dirSign = res.round.direction === "long" ? dec("1") : dec("-1");
          const refExit = fill.refExitPrice ?? fill.fillPrice;
          const sliceGrossTheo = dec(refExit)
            .minus(dec(meta.signalRefPrice))
            .times(dec(effectiveFillQty))
            .times(dirSign);
          meta.grossTheoreticalPnl = meta.grossTheoreticalPnl.plus(sliceGrossTheo);
          meta.lastExitPrice = fill.fillPrice;
          meta.exitReason = fill.order.purpose;
          meta.exitFills.push({
            ts: fill.tsUtc,
            price: fill.fillPrice,
            qty: effectiveFillQty,
            reason: fill.order.purpose,
          });
          this.totalGrossTheo = this.totalGrossTheo.plus(sliceGrossTheo);
        }
        if (res.round.status === "CLOSED" || res.round.status === "LIQUIDATED") {
          const cancelledOnClose = this.matcher.cancelOrdersForRound(res.round.roundId);
          closeProtectiveStopIntervals(
            this.stopIntervalsByRound,
            res.round.roundId,
            cancelledOnClose,
            fill.tsUtc,
          );
          if (meta) {
            this.recordClosedRoundTrade(res.round, meta, execCloseTs);
          }
        } else if (dec(res.round.currentQty).gt("0")) {
          this.submitProtectiveOrders(res.round, execCloseTs, { stopOnly: true });
          if (fill.order.purpose === "INTERVENTION_REDUCE" && preExitQty && preExitQty.gt("0")) {
            this.rescaleOpenTakeProfitOrders(res.round, preExitQty, execCloseTs);
          }
        }
      }
    }
    return entryFills;
  }

  private processSettlementOnSubBar(
    execBar: BarRecord,
    execCloseTs: number,
    execAvailCutoffTs: number = execCloseTs,
  ): void {
    const currentExecBarSnapshot: SettledExecBarSnapshot = {
      tsEvent: execBar.tsEvent,
      closeTs: execCloseTs,
      open: execBar.open,
      high: execBar.high,
      low: execBar.low,
      close: execBar.close,
      effAvailTs: getEffectiveAvailableTs(execBar, this.availabilityMode),
    };
    recordSettledExecBar(this.settledExecBars, currentExecBarSnapshot);

    // H05: Only apply stop replacements already due at sub-bar open (eligibleTs === execBar.tsEvent)
    // so the new stop protects execBar immediately. Mid-bar due updates stay pending until after
    // matcher.processExecutionBar settles so the OLD resting stop remains active during execBar.
    this.applyDuePendingStopUpdates(execBar.tsEvent, execBar.tsEvent);
    // Apply funding at bar open BEFORE consuming later sub-bar mark samples or execBar.close.
    this.applyFundingWindow(
      execBar.tsEvent,
      execBar.tsEvent,
      Math.min(execBar.tsEvent, execAvailCutoffTs),
      execBar.tsEvent,
    );

    const collectedMarks = collectBarMarkSamples({
      markPrices: this.dataset.markPrices,
      markIdx: this.markIdx,
      processedMarkIndices: this.processedMarkIndices,
      barOpenTs: execBar.tsEvent,
      barCloseTs: execCloseTs,
      availCutoffTs: execAvailCutoffTs,
      simulationStartTs: this.request.startTs,
      availabilityMode: this.availabilityMode,
    });
    this.markIdx = collectedMarks.nextMarkIdx;
    if (collectedMarks.lateCrossWindowSamples.length > 0 && !this.lateMarkWarningAdded) {
      this.lateMarkWarningAdded = true;
      const firstLate = collectedMarks.lateCrossWindowSamples[0]!;
      this.warnings.push({
        code: "PARTIAL_DERIVATIVE_COVERAGE",
        severity: "warning",
        instrumentId: this.request.instrumentId,
        venue: this.dataset.instrument.venue,
        dataKind: "mark_price",
        pluginIds: ["agent-replay-engine"],
        requestedStartTs: this.request.startTs,
        requestedEndTs: this.request.endTs,
        localEarliestTs: firstLate.effectiveTs,
        message: `Evaluated late cross-window mark_price sample (effectiveTs=${firstLate.effectiveTs}) upon arrival at bar [${execBar.tsEvent}, ${execCloseTs}] (availCutoffTs=${execAvailCutoffTs})`,
      });
    }
    const inWindowMarkSamples = collectedMarks.samples;
    const lateMarkSamples = collectedMarks.lateCrossWindowSamples;
    const samplesToCheck =
      inWindowMarkSamples.length > 0
        ? inWindowMarkSamples
        : [{ value: execBar.close, effectiveTs: execCloseTs, isKline: false }];
    for (const s of [...lateMarkSamples, ...samplesToCheck]) {
      if (s.effectiveTs >= this.latestMarkPriceTs) {
        this.latestMarkPriceTs = s.effectiveTs;
        this.latestMarkPrice = s.value;
      }
    }
    const candidateSamples: Array<{
      readonly sample: ObservableMarkSample;
      readonly isLate: boolean;
    }> = [
      ...lateMarkSamples.map((sample) => ({ sample, isLate: true })),
      ...samplesToCheck.map((sample) => ({ sample, isLate: false })),
    ];

    for (const round of this.ledger.listRounds({
      subAccountId: this.subAccount.subAccountId,
      activeOnly: true,
    })) {
      const qtyDec = dec(round.currentQty);
      if (qtyDec.lte("0")) continue;
      const meta = this.roundAnalytics.get(round.roundId);
      if (meta) {
        if (dec(execBar.high).gt(meta.bestHigh)) meta.bestHigh = dec(execBar.high);
        if (dec(execBar.low).lt(meta.worstLow)) meta.worstLow = dec(execBar.low);
      }
      const liqPx = calculateIsolatedLiquidationPrice({
        direction: round.direction,
        entryPrice: round.entryAvgPrice,
        qty: round.currentQty,
        lockedMargin: round.lockedMargin,
        brackets: this.spec.leverageBrackets,
        liquidationFeeRate: this.effLiqFeeRate,
      });
      let breachSampleTs: number | null = null;
      for (const { sample } of candidateSamples) {
        const stateAtSample = getRoundStateAtTs(
          this.roundStateTimelines,
          round.roundId,
          sample.effectiveTs,
        );
        if (!stateAtSample || dec(stateAtSample.qty).lte("0")) {
          continue;
        }
        const liqPxAtSample = calculateIsolatedLiquidationPrice({
          direction: round.direction,
          entryPrice: stateAtSample.entryAvgPrice,
          qty: stateAtSample.qty,
          lockedMargin: stateAtSample.lockedMargin,
          brackets: this.spec.leverageBrackets,
          liquidationFeeRate: this.effLiqFeeRate,
        });
        if (
          !shouldTriggerIsolatedLiquidation({
            direction: round.direction,
            markPrice: sample.value,
            liquidationPrice: liqPxAtSample,
          })
        ) {
          continue;
        }
        const barAtSample = resolveExecBarAtMarkSample({
          sampleEffectiveTs: sample.effectiveTs,
          currentExecBar: currentExecBarSnapshot,
          settledExecBars: this.settledExecBars,
        });
        const isInterceptedByRestingStop = isLiquidationSampleInterceptedByStop({
          roundDirection: round.direction,
          liquidationPrice: liqPxAtSample,
          sample,
          barAtSample,
          stopIntervals: this.stopIntervalsByRound.get(round.roundId) ?? [],
        });
        if (!isInterceptedByRestingStop) {
          breachSampleTs = sample.effectiveTs;
          break;
        }
      }
      if (breachSampleTs !== null) {
        const liqTs = Math.max(execBar.tsEvent, breachSampleTs);
        const cancelledOnLiq = this.matcher.cancelOrdersForRound(round.roundId);
        closeProtectiveStopIntervals(
          this.stopIntervalsByRound,
          round.roundId,
          cancelledOnLiq,
          liqTs,
        );
        const exitSide = round.direction === "long" ? "SELL" : "BUY";
        const liqCid = this.nextCid("liq");
        const liqOrder: ExecutionOrder = {
          orderId: `ar-${this.runIndex}-${liqCid}`,
          clientOrderId: liqCid,
          subAccountId: this.subAccount.subAccountId,
          roundId: round.roundId,
          instrumentId: this.dataset.instrument.instrumentId,
          side: exitSide,
          type: "MARKET",
          purpose: "LIQUIDATION",
          status: "OPEN",
          requestedQty: round.currentQty,
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: this.subAccount.quoteAsset,
          reduceOnly: true,
          postOnly: false,
          createdTs: liqTs,
          updatedTs: liqTs,
        };
        this.ledger.saveOrder(liqOrder);
        const liqNotional = qtyDec.times(dec(liqPx));
        const penalty = fmtDec(liqNotional.times(dec(this.effLiqFeeRate)));
        this.turnoverNotional = this.turnoverNotional.plus(liqNotional);
        const filled = this.machine.recordFill({
          roundId: round.roundId,
          orderId: liqOrder.orderId,
          fillPrice: liqPx,
          fillQty: round.currentQty,
          fee: ZERO_DEC,
          feeAsset: this.subAccount.quoteAsset,
          isMaker: false,
          isLiquidation: true,
          liquidationPenalty: penalty,
          tsUtc: liqTs,
          subAccount: this.subAccount,
        });
        recordRoundStateSnapshot(this.roundStateTimelines, filled.round, liqTs);
        this.totalLiqPenalty = this.totalLiqPenalty.plus(dec(penalty));
        if (meta) {
          const dirSign = round.direction === "long" ? dec("1") : dec("-1");
          const sliceGrossTheo = dec(liqPx)
            .minus(dec(meta.signalRefPrice))
            .times(qtyDec)
            .times(dirSign);
          meta.grossTheoreticalPnl = meta.grossTheoreticalPnl.plus(sliceGrossTheo);
          meta.lastExitPrice = liqPx;
          meta.exitReason = "LIQUIDATION";
          meta.exitFills.push({
            ts: liqTs,
            price: liqPx,
            qty: round.currentQty,
            reason: "LIQUIDATION",
          });
          this.totalGrossTheo = this.totalGrossTheo.plus(sliceGrossTheo);
          this.recordClosedRoundTrade(filled.round, meta, liqTs);
        }
      }
    }

    const { fills, rejections } = this.matcher.processExecutionBar({
      bar: execBar,
      barCloseTs: execCloseTs,
      instrument: this.dataset.instrument,
      markPrice: this.latestMarkPrice,
    });

    for (const rej of rejections) {
      this.ledger.saveOrder({ ...rej.order, status: "REJECTED", updatedTs: rej.tsUtc });
      if (rej.pendingTransferId) {
        this.ledger.voidPendingReserve(rej.pendingTransferId, rej.tsUtc, "void");
      }
      const r = this.ledger.getRound(rej.order.roundId);
      if (r && dec(r.currentQty).isZero()) {
        this.ledger.saveRound({ ...r, status: "CANCELLED", closedTs: rej.tsUtc }, rej.tsUtc);
      }
    }

    const entryFills = this.applySimulatedFills(fills, execBar, execCloseTs);
    const enteredRoundIdsThisBar = new Set(entryFills.map((f) => f.order.roundId));
    if (execBar.timeframe !== "1m" && entryFills.length > 0) {
      for (const ef of entryFills) {
        const newStopFill = this.matcher.evaluateNewlyArmedStopOnBar({
          roundId: ef.order.roundId,
          bar: execBar,
          barCloseTs: execCloseTs,
          instrument: this.dataset.instrument,
          markPrice: this.latestMarkPrice,
          purposes: ["HARD_STOP"],
          assumeMidBarArmed: ef.order.type !== "MARKET",
        });
        if (newStopFill) {
          this.applySimulatedFills([newStopFill], execBar, execCloseTs);
        }
      }
    }

    // H05: Apply mid-bar stop updates (execBar.tsEvent < dueTs <= execCloseTs) AFTER execBar settles
    // so the old resting stop protected execBar, skipping rounds already stopped out on execBar.
    this.applyDuePendingStopUpdates(execCloseTs, execCloseTs);

    for (const round of this.ledger.listRounds({
      subAccountId: this.subAccount.subAccountId,
      activeOnly: true,
    })) {
      if (dec(round.currentQty).lte("0")) continue;
      const trailed = this.machine.evaluateTrailingStopUpdate({
        round,
        instrument: this.dataset.instrument,
        currentHigh: execBar.high,
        currentLow: execBar.low,
      });
      if (trailed) {
        this.ledger.saveRound(trailed, execCloseTs);
        const cancelledStops = this.matcher.cancelOrdersForRound(trailed.roundId, [
          "HARD_STOP",
          "TRAILING_STOP",
        ]);
        closeProtectiveStopIntervals(
          this.stopIntervalsByRound,
          trailed.roundId,
          cancelledStops,
          execCloseTs,
        );
        const exitSide = trailed.direction === "long" ? "SELL" : "BUY";
        const trCid = this.nextCid("tsl");
        const trOrder: ExecutionOrder = {
          orderId: `ar-${this.runIndex}-${trCid}`,
          clientOrderId: trCid,
          subAccountId: this.subAccount.subAccountId,
          roundId: trailed.roundId,
          instrumentId: this.dataset.instrument.instrumentId,
          side: exitSide,
          type: "STOP_MARKET",
          purpose: "TRAILING_STOP",
          status: "OPEN",
          stopPrice: trailed.stopLossPrice,
          requestedQty: trailed.currentQty,
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: this.subAccount.quoteAsset,
          reduceOnly: true,
          postOnly: false,
          createdTs: execCloseTs,
          updatedTs: execCloseTs,
        };
        this.ledger.saveOrder(trOrder);
        this.matcher.submitOrder({
          order: trOrder,
          eligibleTs: execCloseTs,
          signalRefPrice: trailed.stopLossPrice,
        });
        recordProtectiveStopInterval(this.stopIntervalsByRound, trOrder, execCloseTs);
        if (execBar.timeframe !== "1m" && !enteredRoundIdsThisBar.has(trailed.roundId)) {
          const newTrailFill = this.matcher.evaluateNewlyArmedStopOnBar({
            roundId: trailed.roundId,
            bar: execBar,
            barCloseTs: execCloseTs,
            instrument: this.dataset.instrument,
            purposes: ["TRAILING_STOP"],
            assumeMidBarArmed: true,
            triggerOnCloseOnly: true,
          });
          if (newTrailFill) {
            this.applySimulatedFills([newTrailFill], execBar, execCloseTs);
          }
        }
      }

      const latestRound = this.ledger.getRound(round.roundId) ?? (trailed ?? round);
      if (
        latestRound.status === "CLOSED" ||
        latestRound.status === "LIQUIDATED" ||
        dec(latestRound.currentQty).lte("0")
      ) {
        continue;
      }
      if (this.machine.isTimeStopTriggered(latestRound, execCloseTs)) {
        const cancelledOnTimeStop = this.matcher.cancelOrdersForRound(latestRound.roundId);
        closeProtectiveStopIntervals(
          this.stopIntervalsByRound,
          latestRound.roundId,
          cancelledOnTimeStop,
          execCloseTs,
        );
        const exitSide = latestRound.direction === "long" ? "SELL" : "BUY";
        const tsCid = this.nextCid("tstop");
        const tsOrder: ExecutionOrder = {
          orderId: `ar-${this.runIndex}-${tsCid}`,
          clientOrderId: tsCid,
          subAccountId: this.subAccount.subAccountId,
          roundId: latestRound.roundId,
          instrumentId: this.dataset.instrument.instrumentId,
          side: exitSide,
          type: "MARKET",
          purpose: "TIME_STOP",
          status: "OPEN",
          requestedQty: latestRound.currentQty,
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: this.subAccount.quoteAsset,
          reduceOnly: true,
          postOnly: false,
          createdTs: execCloseTs,
          updatedTs: execCloseTs,
        };
        this.ledger.saveOrder(tsOrder);
        this.matcher.submitOrder({
          order: tsOrder,
          eligibleTs: execCloseTs,
          signalRefPrice: execBar.close,
        });
      }
    }

    this.applyFundingWindow(
      execCloseTs,
      execCloseTs,
      execAvailCutoffTs,
      execBar.tsEvent,
    );
  }

  private collectPluginSignalsAtBar(
    visibleBars: readonly BarRecord[],
    cutoffTs: number,
  ): readonly {
    readonly pluginId: string;
    readonly direction: TradeDirection;
    readonly title: string;
  }[] {
    if (visibleBars.length === 0) {
      return [];
    }
    const out: Array<{
      readonly pluginId: string;
      readonly direction: TradeDirection;
      readonly title: string;
    }> = [];
    const sig = this.backtestEngine.evaluateBarSignalAt({
      bars: visibleBars,
      barIndex: visibleBars.length - 1,
      instrument: this.dataset.instrument,
      strategy: this.request.strategy,
      conditionPlan: this.conditionPlan,
      cutoffTs,
      availabilityMode: this.availabilityMode,
    });
    if (sig) {
      out.push({
        pluginId: this.request.strategy.pluginId ?? "condition_plan",
        direction: sig.direction,
        title: `${sig.direction.toUpperCase()} trigger`,
      });
    }
    const extraPlugins = this.request.strategy.extraSignalPlugins ?? [];
    if (extraPlugins.length > 0) {
      const curBar = visibleBars[visibleBars.length - 1]!;
      const extraSlice = visibleBars.slice(-120);
      const extraCtx = createPluginReadonlyContext(
        {
          instrument: this.dataset.instrument,
          timeframe: this.request.timeframe,
          cutoffTs,
          bars: extraSlice,
          derivatives: [],
        },
        { useSourceTsAvailable: this.availabilityMode === "strict_pit" },
      );
      const seen = new Set(out.map((item) => `${item.pluginId}:${item.direction}`));
      const dirFilter = this.request.strategy.directionFilter ?? "both";
      for (const spec of extraPlugins) {
        const plugin = this.registry.get(spec.pluginId);
        if (!plugin) continue;
        try {
          const validatedParams = this.registry.validateParams(spec.pluginId, spec.pluginParams ?? {});
          const result = plugin.compute(extraCtx, validatedParams);
          for (const s of result.signals ?? []) {
            if (s.tsEvent !== curBar.tsEvent) continue;
            if (spec.signalName && s.signalName !== spec.signalName) continue;
            if (s.direction !== "bullish" && s.direction !== "bearish") continue;
            const dir: TradeDirection = s.direction === "bullish" ? "long" : "short";
            if (dirFilter !== "both" && dir !== dirFilter) continue;
            const key = `${spec.pluginId}:${dir}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({
              pluginId: spec.pluginId,
              direction: dir,
              title: s.signalName,
            });
          }
        } catch {
          // Ignore optional extra signal plugin warmup/param errors
        }
      }
    }
    return out;
  }

  private findOpenPositionRound(): PositionRound | null {
    const active = this.ledger.listRounds({
      subAccountId: this.subAccount.subAccountId,
      activeOnly: true,
    });
    return active.find((r) => dec(r.currentQty).gt("0")) ?? null;
  }

  private resolveVisibleHtfHistory(
    barEndTs: number,
    availCutoffTs: number = barEndTs,
  ): VisibleHtfHistory {
    const timeframe = this.htfTf;
    if (timeframe === null || !this.htfPitTimeline) return { bars: [] };
    // Availability and the last allowed event are different clocks. A delayed
    // primary decision cannot expose an HTF bar closing after the primary one.
    const step = timeframeToMs(timeframe);
    const visible = this.htfPitTimeline.getVisibleBarsUpTo(availCutoffTs, barEndTs - step);
    const latest = visible.at(-1);
    if (!latest) return { bars: [], warning: { timeframe, reason: "UNAVAILABLE" } };
    if (this.dataset.instrument.contractType === "equity") return { bars: visible };
    const stale = barCloseTs(latest.tsEvent, timeframe) + step <= barEndTs;
    // On continuous markets a gap cannot count as one EMA, pivot or slope step.
    for (let i = visible.length - 1; i > 0; i--) {
      if (visible[i]!.tsEvent !== visible[i - 1]!.tsEvent + step) {
        return { bars: visible.slice(i), warning: { timeframe, reason: stale ? "STALE" : "GAP" } };
      }
    }
    return stale ? { bars: visible, warning: { timeframe, reason: "STALE" } } : { bars: visible };
  }

  private collectAuxiliaryContext(
    visibleBars: readonly BarRecord[],
    barEndTs: number,
  ): {
    readonly tlbReversalPrice?: DecimalStr;
    readonly auxiliarySignals: Array<{
      readonly pluginId: string;
      readonly signalName: string;
      readonly direction: string;
    }>;
  } {
    const curBar = visibleBars[visibleBars.length - 1];
    let tlbReversalPrice: DecimalStr | undefined;
    const auxiliarySignals: Array<{
      readonly pluginId: string;
      readonly signalName: string;
      readonly direction: string;
    }> = [];
    const auxSlice = visibleBars.slice(-60);
    if (curBar && auxSlice.length > 0) {
      const auxCtx = createPluginReadonlyContext(
        {
          instrument: this.dataset.instrument,
          timeframe: this.request.timeframe,
          cutoffTs: barEndTs,
          bars: auxSlice,
          derivatives: [],
        },
        { useSourceTsAvailable: this.availabilityMode === "strict_pit" },
      );
      const primarySignalIds = new Set<string>([
        ...(this.request.strategy.pluginId ? [this.request.strategy.pluginId] : []),
        ...(this.request.strategy.extraSignalPlugins ?? []).map((p) => p.pluginId),
      ]);
      const auxPluginIds = Array.from(
        new Set([
          "indicator.three-line-break",
          "structure.nison-zones",
          ...this.registry
            .list()
            .filter((d) => d.manifest.kind === "signal" && !primarySignalIds.has(d.manifest.id))
            .map((d) => d.manifest.id),
        ]),
      );
      for (const pluginId of auxPluginIds) {
        const plugin = this.registry.get(pluginId);
        if (!plugin) continue;
        try {
          const validatedParams = this.registry.validateParams(pluginId, {});
          const result = plugin.compute(auxCtx, validatedParams);
          if (pluginId === "indicator.three-line-break") {
            const revSeries = result.series?.tlbReversalLevel;
            if (revSeries && revSeries.length > 0) {
              for (let idx = revSeries.length - 1; idx >= 0; idx -= 1) {
                const pt = revSeries[idx]!;
                if (pt.value !== null) {
                  tlbReversalPrice = this.transform.toDisplayPrice(pt.value);
                  break;
                }
              }
            }
          }
          for (const sig of result.signals ?? []) {
            if (sig.tsEvent === curBar.tsEvent) {
              auxiliarySignals.push({
                pluginId,
                signalName: sig.signalName,
                direction: sig.direction,
              });
            }
          }
        } catch {
          // Ignore missing params / insufficient warmup for optional auxiliary context
        }
      }
    }
    return { tlbReversalPrice, auxiliarySignals };
  }

  private buildWakeupPacket(params: {
    readonly barEndTs: number;
    readonly availCutoffTs?: number;
    readonly visibleBars: readonly BarRecord[];
    readonly triggerReason: string;
    readonly pluginSignals: readonly {
      readonly pluginId: string;
      readonly direction: TradeDirection;
      readonly title: string;
    }[];
    readonly precomputedHtf?: VisibleHtfHistory;
    readonly precomputedKeyLevels?: readonly AgentReplayKeyLevel[];
    readonly precomputedAuxiliary?: {
      readonly tlbReversalPrice?: DecimalStr;
      readonly auxiliarySignals: Array<{
        readonly pluginId: string;
        readonly signalName: string;
        readonly direction: string;
      }>;
    };
  }): AgentReplayWakeupPacket {
    const {
      barEndTs,
      availCutoffTs = barEndTs,
      visibleBars,
      triggerReason,
      pluginSignals,
    } = params;
    const visibleBarIndex = visibleBars.length - 1;
    const curBar = visibleBars[visibleBarIndex]!;
    const recentSlice = visibleBars.slice(Math.max(0, visibleBars.length - 48));
    const recentBars: AgentReplayWakeupBar[] = recentSlice.map((b) => ({
      displayTs: this.transform.toDisplayTs(barCloseTs(b.tsEvent, this.request.timeframe)),
      open: this.transform.toDisplayPrice(b.open),
      high: this.transform.toDisplayPrice(b.high),
      low: this.transform.toDisplayPrice(b.low),
      close: this.transform.toDisplayPrice(b.close),
      volume: b.volume,
    }));

    const atr14Real = computeAtrDecimal(visibleBars, visibleBarIndex, 14);
    this.pendingRealAtr14 = atr14Real;
    this.pendingRealClose = curBar.close;
    this.pendingRealRecentCloses = recentSlice.map((b) => b.close);
    const displayCurrentPrice = this.transform.toDisplayPrice(curBar.close);
    const displayMarkPrice = this.transform.toDisplayPrice(this.latestMarkPrice);
    const displayAtr14 = this.transform.toDisplayPrice(atr14Real);
    const displayCutoffTs = this.transform.toDisplayTs(availCutoffTs);

    const eq = this.getCurrentEquity(this.latestMarkPrice);
    const snap = this.ledger.getBalanceSnapshot(
      this.subAccount.subAccountId,
      this.subAccount.venue,
      this.subAccount.quoteAsset,
    );

    const openRound = this.findOpenPositionRound();
    let activePosition: AgentReplayWakeupPosition | null = null;
    if (openRound) {
      const upnl = calculateUnrealizedPnl({
        direction: openRound.direction,
        entryAvgPrice: openRound.entryAvgPrice,
        currentQty: openRound.currentQty,
        markPrice: this.latestMarkPrice,
      });
      const meta = this.roundAnalytics.get(openRound.roundId);
      const initialRiskDec = meta ? dec(meta.plannedRiskAmount) : dec("0");
      const unrealizedR =
        meta && initialRiskDec.gt("0")
          ? fmtDec(dec(upnl).dividedBy(initialRiskDec).toDecimalPlaces(2))
          : undefined;
      const entryAvg = dec(openRound.entryAvgPrice);
      const rawMfePct =
        meta && entryAvg.gt("0")
          ? openRound.direction === "long"
            ? meta.bestHigh.minus(entryAvg).dividedBy(entryAvg).times(dec("100"))
            : entryAvg.minus(meta.worstLow).dividedBy(entryAvg).times(dec("100"))
          : undefined;
      const mfePct = rawMfePct
        ? fmtDec((rawMfePct.gt("0") ? rawMfePct : dec("0")).toDecimalPlaces(2))
        : undefined;
      activePosition = {
        roundId: openRound.roundId,
        direction: openRound.direction,
        qty: this.transform.toDisplayQty(openRound.currentQty),
        entryAvgPrice: this.transform.toDisplayPrice(openRound.entryAvgPrice),
        stopLossPrice: this.transform.toDisplayPrice(openRound.stopLossPrice),
        ...(openRound.takeProfitTargets[0]
          ? {
              takeProfitPrice: this.transform.toDisplayPrice(
                openRound.takeProfitTargets[0].price,
              ),
            }
          : {}),
        unrealizedPnl: this.transform.toDisplayPnl(upnl),
        openedDisplayTs: this.transform.toDisplayTs(
          openRound.firstFillTs ?? openRound.openedTs,
        ),
        ...(meta ? { initialRiskAmount: this.transform.toDisplayPnl(meta.plannedRiskAmount) } : {}),
        ...(unrealizedR !== undefined ? { unrealizedR } : {}),
        ...(mfePct !== undefined ? { mfePct } : {}),
      };
    }

    let marketRegime: AgentReplayRegimeContext | undefined;
    let higherTfRegime: AgentReplayRegimeContext | undefined;
    const { bars: htfBarsForLevels, warning: higherTfWarning } =
      params.precomputedHtf ?? this.resolveVisibleHtfHistory(barEndTs, availCutoffTs);
    if (!this.hasDelayedBarRevisions && this.availabilityMode !== "strict_pit") {
      marketRegime = this.baseRegimeByTs.get(curBar.tsEvent);
    } else {
      const causalBaseRegime = computeCausalRegimeMap(
        this.registry,
        visibleBars,
        this.dataset.instrument,
        this.request.timeframe,
        this.availabilityMode,
      );
      marketRegime = causalBaseRegime.get(curBar.tsEvent);
    }
    const latestClosedHtf = htfBarsForLevels.at(-1);
    if (this.htfTf !== null && latestClosedHtf) {
      // Filling an older gap can change the regime at the same latest event.
      higherTfRegime = computeCausalRegimeMap(
        this.registry,
        htfBarsForLevels,
        this.dataset.instrument,
        this.htfTf,
        this.availabilityMode,
      ).get(latestClosedHtf.tsEvent);
    }

    const higherTfBars: AgentReplayWakeupBar[] | undefined =
      this.htfTf !== null && htfBarsForLevels.length > 0
        ? htfBarsForLevels.slice(-20).map((hb) => ({
            displayTs: this.transform.toDisplayTs(barCloseTs(hb.tsEvent, this.htfTf!)),
            open: this.transform.toDisplayPrice(hb.open),
            high: this.transform.toDisplayPrice(hb.high),
            low: this.transform.toDisplayPrice(hb.low),
            close: this.transform.toDisplayPrice(hb.close),
            volume: hb.volume,
          }))
        : undefined;

    const higherTfStructure =
      this.htfTf !== null && htfBarsForLevels.length > 0
        ? computeCausalHigherTfStructure({
            htfBars: htfBarsForLevels,
            htfTf: this.htfTf,
            barEndTs,
            availCutoffTs,
            transform: this.transform,
            availabilityMode: this.availabilityMode,
          })
        : undefined;

    const keyLevels =
      params.precomputedKeyLevels ??
      extractCausalKeyLevels({
        baseBars: visibleBars,
        barIndex: visibleBarIndex,
        baseTf: this.request.timeframe,
        htfBars: htfBarsForLevels,
        htfTf: this.htfTf,
        barEndTs,
        availCutoffTs,
        curPrice: curBar.close,
        transform: this.transform,
        availabilityMode: this.availabilityMode,
      });

    const { tlbReversalPrice, auxiliarySignals } =
      params.precomputedAuxiliary ?? this.collectAuxiliaryContext(visibleBars, availCutoffTs);

    const posDesc = activePosition
      ? `OPEN ${activePosition.direction.toUpperCase()} qty=${activePosition.qty} entry=${activePosition.entryAvgPrice} sl=${activePosition.stopLossPrice} upnl=${activePosition.unrealizedPnl}`
      : "FLAT (no open position)";

    const regimeSummaryParts: string[] = [];
    if (marketRegime) {
      regimeSummaryParts.push(
        `Regime(${marketRegime.timeframe})=${marketRegime.regimeCode}:${marketRegime.regimeLabel} bftr=${marketRegime.bftr} clean=${marketRegime.cleanScore}`,
      );
    }
    if (higherTfWarning) {
      regimeSummaryParts.push(`HTF(${higherTfWarning.timeframe})=${higherTfWarning.reason}`);
    }
    if (higherTfRegime) {
      regimeSummaryParts.push(
        `HTF(${higherTfRegime.timeframe})=${higherTfRegime.regimeCode}:${higherTfRegime.regimeLabel} bftr=${higherTfRegime.bftr}`,
      );
    }
    if (higherTfStructure) {
      regimeSummaryParts.push(
        `HTF_Bias(${higherTfStructure.timeframe})=${higherTfStructure.trendBias}`,
      );
    }
    if (keyLevels.length > 0) {
      const levelDesc = keyLevels
        .slice(0, 4)
        .map((lv) => {
          const signedPct = dec(lv.distancePct).gte("0")
            ? `+${lv.distancePct}`
            : lv.distancePct;
          return `${lv.timeframe}:${lv.role}@${lv.price}(${signedPct}%)`;
        })
        .join(",");
      regimeSummaryParts.push(`Levels=[${levelDesc}]`);
    }

    const promptSummary = [
      `Symbol=${this.transform.displaySymbol} TF=${this.request.timeframe}`,
      `Cutoff=${new Date(displayCutoffTs).toISOString()}`,
      `Price=${displayCurrentPrice} ATR14=${displayAtr14}`,
      `Equity=${fmtDec(eq.toDecimalPlaces(2))} Avail=${fmtDec(dec(snap.balances.ASSET_AVAILABLE).toDecimalPlaces(2))}`,
      `Trigger=${triggerReason} | Position=${posDesc}`,
      ...regimeSummaryParts,
      !this.transform.anonymized && this.request.promptPersona
        ? `Persona=${this.request.promptPersona}`
        : "",
    ]
      .filter(Boolean)
      .join(" | ");

    return {
      wakeupIndex: this.wakeupCount,
      runIndex: this.runIndex,
      displaySymbol: this.transform.displaySymbol,
      timeframe: this.request.timeframe,
      displayCutoffTs,
      anonymized: this.transform.anonymized,
      priceNormalized: this.transform.anonymized,
      triggerReason,
      currentPrice: displayCurrentPrice,
      markPrice: displayMarkPrice,
      atr14: displayAtr14,
      ...(this.latestFundingRate !== undefined
        ? { fundingRate: this.latestFundingRate }
        : {}),
      equity: fmtDec(eq.toDecimalPlaces(4)),
      availableMargin: fmtDec(dec(snap.balances.ASSET_AVAILABLE).toDecimalPlaces(4)),
      activePosition,
      recentBars,
      pluginSignals: [...pluginSignals],
      ...(marketRegime ? { marketRegime } : {}),
      ...(higherTfWarning ? { higherTfWarning } : {}),
      ...(higherTfRegime ? { higherTfRegime } : {}),
      ...(higherTfBars ? { higherTfBars } : {}),
      ...(higherTfStructure ? { higherTfStructure } : {}),
      ...(keyLevels.length > 0 ? { keyLevels: [...keyLevels] } : {}),
      ...(tlbReversalPrice !== undefined ? { tlbReversalPrice } : {}),
      ...(auxiliarySignals.length > 0 ? { auxiliarySignals } : {}),
      promptSummary,
    };
  }

  private finalizeRun(): AgentReplayRunResult {
    if (this.finalizedResult) {
      return this.finalizedResult;
    }

    const allBars = this.dataset.bars;
    const warnings: ResearchCoverageWarning[] = [...this.warnings];
    if (allBars.length === 0) {
      const emptyWaterfall = computeSixDimWaterfall({
        initialCapital: this.initialCapital,
        finalEquity: this.initialCapital,
        trades: [],
        netFundingTotal: ZERO_DEC,
        tradingFeesTotal: ZERO_DEC,
        liquidationPenaltyTotal: ZERO_DEC,
        slippageCostTotal: ZERO_DEC,
        latencyDriftTotal: ZERO_DEC,
        grossTheoreticalPnlTotal: ZERO_DEC,
      });
      const metrics = computeBacktestMetrics({
        initialCapital: this.initialCapital,
        finalEquity: this.initialCapital,
        startTs: this.request.startTs,
        endTs: this.request.endTs,
        trades: [],
        equityCurve: [],
        waterfall: emptyWaterfall,
        buyHoldFirstClose: ZERO_DEC,
        buyHoldLastClose: ZERO_DEC,
        turnoverNotional: ZERO_DEC,
      });
      const emptyReport: BacktestReport = {
        runId: `ar-${this.sessionId}-r${this.runIndex}`,
        deterministicDigest: stableDigest({ waterfall: emptyWaterfall, metrics, trades: [] }),
        instrumentId: this.request.instrumentId,
        timeframe: this.request.timeframe,
        startTs: this.request.startTs,
        endTs: this.request.endTs,
        initialCapital: this.initialCapital,
        finalEquity: this.initialCapital,
        waterfall: emptyWaterfall,
        metrics,
        trades: [],
        equityCurve: [],
        warnings,
        availabilityMode: this.availabilityMode,
        availabilityAssumption: this.availabilityAssumption,
      };
      this.finalizedResult = {
        runIndex: this.runIndex,
        seed: this.runSeed,
        report: emptyReport,
        traces: [...this.traces],
        wakeupCount: this.wakeupCount,
        actionCounts: { ...this.actionCounts },
        meanThinkingLatencyMs: 0,
      };
      this.dispose();
      return this.finalizedResult;
    }

    const finalBar =
      this.availabilityMode === "strict_pit"
        ? this.lastVisiblePrimaryBar
        : this.hasDelayedBarRevisions
          ? this.lastVisiblePrimaryBar ?? allBars[allBars.length - 1]!
          : allBars[allBars.length - 1]!;
    if (!finalBar) {
      this.dispose();
      throw new StrictPitUnverifiableError(
        `No PIT-visible terminal bar observed for ${this.request.instrumentId} (${this.request.timeframe}) up to endTs=${this.request.endTs}`,
      );
    }
    const finalEndTs = barCloseTs(finalBar.tsEvent, this.request.timeframe);
    for (const round of this.ledger.listRounds({
      subAccountId: this.subAccount.subAccountId,
      activeOnly: true,
    })) {
      const cancelledOnEod = this.matcher.cancelOrdersForRound(round.roundId);
      closeProtectiveStopIntervals(
        this.stopIntervalsByRound,
        round.roundId,
        cancelledOnEod,
        finalEndTs,
      );
      if (dec(round.currentQty).lte("0")) {
        for (const ord of this.ledger.listOrders({
          roundId: round.roundId,
          activeOnly: true,
        })) {
          this.ledger.saveOrder({ ...ord, status: "CANCELLED", updatedTs: finalEndTs });
          if (ord.planId) {
            this.ledger.voidPendingReserve(`pend-${ord.planId}`, finalEndTs, "void");
          }
        }
        this.ledger.saveRound({ ...round, status: "CANCELLED", closedTs: finalEndTs }, finalEndTs);
        continue;
      }
      const exitSide = round.direction === "long" ? "SELL" : "BUY";
      const eodCid = this.nextCid("eod");
      const eodOrder: ExecutionOrder = {
        orderId: `ar-${this.runIndex}-${eodCid}`,
        clientOrderId: eodCid,
        subAccountId: this.subAccount.subAccountId,
        roundId: round.roundId,
        instrumentId: this.dataset.instrument.instrumentId,
        side: exitSide,
        type: "MARKET",
        purpose: "TIME_STOP",
        status: "OPEN",
        requestedQty: round.currentQty,
        filledQty: ZERO_DEC,
        fee: ZERO_DEC,
        feeAsset: this.subAccount.quoteAsset,
        reduceOnly: true,
        postOnly: false,
        createdTs: finalEndTs,
        updatedTs: finalEndTs,
      };
      this.ledger.saveOrder(eodOrder);
      const takerRate = dec(this.request.takerFeeRate ?? this.spec.defaultTakerFeeRate);
      const qtyDec = dec(round.currentQty);
      const fillPrice = finalBar.close;
      const fee = fmtDec(qtyDec.times(dec(fillPrice)).times(takerRate));
      const res = this.machine.recordFill({
        roundId: round.roundId,
        orderId: eodOrder.orderId,
        fillPrice,
        fillQty: round.currentQty,
        fee,
        feeAsset: this.subAccount.quoteAsset,
        isMaker: false,
        slippageCost: ZERO_DEC,
        latencyDriftCost: ZERO_DEC,
        tsUtc: finalEndTs,
        subAccount: this.subAccount,
      });
      this.turnoverNotional = this.turnoverNotional.plus(qtyDec.times(dec(fillPrice)));
      this.totalTradingFees = this.totalTradingFees.plus(dec(fee));
      const meta = this.roundAnalytics.get(round.roundId);
      if (meta) {
        const dirSign = round.direction === "long" ? dec("1") : dec("-1");
        const sliceGrossTheo = dec(fillPrice)
          .minus(dec(meta.signalRefPrice))
          .times(qtyDec)
          .times(dirSign);
        meta.grossTheoreticalPnl = meta.grossTheoreticalPnl.plus(sliceGrossTheo);
        meta.lastExitPrice = fillPrice;
        meta.exitReason = "END_OF_BACKTEST";
        meta.exitFills.push({
          ts: finalEndTs,
          price: fillPrice,
          qty: round.currentQty,
          reason: "END_OF_BACKTEST",
        });
        this.totalGrossTheo = this.totalGrossTheo.plus(sliceGrossTheo);
        this.recordClosedRoundTrade(res.round, meta, finalEndTs);
      }
    }

    const ledgerCheck = this.ledger.verifyAllTransfersBalanced();
    if (ledgerCheck.unbalancedTransferIds.length > 0 || ledgerCheck.globalSum !== "0") {
      throw new Error(
        `Agent replay ledger invariant violated: unbalanced=${ledgerCheck.unbalancedTransferIds.join(",")}, globalSum=${ledgerCheck.globalSum}`,
      );
    }

    const finalEquity = fmtDec(this.getCurrentEquity(finalBar.close));
    const waterfall = computeSixDimWaterfall({
      initialCapital: this.initialCapital,
      finalEquity,
      trades: this.completedTrades,
      netFundingTotal: fmtDec(this.totalNetFunding),
      tradingFeesTotal: fmtDec(this.totalTradingFees),
      liquidationPenaltyTotal: fmtDec(this.totalLiqPenalty),
      slippageCostTotal: fmtDec(this.totalSlippage),
      latencyDriftTotal: fmtDec(this.totalLatencyDrift),
      grossTheoreticalPnlTotal: fmtDec(this.totalGrossTheo),
    });
    const activeStartBar = allBars[this.warmupBars] ?? allBars[0]!;
    const activeStartTs =
      this.warmupBars > 0
        ? barCloseTs(activeStartBar.tsEvent, this.request.timeframe)
        : this.request.startTs;
    const metrics = computeBacktestMetrics({
      initialCapital: this.initialCapital,
      finalEquity,
      startTs: activeStartTs,
      endTs: this.request.endTs,
      trades: this.completedTrades,
      equityCurve: this.equityCurve,
      waterfall,
      buyHoldFirstClose: this.buyHoldFirstClose ?? ZERO_DEC,
      buyHoldLastClose: finalBar.close,
      turnoverNotional: fmtDec(this.turnoverNotional),
    });

    const report: BacktestReport = {
      runId: `ar-${this.sessionId}-r${this.runIndex}`,
      deterministicDigest: stableDigest({
        waterfall,
        metrics,
        trades: this.completedTrades,
        equityCurve: this.equityCurve,
        traces: this.traces,
      }),
      instrumentId: this.request.instrumentId,
      timeframe: this.request.timeframe,
      startTs: this.request.startTs,
      endTs: this.request.endTs,
      initialCapital: this.initialCapital,
      finalEquity,
      waterfall,
      metrics,
      trades: [...this.completedTrades],
      equityCurve: [...this.equityCurve],
      warnings,
      availabilityMode: this.availabilityMode,
      availabilityAssumption: this.availabilityAssumption,
    };

    const meanThinkingLatencyMs =
      this.traces.length > 0 ? Math.round(this.totalThinkingLatencyMs / this.traces.length) : 0;

    this.finalizedResult = {
      runIndex: this.runIndex,
      seed: this.runSeed,
      report,
      traces: [...this.traces],
      wakeupCount: this.wakeupCount,
      actionCounts: { ...this.actionCounts },
      meanThinkingLatencyMs,
    };
    this.dispose();
    return this.finalizedResult;
  }

  /**
   * Advances simulation bars until either a decision wakeup triggers or the backtest completes.
   */
  advanceToNextWakeup(): StepAdvanceOutcome {
    if (this.finalizedResult) {
      return { done: true, result: this.finalizedResult };
    }
    if (this.pendingWakeup !== null) {
      return { done: false, wakeup: this.pendingWakeup };
    }

    const allBars = this.dataset.bars;

    while (this.currentBarIndex < allBars.length) {
      const i = this.currentBarIndex;
      const bar = allBars[i]!;
      const barEndTs = barCloseTs(bar.tsEvent, this.request.timeframe);
      const primaryDecisionCutoffTs = resolveStrictDecisionCutoffTs(
        barEndTs,
        this.earliestPrimaryAvailByEventTs.get(bar.tsEvent),
        this.availabilityMode,
        this.strictPitMaxFirstArrivalDelayMs,
        this.eventClockDelayMs,
      );

      // Gather eligible 1m execution sub-bars first so decisionCutoffTs advances monotonically
      // past the latest settled sub-bar availability (H03 causal monotonicity).
      const pendingSubBars: Array<{
        readonly tsEvent: number;
        readonly closeTs: number;
        readonly settleTs: number;
      }> = [];
      let maxSubBarAvailTs = -Infinity;
      while (
        this.subBarIdx < this.exec1mEventTimes.length &&
        this.exec1mEventTimes[this.subBarIdx]! < barEndTs
      ) {
        const ebTs = this.exec1mEventTimes[this.subBarIdx]!;
        this.subBarIdx += 1;
        const ebClose = barCloseTs(ebTs, "1m");
        const ebEarliestAvail = this.earliestExec1mAvailByEventTs.get(ebTs);
        if (ebEarliestAvail === undefined) continue;
        if (
          this.availabilityMode === "strict_pit"
            ? ebEarliestAvail > ebClose + this.strictPitMaxFirstArrivalDelayMs
            : ebEarliestAvail > barEndTs + this.eventClockDelayMs
        ) {
          continue;
        }
        const ebSettleTs =
          this.availabilityMode === "strict_pit" || this.eventClockDelayMs > 0
            ? Math.max(ebClose, ebEarliestAvail)
            : ebClose;
        if (ebSettleTs > maxSubBarAvailTs) {
          maxSubBarAvailTs = ebSettleTs;
        }
        pendingSubBars.push({ tsEvent: ebTs, closeTs: ebClose, settleTs: ebSettleTs });
      }
      const rawDecisionCutoffTs =
        pendingSubBars.length > 0
          ? Math.max(primaryDecisionCutoffTs, maxSubBarAvailTs)
          : primaryDecisionCutoffTs;
      if (this.availabilityMode === "strict_pit" && rawDecisionCutoffTs < this.simAvailClockTs) {
        throw new StrictPitUnverifiableError(
          `Out-of-order bar availability inversion for ${this.request.instrumentId} (${this.request.timeframe}): bar ${bar.tsEvent} decision cutoff ${rawDecisionCutoffTs} precedes monotonic simulation clock ${this.simAvailClockTs}`,
        );
      }
      const decisionCutoffTs = Math.max(this.simAvailClockTs, rawDecisionCutoffTs);

      const canWakeHere =
        this.wakeupCount < this.maxWakeups &&
        i >= this.warmupBars &&
        i < allBars.length - 1;
      const visibleBarsForBar =
        this.availabilityMode === "strict_pit" ||
        this.hasDelayedBarRevisions ||
        !this.firstCloseLocked ||
        (this.buyHoldFirstClose === null && i >= this.warmupBars) ||
        canWakeHere
          ? this.resolveVisibleBarsAt(i, decisionCutoffTs)
          : [];
      const lastVisibleBar =
        visibleBarsForBar.length > 0
          ? visibleBarsForBar[visibleBarsForBar.length - 1]
          : undefined;
      const decisionBar =
        lastVisibleBar &&
        lastVisibleBar.tsEvent === bar.tsEvent &&
        lastVisibleBar.isClosed &&
        getEffectiveAvailableTs(lastVisibleBar, this.availabilityMode) <= decisionCutoffTs
          ? lastVisibleBar
          : undefined;
      if (decisionBar) {
        this.lastVisiblePrimaryBar = decisionBar;
      } else if (lastVisibleBar && lastVisibleBar.isClosed) {
        this.lastVisiblePrimaryBar = lastVisibleBar;
      }
      const settlementBar =
        this.availabilityMode === "strict_pit"
          ? decisionBar ?? this.lastVisiblePrimaryBar
          : decisionBar ?? (this.hasDelayedBarRevisions ? this.lastVisiblePrimaryBar : bar);

      if (settlementBar && !this.firstCloseLocked) {
        this.ensureFirstCloseLocked(settlementBar.close);
      }

      let processed1m = 0;
      for (const sb of pendingSubBars) {
        const sbAvailCutoffTs = Math.min(sb.settleTs, decisionCutoffTs);
        if (this.availabilityMode === "strict_pit" && sbAvailCutoffTs < this.simAvailClockTs) {
          throw new StrictPitUnverifiableError(
            `Out-of-order bar availability inversion for ${this.request.instrumentId} (1m): sub-bar ${sb.tsEvent} availability cutoff ${sbAvailCutoffTs} precedes monotonic simulation clock ${this.simAvailClockTs}`,
          );
        }
        const cappedAvailCutoffTs = Math.max(this.simAvailClockTs, sbAvailCutoffTs);
        this.simAvailClockTs = cappedAvailCutoffTs;
        const eb = this.exec1mPitTimeline.getVisibleBarAtEvent(sb.tsEvent, cappedAvailCutoffTs);
        if (!eb || !eb.isClosed) continue;
        this.processSettlementOnSubBar(eb, sb.closeTs, cappedAvailCutoffTs);
        processed1m += 1;
      }
      if (processed1m === 0 && settlementBar) {
        this.processSettlementOnSubBar(settlementBar, barEndTs, decisionCutoffTs);
      }
      if (decisionCutoffTs > this.simAvailClockTs) {
        this.simAvailClockTs = decisionCutoffTs;
      }

      if (i >= this.warmupBars && settlementBar) {
        if (this.buyHoldFirstClose === null) {
          this.buyHoldFirstClose = settlementBar.close;
        }
        const curEq = this.getCurrentEquity(this.latestMarkPrice);
        if (curEq.gt(this.peakEq)) this.peakEq = curEq;
        const dd = this.peakEq.gt(curEq) ? this.peakEq.minus(curEq) : dec("0");
        const ddPct = this.peakEq.gt("0")
          ? dd.dividedBy(this.peakEq).times(dec("100"))
          : dec("0");
        const benchEq = dec(this.initialCapital).times(
          dec(settlementBar.close).dividedBy(dec(this.buyHoldFirstClose)),
        );
        this.equityCurve.push({
          tsEvent: barEndTs,
          equity: fmtDec(curEq),
          drawdown: fmtDec(dd),
          drawdownPct: fmtDec(ddPct),
          benchmarkEquity: fmtDec(benchEq),
        });
      }

      const eligibleForDecision = canWakeHere && decisionBar !== undefined;

      if (eligibleForDecision) {
        const pluginSignals = this.collectPluginSignalsAtBar(visibleBarsForBar, decisionCutoffTs);
        const isStrideBar = (i - this.warmupBars) % this.decisionStrideBars === 0;
        const hasPluginSignal = pluginSignals.length > 0;
        const openPos = this.findOpenPositionRound();
        const isPositionCheckpoint = (() => {
          if (!openPos) return false;
          const anchorTs = openPos.firstFillTs ?? openPos.openedTs;
          const barsHeld = Math.max(
            0,
            Math.round((barEndTs - anchorTs) / timeframeToMs(this.request.timeframe)),
          );
          return barsHeld >= 1 && barsHeld % this.positionStrideBars === 0;
        })();
        let shouldWake =
          this.triggerMode === "signal_plugin"
            ? hasPluginSignal
            : this.triggerMode === "signal_and_position"
              ? hasPluginSignal || isPositionCheckpoint
              : this.triggerMode === "key_level_and_signal"
                ? hasPluginSignal || isPositionCheckpoint
                : this.triggerMode === "bar_close"
                  ? isStrideBar
                  : hasPluginSignal || isStrideBar;

        let triggerReason = hasPluginSignal
          ? pluginSignals[0]!.title &&
            pluginSignals[0]!.title !== `${pluginSignals[0]!.direction.toUpperCase()} trigger`
            ? `SIGNAL:${pluginSignals[0]!.direction.toUpperCase()} (${pluginSignals[0]!.pluginId}:${pluginSignals[0]!.title})`
            : `SIGNAL:${pluginSignals[0]!.direction.toUpperCase()} (${pluginSignals[0]!.pluginId})`
          : openPos
            ? `POSITION_CHECKPOINT (stride=${this.triggerMode === "signal_and_position" || this.triggerMode === "key_level_and_signal" ? this.positionStrideBars : this.decisionStrideBars})`
            : `BAR_CLOSE (stride=${this.decisionStrideBars})`;

        let precomputedHtf: VisibleHtfHistory | undefined;
        let precomputedKeyLevels: readonly AgentReplayKeyLevel[] | undefined;
        let precomputedAuxiliary:
          | {
              readonly tlbReversalPrice?: DecimalStr;
              readonly auxiliarySignals: Array<{
                readonly pluginId: string;
                readonly signalName: string;
                readonly direction: string;
              }>;
            }
          | undefined;

        if (!shouldWake && this.triggerMode === "key_level_and_signal") {
          const visibleBarIndex = visibleBarsForBar.length - 1;
          const curBar = visibleBarsForBar[visibleBarIndex]!;
          precomputedHtf = this.resolveVisibleHtfHistory(barEndTs, decisionCutoffTs);
          const keyLevelPack = extractCausalKeyLevelsWithRaw({
            baseBars: visibleBarsForBar,
            barIndex: visibleBarIndex,
            baseTf: this.request.timeframe,
            htfBars: precomputedHtf.bars,
            htfTf: this.htfTf,
            barEndTs,
            availCutoffTs: decisionCutoffTs,
            curPrice: curBar.close,
            transform: this.transform,
            availabilityMode: this.availabilityMode,
          });
          precomputedKeyLevels = keyLevelPack.levels;
          precomputedAuxiliary = this.collectAuxiliaryContext(visibleBarsForBar, decisionCutoffTs);

          // Evaluate wake-zone triggers strictly on real Decimal values (anonymize only in output).
          const atrDec = dec(computeAtrDecimal(visibleBarsForBar, visibleBarIndex, 14));
          const openDec = dec(curBar.open);
          const highDec = dec(curBar.high);
          const lowDec = dec(curBar.low);
          const closeDec = dec(curBar.close);
          const nearAtrThresh = atrDec.times("0.35");

          const touchedPairs = keyLevelPack.raw
            .map((rawLv, idx) => ({ rawLv, displayLv: keyLevelPack.levels[idx]! }))
            .filter(({ rawLv }) => rawLv.source !== "range_mid")
            .filter(({ rawLv }) => {
              const lvPrice = dec(rawLv.rawPrice);
              if (!lvPrice.gt("0")) return false;
              const bandHit =
                lowDec.lte(lvPrice.times("1.0035")) && highDec.gte(lvPrice.times("0.9965"));
              const nearAtr =
                atrDec.gt("0") && closeDec.minus(lvPrice).abs().lte(nearAtrThresh);
              return bandHit || nearAtr;
            });

          const opposingRole = openPos
            ? openPos.direction === "long"
              ? "resistance"
              : "support"
            : null;
          touchedPairs.sort((a, b) => {
            if (opposingRole) {
              const aOpp = a.rawLv.role === opposingRole ? 0 : 1;
              const bOpp = b.rawLv.role === opposingRole ? 0 : 1;
              if (aOpp !== bOpp) return aOpp - bOpp;
            }
            if (this.htfTf) {
              const aHtf = a.rawLv.timeframe === this.htfTf ? 0 : 1;
              const bHtf = b.rawLv.timeframe === this.htfTf ? 0 : 1;
              if (aHtf !== bHtf) return aHtf - bHtf;
            }
            return a.rawLv.absDistPct.cmp(b.rawLv.absDistPct);
          });
          const bestTouched = touchedPairs[0];

          const barRange = highDec.minus(lowDec);
          const body = closeDec.minus(openDec).abs();
          const bodyRatio = barRange.gt("0") ? body.dividedBy(barRange) : dec("0");
          const closePos = barRange.gt("0") ? closeDec.minus(lowDec).dividedBy(barRange) : dec("0.5");

          if (openPos) {
            const largeBar = atrDec.gt("0") && barRange.gte(atrDec.times("0.8"));
            const isRejection =
              openPos.direction === "long"
                ? largeBar && bodyRatio.gte("0.55") && closeDec.lt(openDec) && closePos.lte("0.33")
                : largeBar && bodyRatio.gte("0.55") && closeDec.gt(openDec) && closePos.gte("0.67");
            if (isRejection) {
              shouldWake = true;
              triggerReason = `POSITION_REJECTION (${openPos.direction.toUpperCase()})`;
            } else if (bestTouched && bestTouched.rawLv.role === opposingRole) {
              shouldWake = true;
              triggerReason = `KEY_LEVEL_TOUCH (${bestTouched.displayLv.timeframe}:${bestTouched.displayLv.role}@${bestTouched.displayLv.price})`;
            }
          } else {
            const paSignal = precomputedAuxiliary.auxiliarySignals.find(
              (sig) =>
                sig.pluginId === "structure.nison-zones" ||
                this.registry.get(sig.pluginId)?.manifest.kind === "signal",
            );
            if (paSignal) {
              shouldWake = true;
              triggerReason = `PA_SIGNAL:${paSignal.direction.toUpperCase()} (${paSignal.pluginId}:${paSignal.signalName})`;
            } else if (bestTouched && i - this.lastKeyLevelWakeupBarIndex >= 2) {
              shouldWake = true;
              this.lastKeyLevelWakeupBarIndex = i;
              triggerReason = `KEY_LEVEL_TOUCH (${bestTouched.displayLv.timeframe}:${bestTouched.displayLv.role}@${bestTouched.displayLv.price})`;
            } else if (i - this.lastKeyLevelWakeupBarIndex >= 2) {
              const bodyTop = openDec.gte(closeDec) ? openDec : closeDec;
              const bodyBot = openDec.lte(closeDec) ? openDec : closeDec;
              const upperWick = highDec.minus(bodyTop);
              const lowerWick = bodyBot.minus(lowDec);
              const prevBar = visibleBarIndex > 0 ? visibleBarsForBar[visibleBarIndex - 1] : undefined;
              const prevHighDec = prevBar ? dec(prevBar.high) : null;
              const prevLowDec = prevBar ? dec(prevBar.low) : null;
              if (atrDec.gt("0") && barRange.gt("0")) {
                const twoBody = body.times("2");
                const isBearPin =
                  barRange.gte(atrDec.times("0.9")) &&
                  upperWick.gte(twoBody) &&
                  upperWick.dividedBy(barRange).gte("0.5") &&
                  closePos.lte("0.35");
                const isBullPin =
                  barRange.gte(atrDec.times("0.9")) &&
                  lowerWick.gte(twoBody) &&
                  lowerWick.dividedBy(barRange).gte("0.5") &&
                  closePos.gte("0.65");
                const isBullImpulse =
                  barRange.gte(atrDec.times("1.2")) &&
                  bodyRatio.gte("0.6") &&
                  closePos.gte("0.7") &&
                  prevHighDec !== null &&
                  closeDec.gt(prevHighDec);
                const isBearImpulse =
                  barRange.gte(atrDec.times("1.2")) &&
                  bodyRatio.gte("0.6") &&
                  closePos.lte("0.3") &&
                  prevLowDec !== null &&
                  closeDec.lt(prevLowDec);
                if (isBullPin) {
                  shouldWake = true;
                  this.lastKeyLevelWakeupBarIndex = i;
                  triggerReason = "PA_BAR:BULLISH (rejection)";
                } else if (isBearPin) {
                  shouldWake = true;
                  this.lastKeyLevelWakeupBarIndex = i;
                  triggerReason = "PA_BAR:BEARISH (rejection)";
                } else if (isBullImpulse) {
                  shouldWake = true;
                  this.lastKeyLevelWakeupBarIndex = i;
                  triggerReason = "PA_BAR:BULLISH (impulse)";
                } else if (isBearImpulse) {
                  shouldWake = true;
                  this.lastKeyLevelWakeupBarIndex = i;
                  triggerReason = "PA_BAR:BEARISH (impulse)";
                }
              }
            }
          }
        }

        if (shouldWake) {
          this.wakeupCount += 1;
          const packet = this.buildWakeupPacket({
            barEndTs,
            availCutoffTs: decisionCutoffTs,
            visibleBars: visibleBarsForBar,
            triggerReason,
            pluginSignals,
            ...(precomputedHtf !== undefined ? { precomputedHtf } : {}),
            ...(precomputedKeyLevels !== undefined ? { precomputedKeyLevels } : {}),
            ...(precomputedAuxiliary !== undefined ? { precomputedAuxiliary } : {}),
          });
          this.pendingBarIndex = i;
          this.pendingVisibleBars = visibleBarsForBar;
          this.pendingWakeup = packet;
          this.pendingDecisionCutoffTs = decisionCutoffTs;
          this.pendingTriggerReason = triggerReason;
          return { done: false, wakeup: packet };
        }
      }

      this.currentBarIndex += 1;
    }

    return { done: true, result: this.finalizeRun() };
  }

  /**
   * Applies the agent's decision for the currently awaiting wakeup, enforcing the dual
   * latency wall (thinkingLatencyMs + orderLatencyMs) and deterministic risk pipeline.
   */
  applyDecision(
    rawDecision: AgentReplayDecisionInput,
    internalOptions?: {
      readonly realPrices?: {
        readonly stopLossPrice?: DecimalStr;
        readonly takeProfitPrice?: DecimalStr;
      };
    },
  ): AgentReplayTraceEntry {
    if (this.pendingBarIndex === null || this.pendingWakeup === null) {
      throw new AgentReplayConflictError(
        `Run ${this.runIndex} of session ${this.sessionId} is not awaiting a decision`,
      );
    }
    const decision = AgentReplayDecisionInputSchema.parse(rawDecision);
    const barIndex = this.pendingBarIndex;
    const wakeup = this.pendingWakeup;
    const rawBar = this.dataset.bars[barIndex]!;
    const barEndTs = barCloseTs(rawBar.tsEvent, this.request.timeframe);
    const decisionCutoffTs = this.pendingDecisionCutoffTs ?? barEndTs;
    const visibleBars =
      this.pendingVisibleBars ?? this.resolveVisibleBarsAt(barIndex, decisionCutoffTs);
    const bar = visibleBars[visibleBars.length - 1] ?? rawBar;
    const visibleBarIndex = Math.max(0, visibleBars.length - 1);

    const thinkingMs = decision.thinkingLatencyMs ?? this.baseThinkingLatencyMs;
    const effectiveLatencyMs = thinkingMs + this.orderLatencyMs;
    const eligibleTs =
      Math.max(decisionCutoffTs, getEffectiveAvailableTs(bar, this.availabilityMode)) +
      effectiveLatencyMs;
    this.totalThinkingLatencyMs += thinkingMs;
    this.actionCounts[decision.action] = (this.actionCounts[decision.action] ?? 0) + 1;

    let executionOutcome: AgentReplayExecutionOutcome = "HOLD";
    let outcomeDetail = decision.rationale;
    let roundId: string | undefined;
    let riskVerdictStatus: "ALLOW" | "RESIZE" | "DENY" | undefined;

    if (decision.action === "HOLD") {
      executionOutcome = "HOLD";
      outcomeDetail = `HOLD: ${decision.rationale}`;
    } else if (decision.action === "OPEN_PLAN") {
      if (!decision.direction) {
        executionOutcome = "RISK_DENIED";
        riskVerdictStatus = "DENY";
        outcomeDetail = "OPEN_PLAN requires direction (long/short)";
      } else {
        const direction = decision.direction;
        const entryType = decision.entryType ?? this.request.strategy.entryType ?? "MARKET";
        let entryPrice = bar.close;
        if (decision.entryPrice) {
          if (entryType === "STOP_MARKET") {
            entryPrice = this.transform.fromDisplayPrice(
              decision.entryPrice,
              this.dataset.instrument.priceTick,
              direction === "long" ? "ceil" : "floor",
            );
            const displayClose = this.transform.toDisplayPrice(bar.close);
            const tick = dec(this.dataset.instrument.priceTick);
            if (
              direction === "long" &&
              dec(decision.entryPrice).gt(dec(displayClose)) &&
              dec(entryPrice).lte(dec(bar.close))
            ) {
              entryPrice = fmtDec(dec(bar.close).plus(tick));
            } else if (
              direction === "short" &&
              dec(decision.entryPrice).lt(dec(displayClose)) &&
              dec(entryPrice).gte(dec(bar.close))
            ) {
              entryPrice = fmtDec(dec(bar.close).minus(tick));
            }
          } else {
            entryPrice = this.transform.fromDisplayPrice(
              decision.entryPrice,
              this.dataset.instrument.priceTick,
              direction === "long" ? "floor" : "ceil",
            );
          }
        }

        const defaultStops = this.backtestEngine.resolveStopsAndTargets({
          direction,
          refPrice: entryPrice,
          bars: visibleBars,
          barIndex: visibleBarIndex,
          instrument: this.dataset.instrument,
          strategy: this.request.strategy,
          signal: { direction },
        });
        const stopLossPrice = internalOptions?.realPrices?.stopLossPrice
          ? roundPriceToTick(
              dec(internalOptions.realPrices.stopLossPrice),
              this.dataset.instrument.priceTick,
              direction === "long" ? "floor" : "ceil",
            )
          : decision.stopLossPrice
            ? this.transform.fromDisplayPrice(
                decision.stopLossPrice,
                this.dataset.instrument.priceTick,
                direction === "long" ? "floor" : "ceil",
              )
            : defaultStops.stopLossPrice;

        const explicitFullTp =
          decision.takeProfitPrice !== undefined ||
          (decision.takeProfitTargets !== undefined &&
            decision.takeProfitTargets.length > 0 &&
            decision.takeProfitTargets
              .reduce((acc, t) => acc.plus(dec(t.ratioPct)), dec("0"))
              .gte("100"));
        const effTrailing =
          decision.trailingStop !== undefined
            ? decision.trailingStop.enabled
              ? decision.trailingStop
              : undefined
            : explicitFullTp
              ? undefined
              : this.request.strategy.trailingStop;
        const takeProfitTargets =
          decision.takeProfitTargets && decision.takeProfitTargets.length > 0
            ? decision.takeProfitTargets.map((t) => ({
                price: this.transform.fromDisplayPrice(
                  t.price,
                  this.dataset.instrument.priceTick,
                  direction === "long" ? "ceil" : "floor",
                ),
                ratioPct: t.ratioPct,
                ...(t.label ? { label: t.label } : {}),
              }))
            : internalOptions?.realPrices?.takeProfitPrice
              ? [
                  {
                    price: roundPriceToTick(
                      dec(internalOptions.realPrices.takeProfitPrice),
                      this.dataset.instrument.priceTick,
                      direction === "long" ? "ceil" : "floor",
                    ),
                    ratioPct: assertDecimalStr("100"),
                    label: "TP1",
                  },
                ]
              : decision.takeProfitPrice
                ? [
                    {
                      price: this.transform.fromDisplayPrice(
                        decision.takeProfitPrice,
                        this.dataset.instrument.priceTick,
                        direction === "long" ? "ceil" : "floor",
                      ),
                      ratioPct: assertDecimalStr("100"),
                      label: "TP1",
                    },
                  ]
              : effTrailing?.enabled && this.request.strategy.takeProfitRR === undefined
                ? []
                : [...defaultStops.takeProfitTargets];

        const planCandidate: TradePlanPayload = {
          subAccountId: this.subAccount.subAccountId,
          instrumentId: this.dataset.instrument.instrumentId,
          direction,
          entryType,
          entryPrice,
          stopLossPrice,
          takeProfitTargets,
          ...(effTrailing ? { trailingStop: effTrailing } : {}),
          ...(this.request.strategy.maxHoldingMs !== undefined
            ? { maxHoldingMs: this.request.strategy.maxHoldingMs }
            : {}),
          sizingMode: this.request.strategy.sizingMode ?? "r_unit",
          rUnitPct: decision.rUnitPct ?? this.request.strategy.rUnitPct ?? assertDecimalStr("1"),
          ...(this.request.strategy.fixedNotional
            ? { fixedNotional: this.request.strategy.fixedNotional }
            : {}),
          ...(this.request.strategy.fixedQty
            ? { fixedQty: this.request.strategy.fixedQty }
            : {}),
          ...(this.request.strategy.leverage !== undefined
            ? { leverage: this.request.strategy.leverage }
            : {}),
          marginMode: this.request.strategy.marginMode ?? "isolated",
          ...(decision.probeRatio
            ? { probeRatio: decision.probeRatio }
            : this.request.strategy.probeRatio
              ? { probeRatio: this.request.strategy.probeRatio }
              : {}),
          validUntilTs:
            entryType === "STOP_MARKET"
              ? barEndTs + (decision.entryExpiryBars ?? 1) * timeframeToMs(this.request.timeframe)
              : entryType === "LIMIT" || entryType === "POST_ONLY"
                ? barEndTs + (decision.entryExpiryBars ?? 2) * timeframeToMs(this.request.timeframe)
                : this.request.endTs + 86_400_000,
          source: "AI",
        };

        const cooldownBars = this.request.strategy.consecutiveLossCooldownBars ?? 6;
        const riskStats = this.ledger.getSubAccountRiskStats(
          this.subAccount.subAccountId,
          decisionCutoffTs,
        );
        if (
          riskStats.consecutiveLosses >= this.subAccount.maxConsecutiveLosses &&
          this.lastLossCloseTs !== null &&
          decisionCutoffTs - this.lastLossCloseTs >= cooldownBars * timeframeToMs(this.request.timeframe)
        ) {
          this.ledger.updateSubAccountRiskStats(this.subAccount.subAccountId, {
            consecutiveLosses: 0,
            updatedTs: decisionCutoffTs,
          });
        }

        this.planSeq += 1;
        const verdict = evaluateRiskPipeline({
          plan: planCandidate,
          instrument: this.dataset.instrument,
          subAccount: this.subAccount,
          systemMode: "ACTIVE",
          principal: "RESEARCH_SCRIPT",
          marketPrice: bar.close,
          markPrice: this.latestMarkPrice,
          nowTs: decisionCutoffTs,
          ledger: this.ledger,
          healthReader: NOOP_HEALTH_READER,
          planIdOverride: `ar-plan-${this.runIndex}-${this.planSeq}`,
          roundIdOverride: `ar-round-${this.runIndex}-${this.planSeq}`,
        });
        riskVerdictStatus = verdict.status;

        if (
          (verdict.status === "ALLOW" || verdict.status === "RESIZE") &&
          verdict.approvedPlan
        ) {
          const plan = verdict.approvedPlan;
          roundId = plan.roundId;
          const entryCid = this.nextCid("ent");
          const ordId = `ar-${this.runIndex}-${entryCid}`;
          const { entryOrder } = this.machine.openOrPrepareRound({
            plan,
            mode: "backtest",
            clientOrderId: entryCid,
            orderId: ordId,
          });
          this.roundAnalytics.set(plan.roundId, {
            signalRefPrice: entryPrice,
            initialStopLossPrice: plan.stopLossPrice,
            plannedRiskAmount: plan.riskAmount,
            grossTheoreticalPnl: dec("0"),
            latencyDriftCost: dec("0"),
            slippageCost: dec("0"),
            bestHigh: dec(entryPrice),
            worstLow: dec(entryPrice),
            lastExitPrice: entryPrice,
            exitReason: "END_OF_BACKTEST",
            exitFills: [],
          });
          this.matcher.submitOrder({
            order: entryOrder,
            eligibleTs,
            signalRefPrice: entryPrice,
            pendingTransferId: plan.pendingTransferId,
            ...(entryType === "LIMIT" || entryType === "POST_ONLY" || entryType === "STOP_MARKET"
              ? { expiresAtTs: plan.expiresAtTs }
              : {}),
          });
          executionOutcome = verdict.status === "RESIZE" ? "RESIZED" : "APPLIED";
          outcomeDetail = `Queued ${direction.toUpperCase()} ${plan.qty} (SL=${plan.stopLossPrice}) eligible after ${effectiveLatencyMs}ms`;
        } else {
          executionOutcome = "RISK_DENIED";
          outcomeDetail =
            verdict.reason || "Risk pipeline denied OPEN_PLAN";
        }
      }
    } else if (decision.action === "TIGHTEN_STOP") {
      const openRound = this.findOpenPositionRound();
      if (!openRound) {
        executionOutcome = "NO_ACTIVE_POSITION";
        outcomeDetail = "No open filled position for TIGHTEN_STOP";
      } else if (!decision.stopLossPrice) {
        executionOutcome = "INVALID_STOP";
        outcomeDetail = "TIGHTEN_STOP requires stopLossPrice";
      } else {
        roundId = openRound.roundId;
        const candidateSl = internalOptions?.realPrices?.stopLossPrice
          ? roundPriceToTick(
              dec(internalOptions.realPrices.stopLossPrice),
              this.dataset.instrument.priceTick,
              "nearest",
            )
          : this.transform.fromDisplayPrice(
              decision.stopLossPrice,
              this.dataset.instrument.priceTick,
              "nearest",
            );
        const curSl = dec(openRound.stopLossPrice);
        const newSl = dec(candidateSl);
        const curPx = dec(bar.close);
        const isTighter =
          openRound.direction === "long"
            ? newSl.gt(curSl) && newSl.lt(curPx)
            : newSl.lt(curSl) && newSl.gt(curPx);
        if (!isTighter) {
          executionOutcome = "INVALID_STOP";
          outcomeDetail = `TIGHTEN_STOP ${candidateSl} violates monotonic reduction (currentSL=${openRound.stopLossPrice}, price=${bar.close})`;
        } else {
          this.pendingStopUpdates.push({
            roundId: openRound.roundId,
            newStopLossPrice: candidateSl,
            eligibleTs,
          });
          executionOutcome = "APPLIED";
          outcomeDetail = `Scheduled stop tighten to ${candidateSl} after ${effectiveLatencyMs}ms`;
        }
      }
    } else if (decision.action === "MOVE_TO_BREAKEVEN") {
      const openRound = this.findOpenPositionRound();
      if (!openRound) {
        executionOutcome = "NO_ACTIVE_POSITION";
        outcomeDetail = "No open filled position for MOVE_TO_BREAKEVEN";
      } else {
        roundId = openRound.roundId;
        const entry = dec(openRound.entryAvgPrice);
        const curPx = dec(bar.close);
        const curSl = dec(openRound.stopLossPrice);
        const inProfit =
          openRound.direction === "long" ? curPx.gt(entry) : curPx.lt(entry);
        const alignedBe = roundPriceToTick(
          entry,
          this.dataset.instrument.priceTick,
          openRound.direction === "long" ? "ceil" : "floor",
        );
        const tightens =
          openRound.direction === "long"
            ? dec(alignedBe).gt(curSl) && dec(alignedBe).lt(curPx)
            : dec(alignedBe).lt(curSl) && dec(alignedBe).gt(curPx);
        if (!inProfit || !tightens) {
          executionOutcome = "INVALID_STOP";
          outcomeDetail = `Cannot move stop to breakeven ${alignedBe} (price=${bar.close}, currentSL=${openRound.stopLossPrice})`;
        } else {
          this.pendingStopUpdates.push({
            roundId: openRound.roundId,
            newStopLossPrice: alignedBe,
            eligibleTs,
          });
          executionOutcome = "APPLIED";
          outcomeDetail = `Scheduled breakeven stop ${alignedBe} after ${effectiveLatencyMs}ms`;
        }
      }
    } else if (decision.action === "REDUCE_POSITION") {
      const openRound = this.findOpenPositionRound();
      if (!openRound) {
        executionOutcome = "NO_ACTIVE_POSITION";
        outcomeDetail = "No open filled position for REDUCE_POSITION";
      } else {
        roundId = openRound.roundId;
        const curQty = dec(openRound.currentQty);
        const ratioPct = dec(decision.reduceRatioPct ?? assertDecimalStr("50"));
        const clampedRatio = ratioPct.lte("0")
          ? dec("50")
          : ratioPct.gt("100")
            ? dec("100")
            : ratioPct;
        const rawReduce = curQty.times(clampedRatio.dividedBy(dec("100")));
        const reduceQty = clampedRatio.eq("100")
          ? fmtDec(curQty)
          : roundDownToStep(rawReduce, this.dataset.instrument.qtyStep);
        if (dec(reduceQty).lte("0")) {
          executionOutcome = "NO_ACTIVE_POSITION";
          outcomeDetail = "Computed reduce qty below qtyStep";
        } else {
          const exitSide = openRound.direction === "long" ? "SELL" : "BUY";
          const redCid = this.nextCid("red");
          const redOrder: ExecutionOrder = {
            orderId: `ar-${this.runIndex}-${redCid}`,
            clientOrderId: redCid,
            subAccountId: this.subAccount.subAccountId,
            roundId: openRound.roundId,
            instrumentId: this.dataset.instrument.instrumentId,
            side: exitSide,
            type: "MARKET",
            purpose: "INTERVENTION_REDUCE",
            status: "OPEN",
            requestedQty: reduceQty,
            filledQty: ZERO_DEC,
            fee: ZERO_DEC,
            feeAsset: this.subAccount.quoteAsset,
            reduceOnly: true,
            postOnly: false,
            createdTs: barEndTs,
            updatedTs: barEndTs,
          };
          this.ledger.saveOrder(redOrder);
          this.matcher.submitOrder({
            order: redOrder,
            eligibleTs,
            signalRefPrice: bar.close,
          });
          executionOutcome = "APPLIED";
          outcomeDetail = `Queued reduce ${reduceQty} at ref ${bar.close} (latency ${effectiveLatencyMs}ms)`;
        }
      }
    } else if (decision.action === "CLOSE_POSITION") {
      const openRound = this.findOpenPositionRound();
      if (!openRound) {
        // Cancel any unfilled PENDING_ENTRY round cleanly
        const pendingRounds = this.ledger.listRounds({
          subAccountId: this.subAccount.subAccountId,
          activeOnly: true,
        });
        if (pendingRounds.length > 0) {
          for (const pr of pendingRounds) {
            const cancelledOnPending = this.matcher.cancelOrdersForRound(pr.roundId);
            closeProtectiveStopIntervals(
              this.stopIntervalsByRound,
              pr.roundId,
              cancelledOnPending,
              barEndTs,
            );
            for (const ord of this.ledger.listOrders({ roundId: pr.roundId, activeOnly: true })) {
              this.ledger.saveOrder({ ...ord, status: "CANCELLED", updatedTs: barEndTs });
              if (ord.planId) {
                this.ledger.voidPendingReserve(`pend-${ord.planId}`, barEndTs, "void");
              }
            }
            this.ledger.saveRound({ ...pr, status: "CANCELLED", closedTs: barEndTs }, barEndTs);
          }
          roundId = pendingRounds[0]!.roundId;
          executionOutcome = "APPLIED";
          outcomeDetail = "Cancelled unfilled pending entry round";
        } else {
          executionOutcome = "NO_ACTIVE_POSITION";
          outcomeDetail = "No open position to close";
        }
      } else {
        roundId = openRound.roundId;
        this.matcher.cancelOrdersForRound(openRound.roundId, ["TAKE_PROFIT"]);
        const exitSide = openRound.direction === "long" ? "SELL" : "BUY";
        const clsCid = this.nextCid("cls");
        const clsOrder: ExecutionOrder = {
          orderId: `ar-${this.runIndex}-${clsCid}`,
          clientOrderId: clsCid,
          subAccountId: this.subAccount.subAccountId,
          roundId: openRound.roundId,
          instrumentId: this.dataset.instrument.instrumentId,
          side: exitSide,
          type: "MARKET",
          purpose: "INTERVENTION_CLOSE",
          status: "OPEN",
          requestedQty: openRound.currentQty,
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: this.subAccount.quoteAsset,
          reduceOnly: true,
          postOnly: false,
          createdTs: barEndTs,
          updatedTs: barEndTs,
        };
        this.ledger.saveOrder(clsOrder);
        this.matcher.submitOrder({
          order: clsOrder,
          eligibleTs,
          signalRefPrice: bar.close,
        });
        executionOutcome = "APPLIED";
        outcomeDetail = `Queued close ${openRound.currentQty} at ref ${bar.close} (latency ${effectiveLatencyMs}ms)`;
      }
    }

    const trace: AgentReplayTraceEntry = {
      traceId: `tr-${this.runIndex}-${wakeup.wakeupIndex}`,
      runIndex: this.runIndex,
      wakeupIndex: wakeup.wakeupIndex,
      tsEvent: barEndTs,
      displayTs: wakeup.displayCutoffTs,
      triggerReason: this.pendingTriggerReason,
      anonymized: this.transform.anonymized,
      marketPrice: wakeup.currentPrice,
      decision,
      effectiveLatencyMs,
      executionOutcome,
      outcomeDetail,
      ...(roundId ? { roundId } : {}),
      ...(riskVerdictStatus ? { riskVerdictStatus } : {}),
      equityAtDecision: fmtDec(this.getCurrentEquity(this.latestMarkPrice).toDecimalPlaces(4)),
    };
    this.traces.push(trace);
    this.pendingBarIndex = null;
    this.pendingVisibleBars = null;
    this.pendingWakeup = null;
    this.pendingRealAtr14 = null;
    this.pendingRealClose = null;
    this.pendingRealRecentCloses = null;
    this.pendingDecisionCutoffTs = null;
    this.pendingTriggerReason = "";
    this.currentBarIndex += 1;
    return trace;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ledger.close();
  }
}

export interface StochasticDecisionParams {
  readonly wakeup: AgentReplayWakeupPacket;
  readonly request: AgentReplayRequest;
  readonly runSeed: number;
  readonly priceTick?: DecimalStr;
  readonly realCurrentPrice?: DecimalStr;
  readonly realAtr14?: DecimalStr;
  readonly realRecentCloses?: readonly DecimalStr[];
  readonly realActivePosition?: {
    readonly direction: TradeDirection;
    readonly entryAvgPrice: DecimalStr;
    readonly stopLossPrice: DecimalStr;
  } | null;
  readonly toDisplayPrice?: (realPrice: DecimalStr) => DecimalStr;
}

export interface StochasticDecisionResult {
  readonly decision: AgentReplayDecisionInput;
  readonly realPrices?: {
    readonly stopLossPrice?: DecimalStr;
    readonly takeProfitPrice?: DecimalStr;
  };
}

/**
 * Seeded temperature-controlled contextual stochastic driver that decides strictly from
 * the point-in-time AgentReplayWakeupPacket, computing internal momentum and SL/TP levels
 * from real tick-rounded Decimals so anonymization never changes fills for the same seed.
 */
export function decideBuiltInStochasticInternal(
  params: StochasticDecisionParams,
): StochasticDecisionResult {
  const { wakeup, request, runSeed } = params;
  const prng = createSeededPrng(runSeed + wakeup.wakeupIndex * 97 + wakeup.runIndex * 7);
  const rawTemp = Number(request.temperature ?? "0.7");
  const temp = Number.isFinite(rawTemp) ? Math.min(2, Math.max(0, rawTemp)) : 0.7;
  const baseThinking = request.thinkingLatencyMs ?? 5000;
  const thinkingJitter = Math.round(baseThinking * (0.8 + prng.next() * 0.4));

  const realCloses = params.realRecentCloses;
  const useRealSeries =
    params.realCurrentPrice !== undefined &&
    realCloses !== undefined &&
    realCloses.length > 0;
  const bars = wakeup.recentBars;
  const scoreClose = useRealSeries
    ? Number(params.realCurrentPrice) || 1
    : Number(wakeup.currentPrice) || 1;
  const prevClose = useRealSeries
    ? realCloses.length >= 4
      ? Number(realCloses[realCloses.length - 4]!) || scoreClose
      : scoreClose
    : bars.length >= 4
      ? Number(bars[bars.length - 4]!.close) || scoreClose
      : scoreClose;
  const lookbackFirst = useRealSeries
    ? Number(realCloses[0]!) || scoreClose
    : bars.length > 0
      ? Number(bars[0]!.close) || scoreClose
      : scoreClose;
  const seriesLen = useRealSeries ? realCloses.length : bars.length;
  const rawScoreAtr = useRealSeries ? Number(params.realAtr14) : Number(wakeup.atr14);
  const scoreAtr = Math.max(scoreClose * 0.002, rawScoreAtr || scoreClose * 0.01);

  const shortMom = (scoreClose - prevClose) / scoreAtr;
  const trendBias = (scoreClose - lookbackFirst) / (scoreAtr * Math.max(1, seriesLen / 4));
  let pluginBias = 0;
  for (const s of wakeup.pluginSignals) {
    pluginBias += s.direction === "long" ? 0.9 : -0.9;
  }
  const noise = (prng.next() * 2 - 1) * temp * 1.15;
  const score = shortMom * 0.65 + trendBias * 0.35 + pluginBias + noise;
  const confidence = Math.min(0.95, Math.max(0.35, 0.5 + Math.abs(score) * 0.18));
  const confDec = dec(confidence.toFixed(2));

  // SL/TP/R math always operates on true Decimal + tickSize; anonymization is applied only at output.
  const priceTick = params.priceTick ?? assertDecimalStr("0.000001");
  const tickDec = dec(priceTick).gt("0") ? dec(priceTick) : dec("0.000001");
  const projectPrice = params.toDisplayPrice ?? ((p: DecimalStr) => p);
  const rawCloseDec = dec(params.realCurrentPrice ?? wakeup.currentPrice);
  const curCloseDec = rawCloseDec.gt("0") ? rawCloseDec : tickDec;
  const rawAtrDec = dec(params.realAtr14 ?? wakeup.atr14);
  const minAtrDec = curCloseDec.times("0.002");
  const atrDec = rawAtrDec.gt(minAtrDec)
    ? rawAtrDec
    : rawAtrDec.gt("0")
      ? minAtrDec
      : curCloseDec.times("0.01");

  const realPos =
    params.realActivePosition !== undefined ? params.realActivePosition : wakeup.activePosition;
  if (realPos) {
    const entryDec = dec(realPos.entryAvgPrice).gt("0") ? dec(realPos.entryAvgPrice) : curCloseDec;
    const stopDec = dec(realPos.stopLossPrice).gt("0") ? dec(realPos.stopLossPrice) : entryDec;
    const profitAtrDec =
      realPos.direction === "long"
        ? curCloseDec.minus(entryDec).dividedBy(atrDec)
        : entryDec.minus(curCloseDec).dividedBy(atrDec);
    const stopPastBe =
      realPos.direction === "long" ? stopDec.gte(entryDec) : stopDec.lte(entryDec);

    if (profitAtrDec.gte("0.8") && !stopPastBe && prng.next() < 0.72) {
      return {
        decision: {
          action: "MOVE_TO_BREAKEVEN",
          rationale: `Stochastic agent locks breakeven (+${profitAtrDec.toFixed(2)} ATR unrealized, score=${score.toFixed(2)})`,
          confidence: fmtDec(confDec),
          thinkingLatencyMs: thinkingJitter,
          actorId: "stochastic-agent",
        },
      };
    }

    if (
      (realPos.direction === "long" && score < -0.95) ||
      (realPos.direction === "short" && score > 0.95)
    ) {
      const doFullClose = Math.abs(score) > 1.35 || prng.next() < 0.45;
      return {
        decision: {
          action: doFullClose ? "CLOSE_POSITION" : "REDUCE_POSITION",
          ...(doFullClose ? {} : { reduceRatioPct: assertDecimalStr("50") }),
          rationale: `Counter-momentum exit signal (score=${score.toFixed(2)}, temp=${temp.toFixed(2)})`,
          confidence: fmtDec(confDec),
          thinkingLatencyMs: thinkingJitter,
          actorId: "stochastic-agent",
        },
      };
    }

    if (profitAtrDec.gte("1.2") && prng.next() < 0.55) {
      const atrStopRaw =
        realPos.direction === "long"
          ? curCloseDec.minus(atrDec.times("0.75"))
          : curCloseDec.plus(atrDec.times("0.75"));
      const chosenRaw =
        realPos.direction === "long"
          ? atrStopRaw.gt(stopDec)
            ? atrStopRaw
            : stopDec
          : atrStopRaw.lt(stopDec)
            ? atrStopRaw
            : stopDec;
      const flooredRaw = chosenRaw.gt(tickDec) ? chosenRaw : tickDec;
      const candidateReal = roundPriceToTick(
        flooredRaw,
        priceTick,
        realPos.direction === "long" ? "floor" : "ceil",
      );
      const candidateDec = dec(candidateReal);
      const validTighten =
        realPos.direction === "long"
          ? candidateDec.gt(stopDec) && candidateDec.lt(curCloseDec)
          : candidateDec.lt(stopDec) && candidateDec.gt(curCloseDec);
      if (validTighten) {
        return {
          decision: {
            action: "TIGHTEN_STOP",
            stopLossPrice: projectPrice(candidateReal),
            rationale: `Trailing profit lock (+${profitAtrDec.toFixed(2)} ATR, score=${score.toFixed(2)})`,
            confidence: fmtDec(confDec),
            thinkingLatencyMs: thinkingJitter,
            actorId: "stochastic-agent",
          },
          realPrices: { stopLossPrice: candidateReal },
        };
      }
    }

    return {
      decision: {
        action: "HOLD",
        rationale: `Hold active ${realPos.direction} (${profitAtrDec.toFixed(2)} ATR, score=${score.toFixed(2)})`,
        confidence: fmtDec(confDec),
        thinkingLatencyMs: thinkingJitter,
        actorId: "stochastic-agent",
      },
    };
  }

  const threshold = Math.max(0.2, 0.42 - temp * 0.12);
  if (Math.abs(score) >= threshold) {
    const dir: TradeDirection = score >= 0 ? "long" : "short";
    if (
      request.strategy.directionFilter &&
      request.strategy.directionFilter !== "both" &&
      request.strategy.directionFilter !== dir
    ) {
      return {
        decision: {
          action: "HOLD",
          rationale: `Filtered out ${dir} entry by directionFilter=${request.strategy.directionFilter}`,
          confidence: assertDecimalStr("0.40"),
          thinkingLatencyMs: thinkingJitter,
          actorId: "stochastic-agent",
        },
      };
    }
    const slDistPct = dec(request.strategy.fixedStopLossPct ?? assertDecimalStr("2")).dividedBy("100");
    const pctSlRaw =
      dir === "long"
        ? curCloseDec.times(dec("1").minus(slDistPct))
        : curCloseDec.times(dec("1").plus(slDistPct));
    const atrSlRaw =
      dir === "long"
        ? curCloseDec.minus(atrDec.times("1.3"))
        : curCloseDec.plus(atrDec.times("1.3"));
    const slRawUnclamped =
      dir === "long"
        ? pctSlRaw.lt(atrSlRaw)
          ? pctSlRaw
          : atrSlRaw
        : pctSlRaw.gt(atrSlRaw)
          ? pctSlRaw
          : atrSlRaw;
    const slRaw = slRawUnclamped.gt(tickDec) ? slRawUnclamped : tickDec;
    const slReal = roundPriceToTick(slRaw, priceTick, dir === "long" ? "floor" : "ceil");
    const slRealDec = dec(slReal);
    const rrDec = dec(request.strategy.takeProfitRR ?? assertDecimalStr("2"));
    const riskDistDec = curCloseDec.minus(slRealDec).abs();
    const tpRawUnclamped =
      dir === "long"
        ? curCloseDec.plus(riskDistDec.times(rrDec))
        : curCloseDec.minus(riskDistDec.times(rrDec));
    const tpRaw = tpRawUnclamped.gt(tickDec) ? tpRawUnclamped : tickDec;
    const tpReal = roundPriceToTick(tpRaw, priceTick, dir === "long" ? "ceil" : "floor");

    const baseRDec = dec(request.strategy.rUnitPct ?? assertDecimalStr("1"));
    const maxRDec = baseRDec.times("1.25");
    const minRDec = dec("0.25");
    const rawScaledR = baseRDec.times(dec("0.7").plus(confDec.times("0.5")));
    const upperClampedR = rawScaledR.lt(maxRDec) ? rawScaledR : maxRDec;
    const scaledRDec = upperClampedR.gt(minRDec) ? upperClampedR : minRDec;

    return {
      decision: {
        action: "OPEN_PLAN",
        direction: dir,
        entryType: request.strategy.entryType ?? "MARKET",
        stopLossPrice: projectPrice(slReal),
        takeProfitPrice: projectPrice(tpReal),
        rUnitPct: fmtDec(scaledRDec.toDecimalPlaces(2)),
        rationale: `Context score=${score.toFixed(2)} (mom=${shortMom.toFixed(2)}, trend=${trendBias.toFixed(2)}, temp=${temp.toFixed(2)})`,
        confidence: fmtDec(confDec),
        thinkingLatencyMs: thinkingJitter,
        actorId: "stochastic-agent",
      },
      realPrices: { stopLossPrice: slReal, takeProfitPrice: tpReal },
    };
  }

  return {
    decision: {
      action: "HOLD",
      rationale: `No edge (score=${score.toFixed(2)}, threshold=${threshold.toFixed(2)})`,
      confidence: fmtDec(confDec),
      thinkingLatencyMs: thinkingJitter,
      actorId: "stochastic-agent",
    },
  };
}

export function decideBuiltInStochastic(
  params: StochasticDecisionParams,
): AgentReplayDecisionInput {
  return decideBuiltInStochasticInternal(params).decision;
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

/**
 * Calls an OpenAI-compatible chat completions endpoint with the point-in-time wakeup packet
 * and records real elapsed inference latency.
 */
export async function decideViaLlmEndpoint(params: {
  readonly wakeup: AgentReplayWakeupPacket;
  readonly request: AgentReplayRequest;
  readonly llmFetch: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<AgentReplayDecisionInput> {
  const { wakeup, request, llmFetch, signal } = params;
  const cfg = request.llmEndpoint;
  if (!cfg) {
    throw new Error("llmEndpoint configuration missing");
  }

  const endpointUrl = normalizeLlmEndpointUrl(cfg.baseUrl);
  const temp = Number(cfg.temperature ?? request.temperature ?? "0.7");
  const systemPrompt =
    cfg.systemPrompt ??
    [
      "You are a disciplined price-action futures execution agent.",
      "You receive ONLY historical point-in-time market context (no future bars).",
      "Core PA discipline:",
      "- Respect higherTfStructure.trendBias (bullish/bearish/range). marketRegime.regimeCode is directionless; never treat +2 as bullish during a bearish higher-timeframe trend.",
      "- Anchor LIMIT entryPrice at real structure retest / key levels (never mechanical close +/- 0.40 ATR).",
      "- Place stopLossPrice beyond the actual swing invalidation extreme plus 0.3-0.6 ATR buffer (never floating entry +/- 1.50 ATR inside a liquidity pool). If structural stop > 2.5 ATR away, HOLD.",
      "- Never enter solely on lagging TLB flips. For fixed-target trades pass trailingStop: {\"enabled\": false}.",
      "- While holding, react immediately to strong opposing key-level rejections or structure breaks even if unrealizedR < 0.85.",
      "Respond strictly with a single JSON object matching:",
      '{"action":"HOLD|OPEN_PLAN|TIGHTEN_STOP|MOVE_TO_BREAKEVEN|REDUCE_POSITION|CLOSE_POSITION","direction":"long|short (for OPEN_PLAN)","entryType":"MARKET|LIMIT|POST_ONLY|STOP_MARKET (optional)","entryExpiryBars":1,"entryPrice":"string decimal (optional)","stopLossPrice":"string decimal (optional)","takeProfitPrice":"string decimal (optional)","takeProfitTargets":[{"price":"string","ratioPct":"string","label":"string"}],"trailingStop":{"enabled":true,"activationR":"1.0","callbackPct":"3.5"},"probeRatio":"0.5 (optional)","rUnitPct":"string decimal (optional)","reduceRatioPct":"string decimal (optional)","rationale":"concise PA reason","confidence":"0.00-1.00"}',
    ].join("\n");

  const startMs = Date.now();
  const timeoutMs = cfg.timeoutMs ?? 30_000;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;

  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (cfg.apiKey) {
    headers.authorization = `Bearer ${cfg.apiKey}`;
  }

  let res: Response;
  try {
    res = await llmFetch(endpointUrl, {
      method: "POST",
      headers,
      signal: combinedSignal,
      body: JSON.stringify({
        model: cfg.model,
        temperature: Number.isFinite(temp) ? temp : 0.7,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: JSON.stringify(wakeup) },
        ],
      }),
    });
  } catch (err) {
    if (signal?.aborted) {
      throw new AgentReplayCancelledError("Agent replay cancelled during LLM request");
    }
    const elapsedMs = Math.max(request.thinkingLatencyMs ?? 1000, Date.now() - startMs);
    return {
      action: "HOLD",
      rationale: `LLM fallback HOLD: ${err instanceof Error ? err.message : String(err)}`,
      thinkingLatencyMs: elapsedMs,
      actorId: cfg.model,
      isFallback: true,
    };
  }

  const elapsedMs = Math.max(request.thinkingLatencyMs ?? 1000, Date.now() - startMs);
  if (res.status === 401 || res.status === 403) {
    throw new Error(`LLM endpoint authentication rejected (HTTP ${res.status})`);
  }
  if (!res.ok) {
    return {
      action: "HOLD",
      rationale: `LLM HTTP ${res.status} fallback HOLD`,
      thinkingLatencyMs: elapsedMs,
      actorId: cfg.model,
      isFallback: true,
    };
  }

  try {
    const payload = (await res.json()) as {
      readonly choices?: readonly {
        readonly message?: { readonly content?: unknown };
      }[];
      readonly action?: unknown;
    };
    const rawContent =
      payload.choices?.[0]?.message?.content !== undefined
        ? payload.choices[0].message.content
        : payload.action !== undefined
          ? JSON.stringify(payload)
          : null;
    if (typeof rawContent !== "string") {
      return {
        action: "HOLD",
        rationale: "LLM empty content fallback HOLD",
        thinkingLatencyMs: elapsedMs,
        actorId: cfg.model,
        isFallback: true,
      };
    }
    const parsedJson = JSON.parse(stripJsonCodeFence(rawContent)) as unknown;
    const validated = AgentReplayDecisionInputSchema.safeParse(parsedJson);
    if (!validated.success) {
      return {
        action: "HOLD",
        rationale: `LLM schema fallback HOLD: ${validated.error.issues[0]?.message ?? "invalid JSON"}`,
        thinkingLatencyMs: elapsedMs,
        actorId: cfg.model,
        isFallback: true,
      };
    }
    return {
      ...validated.data,
      thinkingLatencyMs: validated.data.thinkingLatencyMs ?? elapsedMs,
      actorId: validated.data.actorId ?? cfg.model,
    };
  } catch (err) {
    return {
      action: "HOLD",
      rationale: `LLM parse fallback HOLD: ${err instanceof Error ? err.message : String(err)}`,
      thinkingLatencyMs: elapsedMs,
      actorId: cfg.model,
      isFallback: true,
    };
  }
}

function quantileDecimal(sortedAsc: readonly number[], q: number): DecimalStr {
  if (sortedAsc.length === 0) return ZERO_DEC;
  if (sortedAsc.length === 1) return assertDecimalStr(sortedAsc[0]!.toFixed(4));
  const pos = (sortedAsc.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  const val = sortedAsc[lo]! * (1 - frac) + sortedAsc[hi]! * frac;
  return assertDecimalStr(val.toFixed(4));
}

export function computeMonteCarloSummary(params: {
  readonly runs: readonly AgentReplayRunResult[];
  readonly plannedRuns: number;
  readonly baselineReport?: BacktestReport;
  readonly availabilityMode?: BacktestAvailabilityMode;
}): AgentReplayMonteCarloSummary {
  const { runs, plannedRuns, baselineReport } = params;
  const availabilityMode =
    params.availabilityMode ??
    runs[0]?.report.availabilityMode ??
    baselineReport?.availabilityMode ??
    resolveBacktestAvailabilityMode({});
  const availabilityAssumption = getBacktestAvailabilityAssumption(availabilityMode);
  if (runs.length === 0) {
    return {
      completedRuns: 0,
      plannedRuns,
      medianReturnPct: ZERO_DEC,
      meanReturnPct: ZERO_DEC,
      p10ReturnPct: ZERO_DEC,
      p90ReturnPct: ZERO_DEC,
      bestReturnPct: ZERO_DEC,
      worstReturnPct: ZERO_DEC,
      medianMaxDrawdownPct: ZERO_DEC,
      worstMaxDrawdownPct: ZERO_DEC,
      medianSharpe: ZERO_DEC,
      meanTradesPerRun: ZERO_DEC,
      decisionAgreementRatePct: ZERO_DEC,
      availabilityMode,
      availabilityAssumption,
    };
  }

  const returns = runs.map((r) => Number(r.report.metrics.netReturnPct)).sort((a, b) => a - b);
  const dds = runs.map((r) => Number(r.report.metrics.maxDrawdownPct)).sort((a, b) => a - b);
  const sharpes = runs.map((r) => Number(r.report.metrics.sharpeRatio)).sort((a, b) => a - b);
  const meanRet = returns.reduce((a, b) => a + b, 0) / returns.length;
  const meanTrades =
    runs.reduce((acc, r) => acc + r.report.trades.length, 0) / runs.length;

  // Decision agreement rate across runs per wakeupIndex
  const byWakeup = new Map<number, Map<AgentReplayActionType, number>>();
  for (const run of runs) {
    for (const tr of run.traces) {
      let counts = byWakeup.get(tr.wakeupIndex);
      if (!counts) {
        counts = new Map();
        byWakeup.set(tr.wakeupIndex, counts);
      }
      counts.set(tr.decision.action, (counts.get(tr.decision.action) ?? 0) + 1);
    }
  }
  let agreementSum = 0;
  for (const counts of byWakeup.values()) {
    let total = 0;
    let maxCount = 0;
    for (const c of counts.values()) {
      total += c;
      if (c > maxCount) maxCount = c;
    }
    if (total > 0) agreementSum += (maxCount / total) * 100;
  }
  const agreementPct = byWakeup.size > 0 ? agreementSum / byWakeup.size : 100;

  const medianReturnPct = quantileDecimal(returns, 0.5);

  let baselineComparison: AgentReplayBaselineComparison | undefined;
  if (baselineReport) {
    const netPnls = runs.map((r) => Number(r.report.metrics.netPnl)).sort((a, b) => a - b);
    const medianNetPnl = quantileDecimal(netPnls, 0.5);
    const baseRet = dec(baselineReport.metrics.netReturnPct);
    const basePnl = dec(baselineReport.metrics.netPnl);
    const medianRunLatency = runs
      .map((r) => Number(r.report.waterfall.latencyDriftCost))
      .sort((a, b) => a - b);
    const medLatCost = quantileDecimal(medianRunLatency, 0.5);
    const baseLatCost = dec(baselineReport.waterfall.latencyDriftCost);
    const winsVsBase = runs.filter((r) =>
      dec(r.report.metrics.netReturnPct).gt(baseRet),
    ).length;

    baselineComparison = {
      baselineReport,
      medianAlphaReturnPct: fmtDec(dec(medianReturnPct).minus(baseRet).toDecimalPlaces(4)),
      medianAlphaNetPnl: fmtDec(dec(medianNetPnl).minus(basePnl).toDecimalPlaces(4)),
      winVsBaselineCount: winsVsBase,
      latencyCostDelta: fmtDec(dec(medLatCost).minus(baseLatCost).toDecimalPlaces(4)),
    };
  }

  return {
    completedRuns: runs.length,
    plannedRuns,
    medianReturnPct,
    meanReturnPct: assertDecimalStr(meanRet.toFixed(4)),
    p10ReturnPct: quantileDecimal(returns, 0.1),
    p90ReturnPct: quantileDecimal(returns, 0.9),
    bestReturnPct: assertDecimalStr(returns[returns.length - 1]!.toFixed(4)),
    worstReturnPct: assertDecimalStr(returns[0]!.toFixed(4)),
    medianMaxDrawdownPct: quantileDecimal(dds, 0.5),
    worstMaxDrawdownPct: assertDecimalStr(dds[dds.length - 1]!.toFixed(4)),
    medianSharpe: quantileDecimal(sharpes, 0.5),
    meanTradesPerRun: assertDecimalStr(meanTrades.toFixed(2)),
    decisionAgreementRatePct: assertDecimalStr(agreementPct.toFixed(2)),
    ...(baselineComparison ? { baselineComparison } : {}),
    availabilityMode,
    availabilityAssumption,
  };
}

interface InternalReplaySession {
  readonly sessionId: string;
  readonly request: AgentReplayRequest; // sanitized, NO apiKey
  readonly createdTs: number;
  startedTs?: number;
  completedTs?: number;
  status: AgentReplaySessionStatus;
  progress: AgentReplayProgress;
  pendingWakeup: AgentReplayWakeupPacket | null;
  readonly runs: AgentReplayRunResult[];
  activeRunTraces: AgentReplayTraceEntry[];
  monteCarlo?: AgentReplayMonteCarloSummary;
  baselineReport?: BacktestReport;
  error?: string;
  readonly abortController: AbortController;
  cancelRequested: boolean;
  stepper?: AgentReplayRunStepper;
}

export interface AgentReplayManagerOptions {
  readonly backtestEngine: BacktestEngine;
  readonly dbPath?: string;
  readonly now?: () => number;
  readonly maxSessions?: number;
  readonly llmFetch?: typeof fetch;
}

class AgentReplaySqliteStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS agent_replay_sessions (
        session_id TEXT PRIMARY KEY,
        instrument_id TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        driver_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_replay_created ON agent_replay_sessions(created_ts DESC);
    `);
  }

  save(record: AgentReplaySessionRecord, updatedTs: number): void {
    if (this.closed) return;
    this.db
      .prepare(
        `
        INSERT INTO agent_replay_sessions (
          session_id, instrument_id, timeframe, driver_mode, status, created_ts, updated_ts, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          status = excluded.status,
          updated_ts = excluded.updated_ts,
          payload_json = excluded.payload_json
      `,
      )
      .run(
        record.sessionId,
        record.instrumentId,
        record.timeframe,
        record.driverMode,
        record.status,
        record.createdTs,
        updatedTs,
        JSON.stringify(record),
      );
  }

  private parseStoredRecord(payloadJson: string): AgentReplaySessionRecord | null {
    try {
      const rawObj = JSON.parse(payloadJson) as {
        request?: { slippageModel?: { mode?: unknown } };
      };
      if (rawObj?.request?.slippageModel?.mode === "orderbook_enhanced") {
        rawObj.request.slippageModel.mode = "fixed_bps";
      }
      const parsed = AgentReplaySessionRecordSchema.safeParse(rawObj);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  loadRecent(limit: number): AgentReplaySessionRecord[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        "SELECT payload_json FROM agent_replay_sessions ORDER BY created_ts DESC LIMIT ?",
      )
      .all(limit) as Array<{ payload_json: string }>;
    const restored: AgentReplaySessionRecord[] = [];
    for (const row of rows) {
      const parsed = this.parseStoredRecord(row.payload_json);
      if (parsed) {
        restored.push(parsed);
      }
    }
    return restored.reverse();
  }

  loadUnfinished(): AgentReplaySessionRecord[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        "SELECT payload_json FROM agent_replay_sessions WHERE status IN ('queued', 'running', 'awaiting_decision') ORDER BY created_ts DESC",
      )
      .all() as Array<{ payload_json: string }>;
    const unfinished: AgentReplaySessionRecord[] = [];
    for (const row of rows) {
      const parsed = this.parseStoredRecord(row.payload_json);
      if (parsed) {
        unfinished.push(parsed);
      }
    }
    return unfinished;
  }

  getById(sessionId: string): AgentReplaySessionRecord | null {
    if (this.closed) return null;
    const row = this.db
      .prepare("SELECT payload_json FROM agent_replay_sessions WHERE session_id = ?")
      .get(sessionId) as { payload_json: string } | undefined;
    return row ? this.parseStoredRecord(row.payload_json) : null;
  }

  listSummaries(limit: number, beforeCreatedTs?: number): AgentReplaySessionSummary[] {
    if (this.closed) return [];
    const rows = (
      beforeCreatedTs !== undefined
        ? this.db
            .prepare(
              "SELECT payload_json FROM agent_replay_sessions WHERE created_ts < ? ORDER BY created_ts DESC LIMIT ?",
            )
            .all(beforeCreatedTs, limit)
        : this.db
            .prepare(
              "SELECT payload_json FROM agent_replay_sessions ORDER BY created_ts DESC LIMIT ?",
            )
            .all(limit)
    ) as Array<{ payload_json: string }>;
    const summaries: AgentReplaySessionSummary[] = [];
    for (const row of rows) {
      const parsed = this.parseStoredRecord(row.payload_json);
      if (parsed) {
        const summary = AgentReplaySessionSummarySchema.safeParse(parsed);
        if (summary.success) {
          summaries.push(summary.data);
        }
      }
    }
    return summaries;
  }

  count(): number {
    if (this.closed) return 0;
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM agent_replay_sessions").get() as {
      cnt: number;
    };
    return row.cnt;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

function toSessionSummary(s: InternalReplaySession): AgentReplaySessionSummary {
  const availabilityMode = resolveBacktestAvailabilityMode(s.request);
  return {
    sessionId: s.sessionId,
    instrumentId: s.request.instrumentId,
    timeframe: s.request.timeframe,
    startTs: s.request.startTs,
    endTs: s.request.endTs,
    driverMode: s.request.driverMode,
    status: s.status,
    progress: { ...s.progress },
    createdTs: s.createdTs,
    ...(s.startedTs !== undefined ? { startedTs: s.startedTs } : {}),
    ...(s.completedTs !== undefined ? { completedTs: s.completedTs } : {}),
    anonymized: Boolean(s.request.anonymize?.enabled),
    plannedRuns: s.progress.totalRuns,
    completedRuns: s.runs.length,
    ...(s.monteCarlo ? { medianReturnPct: s.monteCarlo.medianReturnPct } : {}),
    availabilityMode,
    availabilityAssumption: getBacktestAvailabilityAssumption(availabilityMode),
    ...(s.error !== undefined ? { error: s.error } : {}),
  };
}

function toSessionRecord(s: InternalReplaySession): AgentReplaySessionRecord {
  return {
    ...toSessionSummary(s),
    request: s.request,
    pendingWakeup: s.pendingWakeup,
    runs: [...s.runs],
    activeRunTraces: [...s.activeRunTraces],
    ...(s.monteCarlo ? { monteCarlo: s.monteCarlo } : {}),
    ...(s.baselineReport ? { baselineReport: s.baselineReport } : {}),
  };
}

/**
 * Manages Agent Historical Replay sessions across three unified drivers:
 * - external_mcp: step-by-step interactive wakeup/decision protocol
 * - built_in_stochastic: multi-run seeded stochastic Monte Carlo driver
 * - llm_endpoint: OpenAI-compatible HTTP endpoint driver (API key never persisted)
 */
export class AgentReplayManager {
  private readonly backtestEngine: BacktestEngine;
  private readonly store: AgentReplaySqliteStore | null;
  private readonly now: () => number;
  private readonly maxSessions: number;
  private readonly llmFetch: typeof fetch;
  private readonly sessions = new Map<string, InternalReplaySession>();
  private readonly activeTasks = new Set<Promise<void>>();
  private disposed = false;

  constructor(options: AgentReplayManagerOptions) {
    this.backtestEngine = options.backtestEngine;
    this.store = options.dbPath ? new AgentReplaySqliteStore(options.dbPath) : null;
    this.now = options.now ?? (() => Date.now());
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_REPLAY_SESSIONS;
    this.llmFetch = options.llmFetch ?? ((input, init) => fetch(input, init));

    if (this.store) {
      const unfinished = this.store.loadUnfinished();
      const restored = this.store.loadRecent(this.maxSessions);
      const mergedMap = new Map<string, AgentReplaySessionRecord>();
      for (const rec of restored) {
        mergedMap.set(rec.sessionId, rec);
      }
      for (const rec of unfinished) {
        if (!mergedMap.has(rec.sessionId)) {
          mergedMap.set(rec.sessionId, rec);
        }
      }
      for (const rec of mergedMap.values()) {
        let status = rec.status;
        let error = rec.error;
        let completedTs = rec.completedTs;
        let pendingWakeup = rec.pendingWakeup;
        let mutated = false;

        if (status === "queued" || status === "running") {
          status = "failed";
          error = "Interrupted by daemon restart";
          completedTs = completedTs ?? this.now();
          pendingWakeup = null;
          mutated = true;
        } else if (status === "awaiting_decision") {
          status = "cancelled";
          error = "Interactive stepping session ended on daemon restart (prior traces preserved)";
          completedTs = completedTs ?? this.now();
          pendingWakeup = null;
          mutated = true;
        }

        const entry: InternalReplaySession = {
          sessionId: rec.sessionId,
          request: sanitizeAgentReplayRequest(rec.request),
          createdTs: rec.createdTs,
          ...(rec.startedTs !== undefined ? { startedTs: rec.startedTs } : {}),
          ...(completedTs !== undefined ? { completedTs } : {}),
          status,
          progress: rec.progress,
          pendingWakeup,
          runs: [...rec.runs],
          activeRunTraces: [...rec.activeRunTraces],
          ...(rec.monteCarlo ? { monteCarlo: rec.monteCarlo } : {}),
          ...(rec.baselineReport ? { baselineReport: rec.baselineReport } : {}),
          ...(error !== undefined ? { error } : {}),
          abortController: new AbortController(),
          cancelRequested: false,
        };
        if (this.sessions.size < this.maxSessions || mutated) {
          this.sessions.set(entry.sessionId, entry);
        }
        if (mutated) {
          this.persistSession(entry);
        }
      }
      this.pruneHistory();
    }
  }

  private persistSession(entry: InternalReplaySession): void {
    if (!this.store) return;
    this.store.save(toSessionRecord(entry), this.now());
  }

  private pruneHistory(): void {
    if (this.sessions.size <= this.maxSessions) return;
    for (const [id, s] of this.sessions.entries()) {
      if (this.sessions.size <= this.maxSessions) break;
      if (s.status === "completed" || s.status === "cancelled" || s.status === "failed") {
        s.stepper?.dispose();
        this.sessions.delete(id);
        // Never physically delete persisted replay sessions from SQLite.
      }
    }
  }

  private async runDeterministicBaseline(
    request: AgentReplayRequest,
    options?: {
      readonly preloadedRawDataset?: PreloadedRawHistoricalDataset;
      readonly resolvedWarmupBars?: number;
    },
  ): Promise<BacktestReport> {
    const availabilityMode = resolveBacktestAvailabilityMode(request);
    const warmupBars =
      options?.resolvedWarmupBars ??
      (options?.preloadedRawDataset
        ? resolveAgentReplayWarmupBars(
            options.preloadedRawDataset.dataset.bars.length,
            request.warmupBars,
          )
        : request.warmupBars);
    const btReq: BacktestRequest = {
      instrumentId: request.instrumentId,
      timeframe: request.timeframe,
      startTs: request.startTs,
      endTs: request.endTs,
      availabilityMode,
      ...(request.initialCapital ? { initialCapital: request.initialCapital } : {}),
      ...(warmupBars !== undefined ? { warmupBars } : {}),
      ...(request.orderLatencyMs !== undefined ? { orderLatencyMs: request.orderLatencyMs } : {}),
      ...(request.eventClockDelayMs !== undefined
        ? { eventClockDelayMs: request.eventClockDelayMs }
        : {}),
      ...(request.strictPitMaxFirstArrivalDelayMs !== undefined
        ? { strictPitMaxFirstArrivalDelayMs: request.strictPitMaxFirstArrivalDelayMs }
        : {}),
      ...(request.makerFeeRate ? { makerFeeRate: request.makerFeeRate } : {}),
      ...(request.takerFeeRate ? { takerFeeRate: request.takerFeeRate } : {}),
      ...(request.liquidationFeeRate ? { liquidationFeeRate: request.liquidationFeeRate } : {}),
      ...(request.slippageModel ? { slippageModel: request.slippageModel } : {}),
      strategy: request.strategy,
      runLookAheadAudit: false,
      runWarmupDriftAudit: false,
      seed: request.seed ?? 42,
      persistLedger: false,
    };
    return this.backtestEngine.run(btReq, {
      skipValidationSuite: true,
      ...(options?.preloadedRawDataset
        ? { preloadedRawDataset: options.preloadedRawDataset }
        : {}),
    });
  }

  async createSession(rawRequest: AgentReplayRequest): Promise<AgentReplaySessionRecord> {
    if (this.disposed) {
      throw new Error("AgentReplayManager has been disposed");
    }
    const parsed = AgentReplayRequestSchema.parse(rawRequest);
    const sanitized = sanitizeAgentReplayRequest(parsed);
    const plannedRuns =
      parsed.driverMode === "external_mcp" ? 1 : Math.min(10, Math.max(1, parsed.runs ?? 3));

    const sessionId = `ar-${randomUUID().slice(0, 12)}`;
    const entry: InternalReplaySession = {
      sessionId,
      request: sanitized,
      createdTs: this.now(),
      status: parsed.driverMode === "external_mcp" ? "running" : "queued",
      progress: {
        currentRunIndex: 0,
        totalRuns: plannedRuns,
        wakeupsProcessed: 0,
        barsProcessed: 0,
        totalBars: 0,
        percent: 0,
      },
      pendingWakeup: null,
      runs: [],
      activeRunTraces: [],
      abortController: new AbortController(),
      cancelRequested: false,
    };
    this.sessions.set(sessionId, entry);
    this.pruneHistory();
    this.persistSession(entry);

    if (parsed.driverMode === "external_mcp") {
      entry.startedTs = this.now();
      try {
        const availabilityMode = resolveBacktestAvailabilityMode(sanitized);
        const datasetReq: BacktestRequest = {
          instrumentId: sanitized.instrumentId,
          timeframe: sanitized.timeframe,
          startTs: sanitized.startTs,
          endTs: sanitized.endTs,
          availabilityMode,
          ...(sanitized.warmupBars !== undefined ? { warmupBars: sanitized.warmupBars } : {}),
          ...(sanitized.orderLatencyMs !== undefined
            ? { orderLatencyMs: sanitized.orderLatencyMs }
            : {}),
          ...(sanitized.eventClockDelayMs !== undefined
            ? { eventClockDelayMs: sanitized.eventClockDelayMs }
            : {}),
          ...(sanitized.strictPitMaxFirstArrivalDelayMs !== undefined
            ? { strictPitMaxFirstArrivalDelayMs: sanitized.strictPitMaxFirstArrivalDelayMs }
            : {}),
          strategy: sanitized.strategy,
        };
        const preloadedRawDataset = await this.backtestEngine.loadRawHistoricalDataset(datasetReq);
        const dataset = normalizeHistoricalBackfillDataset(
          preloadedRawDataset.dataset,
          datasetReq,
        );
        const resolvedWarmupBars = resolveAgentReplayWarmupBars(
          dataset.bars.length,
          sanitized.warmupBars,
        );
        const htfTf = resolveHigherTimeframe(sanitized.timeframe);
        const htfData = htfTf
          ? await this.backtestEngine.loadHigherTfDataset(datasetReq, htfTf)
          : { bars: [] as readonly BarRecord[], barRevisions: [] as readonly BarRecord[] };
        if (sanitized.compareWithDeterministicBaseline !== false) {
          entry.baselineReport = await this.runDeterministicBaseline(sanitized, {
            preloadedRawDataset,
            resolvedWarmupBars,
          });
        }
        const stepper = new AgentReplayRunStepper({
          sessionId,
          runIndex: 0,
          runSeed: sanitized.seed ?? 42,
          request: sanitized,
          dataset,
          htfBars: htfData.bars,
          htfBarRevisions: htfData.barRevisions,
          backtestEngine: this.backtestEngine,
          registry: this.backtestEngine.registry,
        });
        entry.stepper = stepper;
        const step = stepper.advanceToNextWakeup();
        const prog = stepper.getProgressSnapshot();
        if (step.done) {
          entry.runs.push(step.result);
          entry.activeRunTraces = [...step.result.traces];
          entry.monteCarlo = computeMonteCarloSummary({
            runs: entry.runs,
            plannedRuns: 1,
            baselineReport: entry.baselineReport,
            availabilityMode,
          });
          entry.status = "completed";
          entry.completedTs = this.now();
          entry.pendingWakeup = null;
          entry.stepper = undefined;
          entry.progress = {
            currentRunIndex: 0,
            totalRuns: 1,
            wakeupsProcessed: prog.wakeupsProcessed,
            barsProcessed: prog.totalBars,
            totalBars: prog.totalBars,
            percent: 100,
          };
        } else {
          entry.status = "awaiting_decision";
          entry.pendingWakeup = step.wakeup;
          entry.progress = {
            currentRunIndex: 0,
            totalRuns: 1,
            wakeupsProcessed: prog.wakeupsProcessed,
            barsProcessed: prog.barsProcessed,
            totalBars: prog.totalBars,
            percent:
              prog.totalBars > 0
                ? Math.min(99, Math.round((prog.barsProcessed / prog.totalBars) * 100))
                : 0,
          };
        }
      } catch (err) {
        entry.status = "failed";
        entry.completedTs = this.now();
        entry.error = err instanceof Error ? err.message : String(err);
        entry.stepper?.dispose();
        entry.stepper = undefined;
      }
      this.persistSession(entry);
      return toSessionRecord(entry);
    }

    // Keep full request (including memory-only apiKey) strictly inside the async closure
    const task = this.executeAutoSession(entry, parsed).finally(() => {
      this.activeTasks.delete(task);
    });
    this.activeTasks.add(task);
    return toSessionRecord(entry);
  }

  private async executeAutoSession(
    entry: InternalReplaySession,
    runtimeRequest: AgentReplayRequest,
  ): Promise<void> {
    if (entry.cancelRequested || entry.abortController.signal.aborted || this.disposed) {
      entry.status = "cancelled";
      entry.completedTs = this.now();
      this.persistSession(entry);
      return;
    }

    entry.status = "running";
    entry.startedTs = this.now();
    this.persistSession(entry);
    const plannedRuns = entry.progress.totalRuns;
    const baseSeed = runtimeRequest.seed ?? 42;

    try {
      const availabilityMode = resolveBacktestAvailabilityMode(runtimeRequest);
      const datasetReq: BacktestRequest = {
        instrumentId: runtimeRequest.instrumentId,
        timeframe: runtimeRequest.timeframe,
        startTs: runtimeRequest.startTs,
        endTs: runtimeRequest.endTs,
        availabilityMode,
        ...(runtimeRequest.warmupBars !== undefined
          ? { warmupBars: runtimeRequest.warmupBars }
          : {}),
        ...(runtimeRequest.orderLatencyMs !== undefined
          ? { orderLatencyMs: runtimeRequest.orderLatencyMs }
          : {}),
        ...(runtimeRequest.eventClockDelayMs !== undefined
          ? { eventClockDelayMs: runtimeRequest.eventClockDelayMs }
          : {}),
        ...(runtimeRequest.strictPitMaxFirstArrivalDelayMs !== undefined
          ? { strictPitMaxFirstArrivalDelayMs: runtimeRequest.strictPitMaxFirstArrivalDelayMs }
          : {}),
        strategy: runtimeRequest.strategy,
      };
      const preloadedRawDataset = await this.backtestEngine.loadRawHistoricalDataset(datasetReq);
      const dataset = normalizeHistoricalBackfillDataset(
        preloadedRawDataset.dataset,
        datasetReq,
      );
      const resolvedWarmupBars = resolveAgentReplayWarmupBars(
        dataset.bars.length,
        entry.request.warmupBars,
      );
      const htfTf = resolveHigherTimeframe(runtimeRequest.timeframe);
      const htfData = htfTf
        ? await this.backtestEngine.loadHigherTfDataset(datasetReq, htfTf)
        : { bars: [] as readonly BarRecord[], barRevisions: [] as readonly BarRecord[] };

      if (runtimeRequest.compareWithDeterministicBaseline !== false) {
        entry.baselineReport = await this.runDeterministicBaseline(entry.request, {
          preloadedRawDataset,
          resolvedWarmupBars,
        });
      }

      for (let runIdx = 0; runIdx < plannedRuns; runIdx += 1) {
        if (entry.cancelRequested || entry.abortController.signal.aborted || this.disposed) {
          throw new AgentReplayCancelledError();
        }
        const runSeed = baseSeed + runIdx * 1009;
        const stepper = new AgentReplayRunStepper({
          sessionId: entry.sessionId,
          runIndex: runIdx,
          runSeed,
          request: entry.request,
          dataset,
          htfBars: htfData.bars,
          htfBarRevisions: htfData.barRevisions,
          backtestEngine: this.backtestEngine,
          registry: this.backtestEngine.registry,
        });

        try {
          if (runIdx > 0) {
            entry.activeRunTraces = [];
          }
          while (true) {
            if (entry.cancelRequested || entry.abortController.signal.aborted || this.disposed) {
              throw new AgentReplayCancelledError();
            }
            const step = stepper.advanceToNextWakeup();
            const prog = stepper.getProgressSnapshot();
            if (step.done) {
              entry.runs.push(step.result);
              entry.activeRunTraces = [...step.result.traces];
              entry.monteCarlo = computeMonteCarloSummary({
                runs: entry.runs,
                plannedRuns,
                baselineReport: entry.baselineReport,
                availabilityMode,
              });
              entry.progress = {
                currentRunIndex: runIdx,
                totalRuns: plannedRuns,
                wakeupsProcessed: prog.wakeupsProcessed,
                barsProcessed: prog.totalBars,
                totalBars: prog.totalBars,
                percent: Math.min(99, Math.round(((runIdx + 1) / plannedRuns) * 100)),
              };
              this.persistSession(entry);
              break;
            }

            let trace: AgentReplayTraceEntry;
            if (runtimeRequest.driverMode === "llm_endpoint") {
              const decision = await decideViaLlmEndpoint({
                wakeup: step.wakeup,
                request: runtimeRequest,
                llmFetch: this.llmFetch,
                signal: entry.abortController.signal,
              });
              trace = stepper.applyDecision(decision);
            } else {
              const { decision, realPrices } = decideBuiltInStochasticInternal({
                wakeup: step.wakeup,
                request: runtimeRequest,
                runSeed,
                ...stepper.getStochasticContext(),
              });
              trace = stepper.applyDecision(decision, realPrices ? { realPrices } : undefined);
            }
            entry.activeRunTraces = [...entry.activeRunTraces, trace];
            const barFrac = prog.totalBars > 0 ? prog.barsProcessed / prog.totalBars : 0;
            entry.progress = {
              currentRunIndex: runIdx,
              totalRuns: plannedRuns,
              wakeupsProcessed: prog.wakeupsProcessed,
              barsProcessed: prog.barsProcessed,
              totalBars: prog.totalBars,
              percent: Math.min(99, Math.round(((runIdx + barFrac) / plannedRuns) * 100)),
            };
            if (runtimeRequest.driverMode === "llm_endpoint") {
              this.persistSession(entry);
            }
            if (prog.wakeupsProcessed % 4 === 0) {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          }
        } finally {
          stepper.dispose();
        }
      }

      if (!entry.cancelRequested) {
        entry.status = "completed";
        entry.completedTs = this.now();
        entry.progress = {
          ...entry.progress,
          percent: 100,
        };
        this.persistSession(entry);
      }
    } catch (error) {
      if (
        error instanceof AgentReplayCancelledError ||
        entry.cancelRequested ||
        entry.abortController.signal.aborted ||
        this.disposed
      ) {
        entry.status = "cancelled";
        entry.completedTs = entry.completedTs ?? this.now();
        this.persistSession(entry);
        return;
      }
      entry.status = "failed";
      entry.completedTs = this.now();
      entry.error = error instanceof Error ? error.message : String(error);
      this.persistSession(entry);
    }
  }

  submitDecision(sessionId: string, rawDecision: AgentReplayDecisionInput): AgentReplaySessionRecord {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw new AgentReplayNotFoundError(sessionId);
    }
    if (entry.status !== "awaiting_decision" || !entry.stepper || !entry.pendingWakeup) {
      throw new AgentReplayConflictError(
        `Session ${sessionId} is ${entry.status}, not awaiting_decision`,
      );
    }
    if (
      rawDecision.expectedWakeupIndex !== undefined &&
      rawDecision.expectedWakeupIndex !== entry.pendingWakeup.wakeupIndex
    ) {
      throw new AgentReplayConflictError(
        `Wakeup index mismatch for session ${sessionId}: expected ${rawDecision.expectedWakeupIndex}, pending ${entry.pendingWakeup.wakeupIndex}`,
      );
    }

    const parsedDecision = AgentReplayDecisionInputSchema.parse(rawDecision);
    const trace = entry.stepper.applyDecision(parsedDecision);
    entry.activeRunTraces = [...entry.activeRunTraces, trace];
    let step: ReturnType<AgentReplayRunStepper["advanceToNextWakeup"]>;
    let prog: ReturnType<AgentReplayRunStepper["getProgressSnapshot"]>;
    try {
      step = entry.stepper.advanceToNextWakeup();
      prog = entry.stepper.getProgressSnapshot();
    } catch (error) {
      const failProg = entry.stepper?.getProgressSnapshot();
      entry.status = "failed";
      entry.completedTs = this.now();
      entry.pendingWakeup = null;
      entry.error = error instanceof Error ? error.message : String(error);
      if (failProg) {
        entry.progress = {
          currentRunIndex: 0,
          totalRuns: 1,
          wakeupsProcessed: failProg.wakeupsProcessed,
          barsProcessed: failProg.barsProcessed,
          totalBars: failProg.totalBars,
          percent:
            failProg.totalBars > 0
              ? Math.min(99, Math.round((failProg.barsProcessed / failProg.totalBars) * 100))
              : 0,
        };
      }
      entry.stepper?.dispose();
      entry.stepper = undefined;
      this.persistSession(entry);
      throw error;
    }

    if (step.done) {
      entry.runs.push(step.result);
      entry.activeRunTraces = [...step.result.traces];
      entry.monteCarlo = computeMonteCarloSummary({
        runs: entry.runs,
        plannedRuns: 1,
        baselineReport: entry.baselineReport,
        availabilityMode: resolveBacktestAvailabilityMode(entry.request),
      });
      entry.status = "completed";
      entry.completedTs = this.now();
      entry.pendingWakeup = null;
      entry.stepper.dispose();
      entry.stepper = undefined;
      entry.progress = {
        currentRunIndex: 0,
        totalRuns: 1,
        wakeupsProcessed: prog.wakeupsProcessed,
        barsProcessed: prog.totalBars,
        totalBars: prog.totalBars,
        percent: 100,
      };
    } else {
      entry.status = "awaiting_decision";
      entry.pendingWakeup = step.wakeup;
      entry.progress = {
        currentRunIndex: 0,
        totalRuns: 1,
        wakeupsProcessed: prog.wakeupsProcessed,
        barsProcessed: prog.barsProcessed,
        totalBars: prog.totalBars,
        percent:
          prog.totalBars > 0
            ? Math.min(99, Math.round((prog.barsProcessed / prog.totalBars) * 100))
            : 0,
      };
    }
    this.persistSession(entry);
    return toSessionRecord(entry);
  }

  listSessions(limit = 50, beforeCreatedTs?: number): readonly AgentReplaySessionSummary[] {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const merged = new Map<string, AgentReplaySessionSummary>();
    if (this.store) {
      for (const summary of this.store.listSummaries(safeLimit, beforeCreatedTs)) {
        merged.set(summary.sessionId, summary);
      }
    }
    for (const s of this.sessions.values()) {
      if (beforeCreatedTs !== undefined && s.createdTs >= beforeCreatedTs) {
        continue;
      }
      merged.set(s.sessionId, toSessionSummary(s));
    }
    return Array.from(merged.values())
      .sort((a, b) => b.createdTs - a.createdTs)
      .slice(0, safeLimit);
  }

  getSession(sessionId: string): AgentReplaySessionRecord {
    const entry = this.sessions.get(sessionId);
    if (entry) {
      return toSessionRecord(entry);
    }
    const stored = this.store?.getById(sessionId);
    if (stored) {
      return stored;
    }
    throw new AgentReplayNotFoundError(sessionId);
  }

  cancelSession(sessionId: string): AgentReplaySessionRecord {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      const stored = this.store?.getById(sessionId);
      if (stored) {
        return stored;
      }
      throw new AgentReplayNotFoundError(sessionId);
    }
    if (
      entry.status === "queued" ||
      entry.status === "running" ||
      entry.status === "awaiting_decision"
    ) {
      entry.cancelRequested = true;
      entry.abortController.abort();
      entry.status = "cancelled";
      entry.completedTs = this.now();
      entry.pendingWakeup = null;
      entry.stepper?.dispose();
      entry.stepper = undefined;
      this.persistSession(entry);
    }
    return toSessionRecord(entry);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const s of this.sessions.values()) {
      s.cancelRequested = true;
      s.abortController.abort();
      s.stepper?.dispose();
      s.stepper = undefined;
    }
    await Promise.allSettled(Array.from(this.activeTasks));
    this.store?.close();
  }
}
