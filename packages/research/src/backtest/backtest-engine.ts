import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  BacktestRequestSchema,
  NOOP_HEALTH_READER,
  TimeframeSchema,
  assertDecimalStr,
  isFundingSettlementRecord,
  resolveBacktestAvailabilityMode,
  type BacktestAvailabilityMode,
  type BacktestEquityPoint,
  type BacktestNeighborhoodPoint,
  type BacktestReport,
  type BacktestRequest,
  type BacktestStrategyConfig,
  type BacktestTradeExitFill,
  type BacktestTradeRecord,
  type BacktestValidationSplitResult,
  type BacktestValidationSummary,
  type BacktestWalkForwardWindowResult,
  type BarRecord,
  type DataFoundationPort,
  type DecimalStr,
  type DerivativeRecord,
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
  bpsToRate,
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
import type {
  PluginComputedResult,
} from "@talaria/plugin-sdk";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { barCloseTs, timeframeToMs } from "@talaria/data-foundation";
import { executeLookAheadAudit, resolveSelectedPlugins } from "../audit.js";
import {
  evaluateIndicatorConditionsOnBar,
  resolveIndicatorConditionsPlan,
} from "../indicator-condition.js";
import { BacktestMatchingAdapter, type BacktestSimulatedFill } from "./honest-matching-adapter.js";
import { computeBacktestMetrics, computeSixDimWaterfall } from "./metrics-waterfall.js";
import { PitBarTimeline, getEffectiveAvailableTs } from "./pit-timeline.js";

export const STRICT_PIT_REALTIME_GRACE_MS = 60_000;

export function buildEarliestAvailByEventTs(
  bars: readonly BarRecord[],
  barRevisions: readonly BarRecord[] | undefined,
  availabilityMode: BacktestAvailabilityMode,
): ReadonlyMap<number, number> {
  const source = barRevisions && barRevisions.length > 0 ? barRevisions : bars;
  const earliest = new Map<number, number>();
  for (const b of source) {
    if (!b.isClosed) continue;
    const avail = getEffectiveAvailableTs(b, availabilityMode);
    const prev = earliest.get(b.tsEvent);
    if (prev === undefined || avail < prev) {
      earliest.set(b.tsEvent, avail);
    }
  }
  return earliest;
}

export function resolveStrictDecisionCutoffTs(
  barEndTs: number,
  earliestAvail: number | undefined,
  availabilityMode: BacktestAvailabilityMode,
): number {
  if (
    availabilityMode === "strict_pit" &&
    earliestAvail !== undefined &&
    earliestAvail <= barEndTs + STRICT_PIT_REALTIME_GRACE_MS
  ) {
    return Math.max(barEndTs, earliestAvail);
  }
  return barEndTs;
}

export const EVENT_CLOCK_AVAILABILITY_ASSUMPTION =
  "event_clock: assumes single-revision closed bars are readable at barCloseTs (+ configured orderLatencyMs for order arrival); multi-revision bars retain recorded tsAvailable." as const;

export const STRICT_PIT_AVAILABILITY_ASSUMPTION =
  `strict_pit: enforces recorded sourceTsAvailable ?? tsAvailable <= cutoffTs per bar and per 1m execution bar without timestamp rewriting (real-time coverage grace: ${STRICT_PIT_REALTIME_GRACE_MS}ms).` as const;

export function getBacktestAvailabilityAssumption(mode: BacktestAvailabilityMode): string {
  return mode === "strict_pit"
    ? STRICT_PIT_AVAILABILITY_ASSUMPTION
    : EVENT_CLOCK_AVAILABILITY_ASSUMPTION;
}

export class StrictPitUnverifiableError extends Error {
  readonly code = "STRICT_PIT_UNVERIFIABLE" as const;
  constructor(message: string) {
    super(
      message.startsWith("STRICT_PIT_UNVERIFIABLE")
        ? message
        : `STRICT_PIT_UNVERIFIABLE: ${message}`,
    );
    this.name = "StrictPitUnverifiableError";
  }
}

export interface BacktestSignal {
  readonly direction: TradeDirection;
  readonly stopLossPrice?: DecimalStr;
  readonly takeProfitPrice?: DecimalStr;
}

export type BacktestSignalGenerator = (ctx: {
  readonly bars: readonly BarRecord[];
  readonly currentBar: BarRecord;
  readonly barIndex: number;
  readonly instrument: Instrument;
  readonly strategy: BacktestStrategyConfig;
}) => BacktestSignal | null;

export interface BacktestEngineOptions {
  readonly dataFoundation: DataFoundationPort;
  readonly registry?: PluginRegistry;
  readonly pluginsDir?: string;
  readonly includeClassicIndicators?: boolean;
  readonly ledgerRunsDir?: string;
}

export interface BacktestRunOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: { readonly barsProcessed: number; readonly totalBars: number }) => void;
  readonly signalGenerator?: BacktestSignalGenerator;
  readonly skipValidationSuite?: boolean;
}

export class BacktestPreFlightAuditError extends Error {
  readonly code = "BACKTEST_PREFLIGHT_AUDIT_FAILED";
  constructor(message: string) {
    super(message);
    this.name = "BacktestPreFlightAuditError";
  }
}

export class BacktestCancelledError extends Error {
  constructor(message = "Backtest cancelled") {
    super(message);
    this.name = "BacktestCancelledError";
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
  entryQtySeen: ReturnType<typeof dec>;
  entryPriceWeighted: ReturnType<typeof dec>;
  lastExitPrice: DecimalStr;
  exitReason: string;
  readonly exitFills: BacktestTradeExitFill[];
}

export function computeAtrDecimal(bars: readonly BarRecord[], endIndex: number, period = 14): DecimalStr {
  const start = Math.max(1, endIndex - period + 1);
  let sum = dec("0");
  let count = 0;
  for (let i = start; i <= endIndex; i += 1) {
    const cur = bars[i]!;
    const prev = bars[i - 1];
    const hl = dec(cur.high).minus(dec(cur.low)).abs();
    if (prev) {
      const hc = dec(cur.high).minus(dec(prev.close)).abs();
      const lc = dec(cur.low).minus(dec(prev.close)).abs();
      const tr = hl.gt(hc) ? (hl.gt(lc) ? hl : lc) : hc.gt(lc) ? hc : lc;
      sum = sum.plus(tr);
    } else {
      sum = sum.plus(hl);
    }
    count += 1;
  }
  if (count === 0) {
    const cur = bars[endIndex]!;
    return fmtDec(dec(cur.high).minus(dec(cur.low)).abs());
  }
  return fmtDec(sum.dividedBy(dec(String(count))));
}

function stableDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function normalizeSingleRevisionBars(
  bars: readonly BarRecord[],
  revCountByEventTs: ReadonlyMap<number, number>,
  timeframe: Timeframe,
): BarRecord[] {
  return bars.map((b) => {
    const closeTs = barCloseTs(b.tsEvent, timeframe);
    if (
      (b.revision ?? 1) <= 1 &&
      (revCountByEventTs.get(b.tsEvent) ?? 1) === 1 &&
      b.tsAvailable > closeTs
    ) {
      return { ...b, tsAvailable: closeTs };
    }
    return b;
  });
}

function assertStrictPitCoverage(
  bars: readonly BarRecord[],
  barRevisions: readonly BarRecord[] | undefined,
  request: BacktestRequest,
): void {
  if (bars.length === 0) {
    throw new StrictPitUnverifiableError(
      `No PIT-visible bars found for ${request.instrumentId} (${request.timeframe}) in [${request.startTs}, ${request.endTs}] at cutoffTs=${request.endTs}`,
    );
  }
  const sourceRevs = barRevisions && barRevisions.length > 0 ? barRevisions : bars;
  const earliestByEventTs = new Map<number, number>();
  for (const b of sourceRevs) {
    const eff = getEffectiveAvailableTs(b, "strict_pit");
    const prev = earliestByEventTs.get(b.tsEvent);
    if (prev === undefined || eff < prev) {
      earliestByEventTs.set(b.tsEvent, eff);
    }
  }
  let unverifiedCount = 0;
  let firstUnverifiedTsEvent: number | undefined;
  let firstUnverifiedLagMs = 0;
  for (const [tsEvent, minAvailTs] of earliestByEventTs.entries()) {
    const closeTs = barCloseTs(tsEvent, request.timeframe);
    if (minAvailTs > closeTs + STRICT_PIT_REALTIME_GRACE_MS) {
      unverifiedCount += 1;
      if (firstUnverifiedTsEvent === undefined || tsEvent < firstUnverifiedTsEvent) {
        firstUnverifiedTsEvent = tsEvent;
        firstUnverifiedLagMs = minAvailTs - closeTs;
      }
    }
  }
  if (unverifiedCount > 0) {
    throw new StrictPitUnverifiableError(
      `Missing real-time recorded coverage for ${request.instrumentId} (${request.timeframe}): ${unverifiedCount}/${earliestByEventTs.size} bar(s) exceed ${STRICT_PIT_REALTIME_GRACE_MS}ms grace (first tsEvent=${firstUnverifiedTsEvent}, lagMs=${firstUnverifiedLagMs})`,
    );
  }
}

function normalizeHistoricalBackfillDataset(
  dataset: HistoricalRangeDataset,
  request: BacktestRequest,
): HistoricalRangeDataset {
  const availabilityMode = resolveBacktestAvailabilityMode(request);
  const tf = request.timeframe;
  const inPrimaryRange = (b: BarRecord): boolean =>
    b.tsEvent >= request.startTs &&
    b.tsEvent <= request.endTs &&
    barCloseTs(b.tsEvent, tf) <= request.endTs;
  const inExec1mRange = (eb: BarRecord): boolean =>
    eb.tsEvent >= request.startTs &&
    eb.tsEvent <= request.endTs &&
    barCloseTs(eb.tsEvent, "1m") <= request.endTs;

  if (availabilityMode === "strict_pit") {
    const strictCutoffCeiling = request.endTs + STRICT_PIT_REALTIME_GRACE_MS;
    const bars = dataset.bars.filter(
      (b) => inPrimaryRange(b) && getEffectiveAvailableTs(b, "strict_pit") <= strictCutoffCeiling,
    );
    const barRevisions =
      dataset.barRevisions !== undefined
        ? dataset.barRevisions.filter(
            (b) =>
              inPrimaryRange(b) && getEffectiveAvailableTs(b, "strict_pit") <= strictCutoffCeiling,
          )
        : undefined;
    assertStrictPitCoverage(bars, barRevisions, request);
    const executionBars1m = dataset.executionBars1m.filter(
      (eb) => inExec1mRange(eb) && getEffectiveAvailableTs(eb, "strict_pit") <= strictCutoffCeiling,
    );
    const fundingRates = dataset.fundingRates.filter(
      (d) =>
        d.tsEvent <= request.endTs &&
        getEffectiveAvailableTs(d, "strict_pit") <= strictCutoffCeiling,
    );
    const markPrices = dataset.markPrices.filter(
      (d) =>
        d.tsEvent <= request.endTs &&
        getEffectiveAvailableTs(d, "strict_pit") <= strictCutoffCeiling,
    );
    const indexPrices = dataset.indexPrices.filter(
      (d) =>
        d.tsEvent <= request.endTs &&
        getEffectiveAvailableTs(d, "strict_pit") <= strictCutoffCeiling,
    );
    return {
      ...dataset,
      cutoffTs: strictCutoffCeiling,
      bars,
      ...(barRevisions !== undefined ? { barRevisions } : {}),
      executionBars1m,
      fundingRates,
      markPrices,
      indexPrices,
    };
  }

  const sourceRevs =
    dataset.barRevisions && dataset.barRevisions.length > 0
      ? dataset.barRevisions
      : dataset.bars;
  const revCountByEventTs = new Map<number, number>();
  for (const b of sourceRevs) {
    revCountByEventTs.set(b.tsEvent, (revCountByEventTs.get(b.tsEvent) ?? 0) + 1);
  }
  const bars = normalizeSingleRevisionBars(dataset.bars.filter(inPrimaryRange), revCountByEventTs, tf);
  const barRevisions =
    dataset.barRevisions !== undefined
      ? normalizeSingleRevisionBars(
          dataset.barRevisions.filter(inPrimaryRange),
          revCountByEventTs,
          tf,
        )
      : undefined;

  const exec1mFiltered = dataset.executionBars1m.filter(inExec1mRange);
  const revCount1mByEventTs = new Map<number, number>();
  for (const eb of exec1mFiltered) {
    revCount1mByEventTs.set(eb.tsEvent, (revCount1mByEventTs.get(eb.tsEvent) ?? 0) + 1);
  }
  const executionBars1m = normalizeSingleRevisionBars(exec1mFiltered, revCount1mByEventTs, "1m");

  const normalizeDeriv = (d: DerivativeRecord): DerivativeRecord => {
    if ((d.revision ?? 1) <= 1 && d.tsAvailable > d.tsEvent) {
      return { ...d, tsAvailable: d.tsEvent };
    }
    return d;
  };
  const fundingRates = dataset.fundingRates
    .filter((d) => d.tsEvent <= request.endTs)
    .map(normalizeDeriv);
  const markPrices = dataset.markPrices
    .filter((d) => d.tsEvent <= request.endTs)
    .map(normalizeDeriv);
  const indexPrices = dataset.indexPrices
    .filter((d) => d.tsEvent <= request.endTs)
    .map(normalizeDeriv);

  return {
    ...dataset,
    bars,
    ...(barRevisions !== undefined ? { barRevisions } : {}),
    executionBars1m,
    fundingRates,
    markPrices,
    indexPrices,
  };
}

/**
 * Resolves when a mark_price derivative sample actually becomes observable.
 * Kline-granularity records (e.g. `4h` markPriceKlines) store candle open as `tsEvent`
 * and candle close as `value`, so they must not be consumed until the candle closes.
 */
export function resolveMarkSampleTiming(d: DerivativeRecord): {
  readonly effectiveTs: number;
  readonly isKline: boolean;
} {
  if (d.granularity !== undefined && TimeframeSchema.safeParse(d.granularity).success) {
    return {
      effectiveTs: barCloseTs(d.tsEvent, d.granularity as Timeframe),
      isKline: true,
    };
  }
  return { effectiveTs: d.tsEvent, isKline: false };
}

export interface ObservableMarkSample {
  readonly value: DecimalStr;
  readonly effectiveTs: number;
  readonly isKline: boolean;
}

/**
 * Collects every observable `mark_price` sample inside the current execution bar window
 * in chronological order without overwriting earlier breach samples or consuming future revisions.
 */
export function collectBarMarkSamples(params: {
  readonly markPrices: readonly DerivativeRecord[];
  readonly markIdx: number;
  readonly processedMarkIndices: Set<number>;
  readonly barOpenTs: number;
  readonly barCloseTs: number;
  readonly availCutoffTs?: number;
  readonly availabilityMode: BacktestAvailabilityMode;
}): {
  readonly nextMarkIdx: number;
  readonly samples: readonly ObservableMarkSample[];
} {
  const {
    markPrices,
    processedMarkIndices,
    barOpenTs,
    barCloseTs: windowCloseTs,
    availCutoffTs = windowCloseTs,
    availabilityMode,
  } = params;
  let idx = params.markIdx;
  let nextMarkIdx = idx;
  let advancedPrefix = true;
  const samples: ObservableMarkSample[] = [];

  while (idx < markPrices.length) {
    const mp = markPrices[idx]!;
    const timing = resolveMarkSampleTiming(mp);
    if (timing.effectiveTs > windowCloseTs) break;
    const curIdx = idx;
    idx += 1;
    if (processedMarkIndices.has(curIdx)) {
      if (advancedPrefix) nextMarkIdx = idx;
      continue;
    }
    const availTs = getEffectiveAvailableTs(mp, availabilityMode);
    if (availTs > availCutoffTs) {
      advancedPrefix = false;
      continue;
    }
    processedMarkIndices.add(curIdx);
    if (advancedPrefix) nextMarkIdx = idx;
    const inWindow = timing.isKline
      ? timing.effectiveTs > barOpenTs
      : timing.effectiveTs >= barOpenTs;
    if (inWindow) {
      samples.push({
        value: mp.value,
        effectiveTs: timing.effectiveTs,
        isKline: timing.isKline,
      });
    }
  }

  samples.sort((a, b) => a.effectiveTs - b.effectiveTs);
  return { nextMarkIdx, samples };
}

/**
 * Resolves the latest observable mark price at or before `targetTs` (respecting
 * `effectiveTs <= targetTs` and `effectiveAvailableTs <= settleCutoffTs`).
 */
export function resolveMarkPriceAtTs(params: {
  readonly markPrices: readonly DerivativeRecord[];
  readonly targetTs: number;
  readonly settleCutoffTs: number;
  readonly windowStartTs: number;
  readonly availabilityMode: BacktestAvailabilityMode;
  readonly fallbackPrice: DecimalStr;
}): DecimalStr {
  const { markPrices, targetTs, settleCutoffTs, windowStartTs, availabilityMode, fallbackPrice } =
    params;
  let bestTs = -Infinity;
  let bestPrice: DecimalStr | null = null;
  for (const mp of markPrices) {
    const timing = resolveMarkSampleTiming(mp);
    if (timing.effectiveTs > targetTs) continue;
    const inWindow = timing.isKline
      ? timing.effectiveTs > windowStartTs
      : timing.effectiveTs >= windowStartTs;
    if (!inWindow) continue;
    if (getEffectiveAvailableTs(mp, availabilityMode) > settleCutoffTs) continue;
    if (timing.effectiveTs >= bestTs) {
      bestTs = timing.effectiveTs;
      bestPrice = mp.value;
    }
  }
  return bestPrice ?? fallbackPrice;
}

/**
 * Advances through funding rate records up to `maxTs`, enforcing PIT record visibility,
 * skipping non-settlement (predicted/live) quotes, and settling each round idempotently
 * using the mark price observable at settlement time.
 */
export function applyFundingSettlementWindow(params: {
  readonly ledger: TwoPhaseLedger;
  readonly subAccount: SubAccountConfig;
  readonly fundingRates: readonly DerivativeRecord[];
  readonly fundingIdx: number;
  readonly maxTs: number;
  readonly settleTs: number;
  readonly latestMarkPrice: DecimalStr;
  readonly transferIdPrefix: "btfund" | "arfund";
  readonly availabilityMode?: BacktestAvailabilityMode;
  readonly settleCutoffTs?: number;
  readonly markPrices?: readonly DerivativeRecord[];
  readonly markWindowStartTs?: number;
  readonly fallbackMarkPrice?: DecimalStr;
  readonly processedFundingIndices?: Set<number>;
  readonly onRecordSeen?: (record: DerivativeRecord) => void;
}): {
  readonly nextFundingIdx: number;
  readonly netFundingDelta: ReturnType<typeof dec>;
} {
  const {
    ledger,
    subAccount,
    fundingRates,
    maxTs,
    settleTs,
    latestMarkPrice,
    transferIdPrefix,
    availabilityMode = "event_clock",
    settleCutoffTs = settleTs,
    markPrices,
    markWindowStartTs = maxTs,
    fallbackMarkPrice = latestMarkPrice,
    processedFundingIndices,
    onRecordSeen,
  } = params;
  let idx = params.fundingIdx;
  let nextFundingIdx = idx;
  let advancedPrefix = true;
  let netFundingDelta = dec("0");

  while (idx < fundingRates.length && fundingRates[idx]!.tsEvent <= maxTs) {
    const fr = fundingRates[idx]!;
    const curIdx = idx;
    idx += 1;
    if (processedFundingIndices?.has(curIdx)) {
      if (advancedPrefix) nextFundingIdx = idx;
      continue;
    }
    const frAvailTs = getEffectiveAvailableTs(fr, availabilityMode);
    if (frAvailTs > settleCutoffTs) {
      // Keep cursor before delayed funding records so later windows process them once visible.
      advancedPrefix = false;
      continue;
    }
    processedFundingIndices?.add(curIdx);
    if (advancedPrefix) nextFundingIdx = idx;
    onRecordSeen?.(fr);
    if (!isFundingSettlementRecord(fr)) {
      continue;
    }
    const markAtSettle = markPrices
      ? resolveMarkPriceAtTs({
          markPrices,
          targetTs: fr.tsEvent,
          settleCutoffTs,
          windowStartTs: markWindowStartTs,
          availabilityMode,
          fallbackPrice: fallbackMarkPrice,
        })
      : fallbackMarkPrice;
    for (const round of ledger.listRounds({
      subAccountId: subAccount.subAccountId,
      activeOnly: true,
    })) {
      if (dec(round.currentQty).lte("0")) continue;
      if ((round.firstFillTs ?? round.openedTs) > fr.tsEvent) continue;
      const transferId = `${transferIdPrefix}-${round.roundId}-${fr.tsEvent}`;
      if (ledger.getTransfer(transferId)) continue;
      const notional = dec(round.currentQty).times(dec(markAtSettle));
      const rawPayment = notional.times(dec(fr.value));
      const signedCashflow =
        round.direction === "long" ? rawPayment.negated() : rawPayment;
      ledger.bookFunding({
        transferId,
        subAccountId: subAccount.subAccountId,
        venue: subAccount.venue,
        asset: subAccount.quoteAsset,
        roundId: round.roundId,
        amount: fmtDec(signedCashflow),
        tsUtc: settleTs,
      });
      ledger.saveRound(
        {
          ...round,
          netFunding: fmtDec(dec(round.netFunding).plus(signedCashflow)),
        },
        settleTs,
      );
      netFundingDelta = netFundingDelta.plus(signedCashflow);
    }
  }

  return { nextFundingIdx, netFundingDelta };
}

export class BacktestEngine {
  private readonly dataFoundation: DataFoundationPort;
  readonly registry: PluginRegistry;
  private readonly ledgerRunsDir?: string;

  constructor(options: BacktestEngineOptions) {
    this.dataFoundation = options.dataFoundation;
    this.registry =
      options.registry ??
      new PluginRegistry({
        pluginsDir: options.pluginsDir,
        includeClassic: options.includeClassicIndicators !== false,
      });
    this.ledgerRunsDir = options.ledgerRunsDir;
  }

  async loadHistoricalDataset(request: BacktestRequest): Promise<HistoricalRangeDataset> {
    const dataset = await this.loadDataset(request);
    const hydrated = await this.hydrateBarRevisionsIfNeeded(request, dataset);
    return normalizeHistoricalBackfillDataset(hydrated, request);
  }

  /**
   * Loads native higher-timeframe bars and revisions (including pre-`startTs` warmup bars)
   * without performing any local K-line aggregation.
   */
  async loadHigherTfDataset(
    request: BacktestRequest,
    htfTf: Timeframe,
    warmupBarCount = 120,
  ): Promise<{
    readonly bars: readonly BarRecord[];
    readonly barRevisions: readonly BarRecord[];
  }> {
    const availabilityMode = resolveBacktestAvailabilityMode(request);
    const htfMs = timeframeToMs(htfTf);
    const warmupStartTs = Math.max(0, request.startTs - Math.max(1, warmupBarCount) * htfMs);
    const queryCutoffTs =
      availabilityMode === "strict_pit"
        ? request.endTs + STRICT_PIT_REALTIME_GRACE_MS
        : Number.MAX_SAFE_INTEGER;

    let rawBars: readonly BarRecord[] = [];
    let rawRevisions: readonly BarRecord[] | undefined;

    if (this.dataFoundation.queryHistoricalRange) {
      const htfDataset = await this.dataFoundation.queryHistoricalRange({
        instrumentId: request.instrumentId,
        timeframe: htfTf,
        startTs: warmupStartTs,
        endTs: request.endTs,
        cutoffTs: queryCutoffTs,
        includeExecutionBars1m: false,
        includeDerivatives: false,
        includeAllBarRevisions: true,
        localOnly: true,
      });
      rawBars = htfDataset.bars;
      rawRevisions = htfDataset.barRevisions;
    } else {
      const view = await this.dataFoundation.queryPit({
        instrumentId: request.instrumentId,
        timeframe: htfTf,
        cutoffTs:
          availabilityMode === "strict_pit"
            ? request.endTs + STRICT_PIT_REALTIME_GRACE_MS
            : request.endTs,
        limitBars: 1_000,
        maxEventTs: request.endTs,
        includeDerivatives: false,
        localOnly: true,
      });
      rawBars = view.bars;
    }

    const inWindow = (b: BarRecord): boolean =>
      b.timeframe === htfTf &&
      b.tsEvent >= warmupStartTs &&
      b.tsEvent <= request.endTs &&
      barCloseTs(b.tsEvent, htfTf) <= request.endTs;

    if (availabilityMode === "strict_pit") {
      const strictCutoffCeiling = request.endTs + STRICT_PIT_REALTIME_GRACE_MS;
      const bars = rawBars.filter(
        (b) => inWindow(b) && getEffectiveAvailableTs(b, "strict_pit") <= strictCutoffCeiling,
      );
      const barRevisions = (rawRevisions ?? []).filter(
        (b) => inWindow(b) && getEffectiveAvailableTs(b, "strict_pit") <= strictCutoffCeiling,
      );
      return { bars, barRevisions };
    }

    const filteredBars = rawBars.filter(inWindow);
    const filteredRevs = rawRevisions?.filter(inWindow);
    const sourceRevs = filteredRevs && filteredRevs.length > 0 ? filteredRevs : filteredBars;
    const revCountByEventTs = new Map<number, number>();
    for (const b of sourceRevs) {
      revCountByEventTs.set(b.tsEvent, (revCountByEventTs.get(b.tsEvent) ?? 0) + 1);
    }
    return {
      bars: normalizeSingleRevisionBars(filteredBars, revCountByEventTs, htfTf),
      barRevisions: filteredRevs
        ? normalizeSingleRevisionBars(filteredRevs, revCountByEventTs, htfTf)
        : [],
    };
  }

  evaluateBarSignalAt(params: {
    readonly bars: readonly BarRecord[];
    readonly barIndex: number;
    readonly instrument: Instrument;
    readonly strategy: BacktestStrategyConfig;
    readonly signalGenerator?: BacktestSignalGenerator;
    readonly conditionPlan: ReturnType<typeof resolveIndicatorConditionsPlan> | null;
    readonly cutoffTs?: number;
  }): BacktestSignal | null {
    return this.evaluateBarSignal(params);
  }

  resolveStopsAndTargets(params: {
    readonly direction: TradeDirection;
    readonly refPrice: DecimalStr;
    readonly bars: readonly BarRecord[];
    readonly barIndex: number;
    readonly instrument: Instrument;
    readonly strategy: BacktestStrategyConfig;
    readonly signal: BacktestSignal;
  }): {
    readonly stopLossPrice: DecimalStr;
    readonly takeProfitTargets: readonly { readonly price: DecimalStr; readonly ratioPct: DecimalStr; readonly label?: string }[];
  } {
    return this.resolveTradeStopsAndTargets(params);
  }

  private async loadDataset(request: BacktestRequest): Promise<HistoricalRangeDataset> {
    const availabilityMode = resolveBacktestAvailabilityMode(request);
    const strictCutoffTs =
      availabilityMode === "strict_pit"
        ? request.endTs + STRICT_PIT_REALTIME_GRACE_MS
        : request.endTs;
    if (this.dataFoundation.queryHistoricalRange) {
      return this.dataFoundation.queryHistoricalRange({
        instrumentId: request.instrumentId,
        timeframe: request.timeframe,
        startTs: request.startTs,
        endTs: request.endTs,
        cutoffTs:
          availabilityMode === "strict_pit" ? strictCutoffTs : Number.MAX_SAFE_INTEGER,
        includeExecutionBars1m: true,
        includeDerivatives: true,
        includeAllBarRevisions: true,
        derivativeKinds: ["funding_rate", "mark_price", "index_price"],
        localOnly: true,
      });
    }
    // Fallback for test doubles implementing only queryPit
    const primary = await this.dataFoundation.queryPit({
      instrumentId: request.instrumentId,
      timeframe: request.timeframe,
      cutoffTs: strictCutoffTs,
      limitBars: 1_000_000,
      maxEventTs: request.endTs,
      includeDerivatives: true,
      localOnly: true,
    });
    const view1m =
      request.timeframe === "1m"
        ? primary
        : await this.dataFoundation.queryPit({
            instrumentId: request.instrumentId,
            timeframe: "1m",
            cutoffTs: strictCutoffTs,
            limitBars: 1_000_000,
            maxEventTs: request.endTs,
            includeDerivatives: false,
            localOnly: true,
          });
    return {
      instrument: primary.instrument,
      timeframe: request.timeframe,
      startTs: request.startTs,
      endTs: request.endTs,
      cutoffTs: strictCutoffTs,
      bars: primary.bars.filter((b) => b.tsEvent >= request.startTs && b.tsEvent <= request.endTs),
      executionBars1m: view1m.bars.filter(
        (b) => b.tsEvent >= request.startTs && b.tsEvent <= request.endTs,
      ),
      fundingRates: primary.derivatives.filter((d) => d.kind === "funding_rate"),
      markPrices: primary.derivatives.filter((d) => d.kind === "mark_price"),
      indexPrices: primary.derivatives.filter((d) => d.kind === "index_price"),
    };
  }

  /**
   * When a DataFoundation double omits `barRevisions` (e.g. `queryPit`-only mocks)
   * and any bar has `tsAvailable > barCloseTs`, reconstruct earlier revisions via
   * PIT queries so synchronous consumers (such as AgentReplayRunStepper) see true
   * bitemporal bar states at each bar close.
   */
  private async hydrateBarRevisionsIfNeeded(
    request: BacktestRequest,
    dataset: HistoricalRangeDataset,
  ): Promise<HistoricalRangeDataset> {
    if (
      dataset.barRevisions !== undefined ||
      !this.dataFoundation.queryPit ||
      dataset.bars.length === 0
    ) {
      return dataset;
    }
    const availabilityMode = resolveBacktestAvailabilityMode(request);
    const hasDelayed = dataset.bars.some(
      (b) => getEffectiveAvailableTs(b, availabilityMode) > barCloseTs(b.tsEvent, request.timeframe),
    );
    if (!hasDelayed) {
      return dataset;
    }

    const revByKey = new Map<string, BarRecord>();
    const addBar = (b: BarRecord) => {
      const avail = getEffectiveAvailableTs(b, availabilityMode);
      const key = `${b.tsEvent}:${avail}:${b.revision ?? 1}`;
      if (!revByKey.has(key)) {
        revByKey.set(key, b);
      }
    };
    for (const b of dataset.bars) {
      addBar(b);
    }

    let maxSeenAvailable = 0;
    for (let k = 0; k < dataset.bars.length; k += 1) {
      const bar = dataset.bars[k]!;
      const barAvail = getEffectiveAvailableTs(bar, availabilityMode);
      if (barAvail > maxSeenAvailable) {
        maxSeenAvailable = barAvail;
      }
      const decisionCutoffTs = barCloseTs(bar.tsEvent, request.timeframe);
      if (maxSeenAvailable <= decisionCutoffTs) {
        continue;
      }
      const pitView = await this.dataFoundation.queryPit({
        instrumentId: request.instrumentId,
        timeframe: request.timeframe,
        cutoffTs: decisionCutoffTs,
        limitBars: k + 1,
        maxEventTs: bar.tsEvent,
        includeDerivatives: false,
        localOnly: true,
      });
      for (const pb of pitView.bars) {
        if (
          getEffectiveAvailableTs(pb, availabilityMode) <= decisionCutoffTs &&
          pb.tsEvent >= request.startTs &&
          pb.tsEvent <= bar.tsEvent
        ) {
          addBar(pb);
        }
      }
    }

    const barRevisions = Array.from(revByKey.values()).sort(
      (a, b) =>
        getEffectiveAvailableTs(a, availabilityMode) -
          getEffectiveAvailableTs(b, availabilityMode) ||
        (a.revision ?? 1) - (b.revision ?? 1) ||
        a.tsEvent - b.tsEvent,
    );
    return {
      ...dataset,
      barRevisions,
    };
  }

  private async runPreFlightAudits(
    request: BacktestRequest,
    bars: readonly BarRecord[],
    instrument: Instrument,
    signalGenerator?: BacktestSignalGenerator,
  ): Promise<{
    readonly lookAheadAuditPassed: boolean;
    readonly warmupDriftAuditPassed: boolean;
    readonly warmupDriftDeltaPct: DecimalStr;
  }> {
    let lookAheadPassed = true;
    if (request.runLookAheadAudit !== false && request.strategy.pluginId && !signalGenerator) {
      const selected = resolveSelectedPlugins(
        this.registry,
        [request.strategy.pluginId],
        request.strategy.pluginParams
          ? { [request.strategy.pluginId]: request.strategy.pluginParams }
          : undefined,
      );
      const report = await executeLookAheadAudit({
        dataFoundation: this.dataFoundation,
        plugins: selected,
        request: {
          instrumentId: request.instrumentId,
          timeframe: request.timeframe,
          sampleCount: 3,
          warmupBars: Math.max(1, request.warmupBars ?? 50),
        },
      });
      lookAheadPassed = report.passed;
      if (!report.passed) {
        throw new BacktestPreFlightAuditError(
          `Look-ahead audit failed: ${report.mismatches[0]?.detail ?? "mismatch"}`,
        );
      }
    }

    let warmupDriftPassed = true;
    let warmupDriftDeltaPct = ZERO_DEC;
    if (
      request.runWarmupDriftAudit !== false &&
      request.strategy.pluginId &&
      !signalGenerator &&
      bars.length > 0
    ) {
      const baseWarmup = Math.max(5, request.warmupBars ?? 20);
      if (bars.length > baseWarmup * 2 + 2) {
        const plugin = this.registry.get(request.strategy.pluginId);
        if (plugin) {
          const params = this.registry.validateParams(
            plugin.manifest.id,
            request.strategy.pluginParams ?? {},
          );
          const evalStart = Math.min(bars.length - 1, baseWarmup * 2);
          let match1x = 0;
          let match2x = 0;
          const step = Math.max(1, Math.floor((bars.length - evalStart) / 10));
          const availabilityMode = resolveBacktestAvailabilityMode(request);
          for (let i = evalStart; i < bars.length; i += step) {
            const bar = bars[i]!;
            const barCutoff = getEffectiveAvailableTs(bar, availabilityMode);
            const slice1x = bars.slice(Math.max(0, i - baseWarmup), i + 1);
            const slice2x = bars.slice(Math.max(0, i - baseWarmup * 2), i + 1);
            const out1 = plugin.compute(
              createPluginReadonlyContext({
                instrument,
                timeframe: request.timeframe,
                cutoffTs: barCutoff,
                bars: slice1x,
                derivatives: [],
              }),
              params,
            );
            const out2 = plugin.compute(
              createPluginReadonlyContext({
                instrument,
                timeframe: request.timeframe,
                cutoffTs: barCutoff,
                bars: slice2x,
                derivatives: [],
              }),
              params,
            );
            const sig1 = out1.signals?.filter((s) => s.tsEvent === bar.tsEvent).length ?? 0;
            const sig2 = out2.signals?.filter((s) => s.tsEvent === bar.tsEvent).length ?? 0;
            if (sig1 > 0) match1x += 1;
            if (sig2 > 0) match2x += 1;
          }
          const maxSignals = Math.max(1, match1x, match2x);
          const delta = dec(String(Math.abs(match1x - match2x)))
            .dividedBy(dec(String(maxSignals)))
            .times(dec("100"));
          warmupDriftDeltaPct = fmtDec(delta);
          if (delta.gt(dec("50")) && Math.abs(match1x - match2x) > 1) {
            warmupDriftPassed = false;
            throw new BacktestPreFlightAuditError(
              `1x vs 2x warmup drift exceeded tolerance (${warmupDriftDeltaPct}%)`,
            );
          }
        }
      }
    }

    return {
      lookAheadAuditPassed: lookAheadPassed,
      warmupDriftAuditPassed: warmupDriftPassed,
      warmupDriftDeltaPct,
    };
  }

  private evaluateBarSignal(params: {
    readonly bars: readonly BarRecord[];
    readonly barIndex: number;
    readonly instrument: Instrument;
    readonly strategy: BacktestStrategyConfig;
    readonly signalGenerator?: BacktestSignalGenerator;
    readonly conditionPlan: ReturnType<typeof resolveIndicatorConditionsPlan> | null;
    readonly cutoffTs?: number;
  }): BacktestSignal | null {
    const { bars, barIndex, instrument, strategy, signalGenerator, conditionPlan, cutoffTs } =
      params;
    const bar = bars[barIndex]!;
    const effectiveCutoffTs = cutoffTs ?? bar.tsAvailable;

    if (signalGenerator) {
      const sig = signalGenerator({
        bars: bars.slice(0, barIndex + 1),
        currentBar: bar,
        barIndex,
        instrument,
        strategy,
      });
      if (!sig) return null;
      if (
        strategy.directionFilter &&
        strategy.directionFilter !== "both" &&
        sig.direction !== strategy.directionFilter
      ) {
        return null;
      }
      return sig;
    }

    if (conditionPlan && barIndex >= 1) {
      const prevBar = bars[barIndex - 1];
      const ctx = createPluginReadonlyContext({
        instrument,
        timeframe: bar.timeframe,
        cutoffTs: effectiveCutoffTs,
        bars: bars.slice(0, barIndex + 1),
        derivatives: [],
      });
      const matches = evaluateIndicatorConditionsOnBar({
        plan: conditionPlan,
        ctx,
        currBar: bar,
        prevBar,
        computedCache: new Map<string, PluginComputedResult>(),
      });
      if (matches.length > 0) {
        const first = matches[0]!;
        const dir: TradeDirection =
          first.entry.condition.op === "cross_below" || first.entry.condition.op === "lt"
            ? "short"
            : "long";
        if (
          !strategy.directionFilter ||
          strategy.directionFilter === "both" ||
          strategy.directionFilter === dir
        ) {
          return { direction: dir };
        }
      }
    }

    if (strategy.pluginId) {
      const plugin = this.registry.get(strategy.pluginId);
      if (plugin) {
        const validatedParams = this.registry.validateParams(
          plugin.manifest.id,
          strategy.pluginParams ?? {},
        );
        const ctx = createPluginReadonlyContext({
          instrument,
          timeframe: bar.timeframe,
          cutoffTs: effectiveCutoffTs,
          bars: bars.slice(0, barIndex + 1),
          derivatives: [],
        });
        const out = plugin.compute(ctx, validatedParams);
        const matchingSignals = (out.signals ?? []).filter((s) => {
          if (s.tsEvent !== bar.tsEvent || s.direction === "neutral") {
            return false;
          }
          if (strategy.signalName && s.signalName !== strategy.signalName) {
            return false;
          }
          const mappedDir: TradeDirection = s.direction === "bearish" ? "short" : "long";
          return (
            !strategy.directionFilter ||
            strategy.directionFilter === "both" ||
            mappedDir === strategy.directionFilter
          );
        });
        if (matchingSignals.length > 0) {
          const picked = matchingSignals[0]!;
          return { direction: picked.direction === "bearish" ? "short" : "long" };
        }
      }
    }

    return null;
  }

  private resolveTradeStopsAndTargets(params: {
    readonly direction: TradeDirection;
    readonly refPrice: DecimalStr;
    readonly bars: readonly BarRecord[];
    readonly barIndex: number;
    readonly instrument: Instrument;
    readonly strategy: BacktestStrategyConfig;
    readonly signal: BacktestSignal;
  }): {
    readonly stopLossPrice: DecimalStr;
    readonly takeProfitTargets: readonly { readonly price: DecimalStr; readonly ratioPct: DecimalStr; readonly label?: string }[];
  } {
    const { direction, refPrice, bars, barIndex, instrument, strategy, signal } = params;
    const refDec = dec(refPrice);
    let stopRaw: ReturnType<typeof dec>;

    if (signal.stopLossPrice) {
      stopRaw = dec(signal.stopLossPrice);
    } else if (strategy.fixedStopLossPct) {
      const pct = dec(strategy.fixedStopLossPct).dividedBy(dec("100"));
      stopRaw =
        direction === "long"
          ? refDec.times(dec("1").minus(pct))
          : refDec.times(dec("1").plus(pct));
    } else {
      const atr = dec(computeAtrDecimal(bars, barIndex, 14));
      const mult = dec(strategy.stopLossAtrMultiplier ?? assertDecimalStr("1.5"));
      const dist = atr.gt("0") ? atr.times(mult) : refDec.times(assertDecimalStr("0.01"));
      stopRaw = direction === "long" ? refDec.minus(dist) : refDec.plus(dist);
    }

    const stopLossPrice = roundPriceToTick(
      stopRaw,
      instrument.priceTick,
      direction === "long" ? "floor" : "ceil",
    );
    const stopDist = refDec.minus(dec(stopLossPrice)).abs();

    const targets: { readonly price: DecimalStr; readonly ratioPct: DecimalStr; readonly label?: string }[] = [];
    if (signal.takeProfitPrice) {
      targets.push({ price: signal.takeProfitPrice, ratioPct: assertDecimalStr("100"), label: "TP1" });
    } else if (strategy.takeProfitTargets && strategy.takeProfitTargets.length > 0) {
      strategy.takeProfitTargets.forEach((rule, idx) => {
        const reward = stopDist.times(dec(rule.rrMultiple));
        const tpRaw = direction === "long" ? refDec.plus(reward) : refDec.minus(reward);
        const tpPrice = roundPriceToTick(
          tpRaw,
          instrument.priceTick,
          direction === "long" ? "ceil" : "floor",
        );
        targets.push({
          price: tpPrice,
          ratioPct: rule.ratioPct,
          label: rule.label ?? `TP${idx + 1}`,
        });
      });
    } else if (!strategy.trailingStop?.enabled || strategy.takeProfitRR !== undefined) {
      const rr = dec(strategy.takeProfitRR ?? assertDecimalStr("2"));
      const reward = stopDist.times(rr);
      const tpRaw = direction === "long" ? refDec.plus(reward) : refDec.minus(reward);
      const tpPrice = roundPriceToTick(
        tpRaw,
        instrument.priceTick,
        direction === "long" ? "ceil" : "floor",
      );
      targets.push({ price: tpPrice, ratioPct: assertDecimalStr("100"), label: "TP1" });
    }

    return { stopLossPrice, takeProfitTargets: targets };
  }

  private async runCoreSimulation(
    request: BacktestRequest,
    dataset: HistoricalRangeDataset,
    options: BacktestRunOptions = {},
  ): Promise<BacktestReport> {
    const availabilityMode = resolveBacktestAvailabilityMode(request);
    const availabilityAssumption = getBacktestAvailabilityAssumption(availabilityMode);
    const initialCapital = request.initialCapital ?? assertDecimalStr("10000");
    const runSeed = request.seed ?? 42;
    const runHashPrefix = stableDigest({
      instrumentId: request.instrumentId,
      timeframe: request.timeframe,
      startTs: request.startTs,
      endTs: request.endTs,
      initialCapital,
      warmupBars: request.warmupBars ?? 0,
      orderLatencyMs: request.orderLatencyMs ?? 1000,
      availabilityMode,
      makerFeeRate: request.makerFeeRate ?? null,
      takerFeeRate: request.takerFeeRate ?? null,
      liquidationFeeRate: request.liquidationFeeRate ?? null,
      slippageModel: request.slippageModel ?? null,
      strategy: request.strategy,
      seed: runSeed,
    }).slice(0, 12);
    const runId = `bt-${runHashPrefix}`;

    let ledgerPath = ":memory:";
    if (request.persistLedger && this.ledgerRunsDir) {
      const runDir = path.join(this.ledgerRunsDir, runId);
      mkdirSync(runDir, { recursive: true });
      ledgerPath = path.join(runDir, "ledger.sqlite");
      rmSync(ledgerPath, { force: true });
      rmSync(`${ledgerPath}-wal`, { force: true });
      rmSync(`${ledgerPath}-shm`, { force: true });
    }

    const ledger = new TwoPhaseLedger({ dbPath: ledgerPath });
    try {
      const subAccountId = `bt-${runId}`;
      const subAccount = createDefaultSubAccountConfig(subAccountId, request.startTs, {
        displayName: `Backtest ${request.instrumentId}`,
        mode: "backtest",
        venue: dataset.instrument.venue,
        marginMode: request.strategy.marginMode ?? "isolated",
        initialBalance: initialCapital,
        quoteAsset: dataset.instrument.quoteAsset,
        maxLeverage: request.strategy.leverage ?? 50,
        defaultRUnitPct: request.strategy.rUnitPct ?? assertDecimalStr("1"),
        minNetRR: assertDecimalStr("0"),
        maxConsecutiveLosses: request.strategy.maxConsecutiveLosses ?? 5,
        peakDrawdownSoftPct: assertDecimalStr("50"),
        peakDrawdownHardPct: assertDecimalStr("60"),
      });
      ledger.ensureSubAccount(subAccount);
      const machine = new PositionRoundMachine(ledger);
      const matcher = new BacktestMatchingAdapter({
        slippageModel: request.slippageModel,
        makerFeeRate: request.makerFeeRate,
        takerFeeRate: request.takerFeeRate,
        seed: runSeed,
      });

      const allBars = dataset.bars;
      const warnings: ResearchCoverageWarning[] = [];
      if (allBars.length === 0) {
        const emptyWaterfall = computeSixDimWaterfall({
          initialCapital,
          finalEquity: initialCapital,
          trades: [],
          netFundingTotal: ZERO_DEC,
          tradingFeesTotal: ZERO_DEC,
          liquidationPenaltyTotal: ZERO_DEC,
          slippageCostTotal: ZERO_DEC,
          latencyDriftTotal: ZERO_DEC,
          grossTheoreticalPnlTotal: ZERO_DEC,
        });
        const metrics = computeBacktestMetrics({
          initialCapital,
          finalEquity: initialCapital,
          startTs: request.startTs,
          endTs: request.endTs,
          trades: [],
          equityCurve: [],
          waterfall: emptyWaterfall,
          buyHoldFirstClose: ZERO_DEC,
          buyHoldLastClose: ZERO_DEC,
          turnoverNotional: ZERO_DEC,
        });
        return {
          runId,
          deterministicDigest: stableDigest({ waterfall: emptyWaterfall, metrics, trades: [] }),
          instrumentId: request.instrumentId,
          timeframe: request.timeframe,
          startTs: request.startTs,
          endTs: request.endTs,
          initialCapital,
          finalEquity: initialCapital,
          waterfall: emptyWaterfall,
          metrics,
          trades: [],
          equityCurve: [],
          warnings,
          availabilityMode,
          availabilityAssumption,
        };
      }

      const conditionPlan = request.strategy.indicatorConditions
        ? resolveIndicatorConditionsPlan(this.registry, request.strategy.indicatorConditions)
        : null;
      const spec = resolveExecutionInstrumentSpec(dataset.instrument);
      const effLiqFeeRate = request.liquidationFeeRate ?? spec.liquidationFeeRate;

      const execBars1m = dataset.executionBars1m;
      const markPrices = dataset.markPrices;
      const fundingRates = dataset.fundingRates;
      let subBarIdx = 0;
      let markIdx = 0;
      let fundingIdx = 0;
      const processedMarkIndices = new Set<number>();
      const processedFundingIndices = new Set<number>();
      let latestMarkPrice = allBars[0]!.close;

      let orderSeq = 0;
      let planSeq = 0;
      const nextCid = (prefix: string) => {
        orderSeq += 1;
        return `${prefix}${orderSeq}`;
      };

      const roundAnalytics = new Map<string, RoundAnalyticsState>();
      const completedTrades: BacktestTradeRecord[] = [];
      const equityCurve: BacktestEquityPoint[] = [];
      let totalGrossTheo = dec("0");
      let totalLatencyDrift = dec("0");
      let totalSlippage = dec("0");
      let totalTradingFees = dec("0");
      let totalNetFunding = dec("0");
      let totalLiqPenalty = dec("0");
      let turnoverNotional = dec("0");
      let peakEq = dec(initialCapital);
      let lastLossCloseTs: number | null = null;
      const orderLatencyMs = request.orderLatencyMs ?? 1000;
      const warmupBars = Math.min(allBars.length - 1, request.warmupBars ?? 0);
      const activeStartBar = allBars[warmupBars] ?? allBars[0]!;
      const buyHoldFirstClose = activeStartBar.close;
      const activeStartTs =
        warmupBars > 0 ? barCloseTs(activeStartBar.tsEvent, request.timeframe) : request.startTs;

      const getCurrentEquity = (refMark: DecimalStr): ReturnType<typeof dec> => {
        const snap = ledger.getBalanceSnapshot(
          subAccountId,
          subAccount.venue,
          subAccount.quoteAsset,
        );
        let upnl = dec("0");
        for (const r of ledger.listRounds({ subAccountId, activeOnly: true })) {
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
      };

      const applyFundingWindow = (
        maxTs: number,
        settleTs: number,
        markWindowStartTs: number,
        fallbackMarkPrice: DecimalStr,
      ) => {
        const res = applyFundingSettlementWindow({
          ledger,
          subAccount,
          fundingRates,
          fundingIdx,
          maxTs,
          settleTs,
          settleCutoffTs: settleTs,
          latestMarkPrice: fallbackMarkPrice,
          transferIdPrefix: "btfund",
          availabilityMode,
          markPrices,
          markWindowStartTs,
          fallbackMarkPrice,
          processedFundingIndices,
        });
        fundingIdx = res.nextFundingIdx;
        totalNetFunding = totalNetFunding.plus(res.netFundingDelta);
      };

      const processSettlementOnSubBar = (
        execBar: BarRecord,
        execCloseTs: number,
        execAvailCutoffTs: number = execCloseTs,
      ) => {
        // Apply funding at bar open BEFORE consuming later sub-bar mark samples or execBar.close.
        applyFundingWindow(execBar.tsEvent, execBar.tsEvent, execBar.tsEvent, execBar.open);

        const collectedMarks = collectBarMarkSamples({
          markPrices,
          markIdx,
          processedMarkIndices,
          barOpenTs: execBar.tsEvent,
          barCloseTs: execCloseTs,
          availCutoffTs: execAvailCutoffTs,
          availabilityMode,
        });
        markIdx = collectedMarks.nextMarkIdx;
        const barMarkSamples = collectedMarks.samples;
        const samplesToCheck =
          barMarkSamples.length > 0
            ? barMarkSamples
            : [{ value: execBar.close, effectiveTs: execCloseTs, isKline: false }];
        latestMarkPrice = samplesToCheck[samplesToCheck.length - 1]!.value;

        // Track MFE/MAE & evaluate every visible mark_price sample in order for liquidation
        for (const round of ledger.listRounds({ subAccountId, activeOnly: true })) {
          const qtyDec = dec(round.currentQty);
          if (qtyDec.lte("0")) continue;
          const meta = roundAnalytics.get(round.roundId);
          if (meta) {
            if (dec(execBar.high).gt(meta.bestHigh)) meta.bestHigh = dec(execBar.high);
            if (dec(execBar.low).lt(meta.worstLow)) meta.worstLow = dec(execBar.low);
          }
          const liqPx = calculateIsolatedLiquidationPrice({
            direction: round.direction,
            entryPrice: round.entryAvgPrice,
            qty: round.currentQty,
            lockedMargin: round.lockedMargin,
            brackets: spec.leverageBrackets,
            liquidationFeeRate: effLiqFeeRate,
          });
          let breachSampleTs: number | null = null;
          for (const sample of samplesToCheck) {
            if (
              !shouldTriggerIsolatedLiquidation({
                direction: round.direction,
                markPrice: sample.value,
                liquidationPrice: liqPx,
              })
            ) {
              continue;
            }
            const isInterceptedByRestingStop = matcher
              .listOpenOrders(round.roundId)
              .some((item) => {
                if (
                  (item.order.purpose !== "HARD_STOP" && item.order.purpose !== "TRAILING_STOP") ||
                  item.order.type !== "STOP_MARKET" ||
                  !item.order.stopPrice ||
                  sample.effectiveTs < item.eligibleTs
                ) {
                  return false;
                }
                const stopPx = dec(item.order.stopPrice);
                const liqDec = dec(liqPx);
                return round.direction === "long"
                  ? stopPx.gt(liqDec) && dec(execBar.open).gt(liqDec) && dec(execBar.low).lte(stopPx)
                  : stopPx.lt(liqDec) && dec(execBar.open).lt(liqDec) && dec(execBar.high).gte(stopPx);
              });
            if (!isInterceptedByRestingStop) {
              breachSampleTs = sample.effectiveTs;
              break;
            }
          }
          if (breachSampleTs !== null) {
            const liqTs = Math.max(execBar.tsEvent, breachSampleTs);
            matcher.cancelOrdersForRound(round.roundId);
            const exitSide = round.direction === "long" ? "SELL" : "BUY";
            const liqCid = nextCid("liq");
            const liqOrder: ExecutionOrder = {
              orderId: `bt-${liqCid}`,
              clientOrderId: liqCid,
              subAccountId,
              roundId: round.roundId,
              instrumentId: dataset.instrument.instrumentId,
              side: exitSide,
              type: "MARKET",
              purpose: "LIQUIDATION",
              status: "OPEN",
              requestedQty: round.currentQty,
              filledQty: ZERO_DEC,
              fee: ZERO_DEC,
              feeAsset: subAccount.quoteAsset,
              reduceOnly: true,
              postOnly: false,
              createdTs: liqTs,
              updatedTs: liqTs,
            };
            ledger.saveOrder(liqOrder);
            const liqNotional = qtyDec.times(dec(liqPx));
            const penalty = fmtDec(liqNotional.times(dec(effLiqFeeRate)));
            turnoverNotional = turnoverNotional.plus(liqNotional);
            const filled = machine.recordFill({
              roundId: round.roundId,
              orderId: liqOrder.orderId,
              fillPrice: liqPx,
              fillQty: round.currentQty,
              fee: ZERO_DEC,
              feeAsset: subAccount.quoteAsset,
              isMaker: false,
              isLiquidation: true,
              liquidationPenalty: penalty,
              tsUtc: liqTs,
              subAccount,
            });
            totalLiqPenalty = totalLiqPenalty.plus(dec(penalty));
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
              totalGrossTheo = totalGrossTheo.plus(sliceGrossTheo);
              recordClosedRoundTrade(filled.round, meta, liqTs);
            }
          }
        }

        const { fills, rejections } = matcher.processExecutionBar({
          bar: execBar,
          barCloseTs: execCloseTs,
          instrument: dataset.instrument,
          markPrice: latestMarkPrice,
        });

        for (const rej of rejections) {
          ledger.saveOrder({ ...rej.order, status: "REJECTED", updatedTs: rej.tsUtc });
          if (rej.pendingTransferId) {
            ledger.voidPendingReserve(rej.pendingTransferId, rej.tsUtc, "void");
          }
          const r = ledger.getRound(rej.order.roundId);
          if (r && dec(r.currentQty).isZero()) {
            ledger.saveRound({ ...r, status: "CANCELLED", closedTs: rej.tsUtc }, rej.tsUtc);
          }
        }

        const applyBacktestFills = (fillsToApply: readonly BacktestSimulatedFill[]): readonly BacktestSimulatedFill[] => {
          const entryFills: BacktestSimulatedFill[] = [];
          for (const fill of fillsToApply) {
            const isEntry = fill.order.purpose === "ENTRY" || fill.order.purpose === "ADD_ON";
            let effectiveFillQty = fill.fillQty;
            let effectiveFee = fill.fee;
            let effectiveSlippageCost = fill.slippageCost;
            let effectiveLatencyDriftCost = fill.latencyDriftCost;

            if (!isEntry) {
              const preRound = ledger.getRound(fill.order.roundId);
              if (!preRound || dec(preRound.currentQty).lte("0")) {
                continue;
              }
              const preQty = dec(preRound.currentQty);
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

            const res = machine.recordFill({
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
              subAccount,
              pendingTransferId: fill.order.planId ? `pend-${fill.order.planId}` : undefined,
            });
            turnoverNotional = turnoverNotional.plus(
              dec(effectiveFillQty).times(dec(fill.fillPrice)),
            );
            totalTradingFees = totalTradingFees.plus(dec(effectiveFee));
            totalSlippage = totalSlippage.plus(dec(effectiveSlippageCost));
            totalLatencyDrift = totalLatencyDrift.plus(dec(effectiveLatencyDriftCost));

            const meta = roundAnalytics.get(fill.order.roundId);
            if (meta) {
              meta.slippageCost = meta.slippageCost.plus(dec(effectiveSlippageCost));
              meta.latencyDriftCost = meta.latencyDriftCost.plus(dec(effectiveLatencyDriftCost));
            }

            if (isEntry && res.protectiveStopNeeded && dec(res.round.currentQty).gt("0")) {
              if (meta) {
                const q = dec(effectiveFillQty);
                const tot = meta.entryQtySeen.plus(q);
                meta.entryPriceWeighted = meta.entryPriceWeighted
                  .times(meta.entryQtySeen)
                  .plus(dec(fill.fillPrice).times(q))
                  .dividedBy(tot);
                meta.entryQtySeen = tot;
              }
              // Activate protective HARD_STOP & TAKE_PROFIT orders immediately
              const slEligibleTs = execBar.timeframe === "1m" ? execCloseTs : fill.tsUtc;
              const tpEligibleTs = execBar.timeframe === "1m" ? execCloseTs : execCloseTs + 1;
              matcher.cancelOrdersForRound(res.round.roundId, ["HARD_STOP", "TAKE_PROFIT"]);
              const exitSide = res.round.direction === "long" ? "SELL" : "BUY";
              const slCid = nextCid("sl");
              const slOrder: ExecutionOrder = {
                orderId: `bt-${slCid}`,
                clientOrderId: slCid,
                subAccountId,
                roundId: res.round.roundId,
                instrumentId: dataset.instrument.instrumentId,
                side: exitSide,
                type: "STOP_MARKET",
                purpose: "HARD_STOP",
                status: "OPEN",
                stopPrice: res.round.stopLossPrice,
                requestedQty: res.round.currentQty,
                filledQty: ZERO_DEC,
                fee: ZERO_DEC,
                feeAsset: subAccount.quoteAsset,
                reduceOnly: true,
                postOnly: false,
                createdTs: slEligibleTs,
                updatedTs: slEligibleTs,
              };
              ledger.saveOrder(slOrder);
              matcher.submitOrder({
                order: slOrder,
                eligibleTs: slEligibleTs,
                signalRefPrice: res.round.stopLossPrice,
              });

              if (res.round.takeProfitTargets.length > 0) {
                const totalQ = dec(res.round.currentQty);
                for (const tp of res.round.takeProfitTargets) {
                  const rawTpQ = totalQ.times(dec(tp.ratioPct).dividedBy(dec("100")));
                  const tpQ = dec(tp.ratioPct).lt("100")
                    ? dec(roundDownToStep(rawTpQ, dataset.instrument.qtyStep))
                    : rawTpQ;
                  if (tpQ.lte("0")) continue;
                  const tpCid = nextCid("tp");
                  const tpOrder: ExecutionOrder = {
                    orderId: `bt-${tpCid}`,
                    clientOrderId: tpCid,
                    subAccountId,
                    roundId: res.round.roundId,
                    instrumentId: dataset.instrument.instrumentId,
                    side: exitSide,
                    type: "TAKE_PROFIT_MARKET",
                    purpose: "TAKE_PROFIT",
                    status: "OPEN",
                    stopPrice: tp.price,
                    requestedQty: fmtDec(tpQ),
                    filledQty: ZERO_DEC,
                    fee: ZERO_DEC,
                    feeAsset: subAccount.quoteAsset,
                    reduceOnly: true,
                    postOnly: false,
                    createdTs: tpEligibleTs,
                    updatedTs: tpEligibleTs,
                  };
                  ledger.saveOrder(tpOrder);
                  matcher.submitOrder({
                    order: tpOrder,
                    eligibleTs: tpEligibleTs,
                    signalRefPrice: tp.price,
                  });
                }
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
                totalGrossTheo = totalGrossTheo.plus(sliceGrossTheo);
              }
              if (res.round.status === "CLOSED" || res.round.status === "LIQUIDATED") {
                matcher.cancelOrdersForRound(res.round.roundId);
                if (meta) {
                  recordClosedRoundTrade(res.round, meta, execCloseTs);
                }
              }
            }
          }
          return entryFills;
        };

        const entryFills = applyBacktestFills(fills);
        const enteredRoundIdsThisBar = new Set(entryFills.map((f) => f.order.roundId));
        if (execBar.timeframe !== "1m" && entryFills.length > 0) {
          for (const ef of entryFills) {
            const newStopFill = matcher.evaluateNewlyArmedStopOnBar({
              roundId: ef.order.roundId,
              bar: execBar,
              barCloseTs: execCloseTs,
              instrument: dataset.instrument,
              markPrice: latestMarkPrice,
              purposes: ["HARD_STOP"],
              assumeMidBarArmed: ef.order.type !== "MARKET",
            });
            if (newStopFill) {
              applyBacktestFills([newStopFill]);
            }
          }
        }

        // Trailing stops & 3D time-stops on open rounds
        for (const round of ledger.listRounds({ subAccountId, activeOnly: true })) {
          if (dec(round.currentQty).lte("0")) continue;
          const trailed = machine.evaluateTrailingStopUpdate({
            round,
            instrument: dataset.instrument,
            currentHigh: execBar.high,
            currentLow: execBar.low,
          });
          if (trailed) {
            ledger.saveRound(trailed, execCloseTs);
            matcher.cancelOrdersForRound(trailed.roundId, ["HARD_STOP", "TRAILING_STOP"]);
            const exitSide = trailed.direction === "long" ? "SELL" : "BUY";
            const trCid = nextCid("tsl");
            const trOrder: ExecutionOrder = {
              orderId: `bt-${trCid}`,
              clientOrderId: trCid,
              subAccountId,
              roundId: trailed.roundId,
              instrumentId: dataset.instrument.instrumentId,
              side: exitSide,
              type: "STOP_MARKET",
              purpose: "TRAILING_STOP",
              status: "OPEN",
              stopPrice: trailed.stopLossPrice,
              requestedQty: trailed.currentQty,
              filledQty: ZERO_DEC,
              fee: ZERO_DEC,
              feeAsset: subAccount.quoteAsset,
              reduceOnly: true,
              postOnly: false,
              createdTs: execCloseTs,
              updatedTs: execCloseTs,
            };
            ledger.saveOrder(trOrder);
            matcher.submitOrder({
              order: trOrder,
              eligibleTs: execCloseTs,
              signalRefPrice: trailed.stopLossPrice,
            });
            if (execBar.timeframe !== "1m" && !enteredRoundIdsThisBar.has(trailed.roundId)) {
              const newTrailFill = matcher.evaluateNewlyArmedStopOnBar({
                roundId: trailed.roundId,
                bar: execBar,
                barCloseTs: execCloseTs,
                instrument: dataset.instrument,
                purposes: ["TRAILING_STOP"],
                assumeMidBarArmed: true,
                triggerOnCloseOnly: true,
              });
              if (newTrailFill) {
                applyBacktestFills([newTrailFill]);
              }
            }
          }

          const latestRound = ledger.getRound(round.roundId) ?? (trailed ?? round);
          if (
            latestRound.status === "CLOSED" ||
            latestRound.status === "LIQUIDATED" ||
            dec(latestRound.currentQty).lte("0")
          ) {
            continue;
          }
          if (machine.isTimeStopTriggered(latestRound, execCloseTs)) {
            matcher.cancelOrdersForRound(latestRound.roundId);
            const exitSide = latestRound.direction === "long" ? "SELL" : "BUY";
            const tsCid = nextCid("tstop");
            const tsOrder: ExecutionOrder = {
              orderId: `bt-${tsCid}`,
              clientOrderId: tsCid,
              subAccountId,
              roundId: latestRound.roundId,
              instrumentId: dataset.instrument.instrumentId,
              side: exitSide,
              type: "MARKET",
              purpose: "TIME_STOP",
              status: "OPEN",
              requestedQty: latestRound.currentQty,
              filledQty: ZERO_DEC,
              fee: ZERO_DEC,
              feeAsset: subAccount.quoteAsset,
              reduceOnly: true,
              postOnly: false,
              createdTs: execCloseTs,
              updatedTs: execCloseTs,
            };
            ledger.saveOrder(tsOrder);
            matcher.submitOrder({
              order: tsOrder,
              eligibleTs: execCloseTs,
              signalRefPrice: execBar.close,
            });
          }
        }
        // Apply funding events settled strictly inside (execBar.tsEvent, execCloseTs]
        applyFundingWindow(execCloseTs, execCloseTs, execBar.tsEvent, execBar.close);
      };

      const recordClosedRoundTrade = (
        round: PositionRound,
        meta: RoundAnalyticsState,
        exitTs: number,
      ) => {
        const netPnl = dec(round.realizedPnl)
          .minus(dec(round.totalFees))
          .plus(dec(round.netFunding))
          .minus(dec(round.liquidationPenalty));
        if (netPnl.lt("0")) {
          lastLossCloseTs = exitTs;
        }
        const initRisk = dec(meta.plannedRiskAmount);
        const rMultiple = initRisk.gt("0") ? netPnl.dividedBy(initRisk) : dec("0");
        const entryAvg = dec(round.entryAvgPrice).gt("0")
          ? dec(round.entryAvgPrice)
          : dec(meta.signalRefPrice);
        const mfePct =
          entryAvg.gt("0")
            ? round.direction === "long"
              ? meta.bestHigh.minus(entryAvg).dividedBy(entryAvg).times(dec("100"))
              : entryAvg.minus(meta.worstLow).dividedBy(entryAvg).times(dec("100"))
            : dec("0");
        const maePct =
          entryAvg.gt("0")
            ? round.direction === "long"
              ? entryAvg.minus(meta.worstLow).dividedBy(entryAvg).times(dec("100"))
              : meta.bestHigh.minus(entryAvg).dividedBy(entryAvg).times(dec("100"))
            : dec("0");

        completedTrades.push({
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
      };

      const hasBarRevisions = Boolean(dataset.barRevisions && dataset.barRevisions.length > 0);
      const pitTimeline = new PitBarTimeline(allBars, dataset.barRevisions, { availabilityMode });
      const hasDelayedRevisions = pitTimeline.hasDelayedRevisions(request.timeframe);
      const earliestPrimaryAvailByEventTs = buildEarliestAvailByEventTs(
        allBars,
        dataset.barRevisions,
        availabilityMode,
      );
      let maxSeenBarAvailable = 0;
      let lastVisiblePrimaryBar: BarRecord | undefined;

      for (let i = 0; i < allBars.length; i += 1) {
        if (options.signal?.aborted) {
          throw new BacktestCancelledError("Backtest cancelled");
        }
        const bar = allBars[i]!;
        const barEndTs = barCloseTs(bar.tsEvent, request.timeframe);
        const decisionCutoffTs = resolveStrictDecisionCutoffTs(
          barEndTs,
          earliestPrimaryAvailByEventTs.get(bar.tsEvent),
          availabilityMode,
        );
        const barAvailTs = getEffectiveAvailableTs(bar, availabilityMode);
        if (barAvailTs > maxSeenBarAvailable) {
          maxSeenBarAvailable = barAvailTs;
        }

        const shouldResolvePit =
          availabilityMode === "strict_pit" ||
          hasDelayedRevisions ||
          (i >= warmupBars && i < allBars.length - 1) ||
          (i < allBars.length - 1 && maxSeenBarAvailable > decisionCutoffTs);
        let visibleBars: readonly BarRecord[] = [];
        if (shouldResolvePit) {
          if (hasBarRevisions) {
            visibleBars = pitTimeline.getVisibleBarsUpTo(decisionCutoffTs, bar.tsEvent);
          } else if (maxSeenBarAvailable > decisionCutoffTs && this.dataFoundation.queryPit) {
            const pitView = await this.dataFoundation.queryPit({
              instrumentId: request.instrumentId,
              timeframe: request.timeframe,
              cutoffTs: decisionCutoffTs,
              limitBars: i + 1,
              maxEventTs: bar.tsEvent,
              includeDerivatives: false,
              localOnly: true,
            });
            visibleBars = pitView.bars
              .filter(
                (b) =>
                  getEffectiveAvailableTs(b, availabilityMode) <= decisionCutoffTs &&
                  b.tsEvent >= request.startTs &&
                  b.tsEvent <= bar.tsEvent,
              )
              .slice()
              .sort((a, b) => a.tsEvent - b.tsEvent);
          } else {
            visibleBars = allBars
              .slice(0, i + 1)
              .filter((b) => getEffectiveAvailableTs(b, availabilityMode) <= decisionCutoffTs);
          }
        }
        const lastVisibleBar =
          visibleBars.length > 0 ? visibleBars[visibleBars.length - 1] : undefined;
        const decisionBar =
          lastVisibleBar &&
          lastVisibleBar.tsEvent === bar.tsEvent &&
          lastVisibleBar.isClosed &&
          getEffectiveAvailableTs(lastVisibleBar, availabilityMode) <= decisionCutoffTs
            ? lastVisibleBar
            : undefined;
        if (decisionBar) {
          lastVisiblePrimaryBar = decisionBar;
        } else if (lastVisibleBar && lastVisibleBar.isClosed) {
          lastVisiblePrimaryBar = lastVisibleBar;
        }
        const settlementBar =
          availabilityMode === "strict_pit"
            ? decisionBar ?? lastVisiblePrimaryBar
            : decisionBar ?? (hasDelayedRevisions ? lastVisiblePrimaryBar : bar);

        // 1. Run fine-grained 1m execution clock across this primary bar window
        let processed1m = 0;
        while (subBarIdx < execBars1m.length && execBars1m[subBarIdx]!.tsEvent < barEndTs) {
          const eb = execBars1m[subBarIdx]!;
          subBarIdx += 1;
          const ebClose = barCloseTs(eb.tsEvent, "1m");
          const ebAvailTs = getEffectiveAvailableTs(eb, availabilityMode);
          if (
            availabilityMode === "strict_pit"
              ? ebAvailTs > ebClose + STRICT_PIT_REALTIME_GRACE_MS
              : ebAvailTs > barEndTs
          ) {
            continue;
          }
          const ebSettleTs =
            availabilityMode === "strict_pit" ? Math.max(ebClose, ebAvailTs) : ebClose;
          processSettlementOnSubBar(eb, ebClose, ebSettleTs);
          processed1m += 1;
        }
        if (processed1m === 0 && settlementBar) {
          processSettlementOnSubBar(settlementBar, barEndTs, decisionCutoffTs);
        }

        // Record equity curve point at primary bar close
        if (i >= warmupBars && settlementBar) {
          const curEq = getCurrentEquity(latestMarkPrice);
          if (curEq.gt(peakEq)) peakEq = curEq;
          const dd = peakEq.gt(curEq) ? peakEq.minus(curEq) : dec("0");
          const ddPct = peakEq.gt("0") ? dd.dividedBy(peakEq).times(dec("100")) : dec("0");
          const benchEq = dec(initialCapital).times(
            dec(settlementBar.close).dividedBy(dec(buyHoldFirstClose)),
          );
          equityCurve.push({
            tsEvent: barEndTs,
            equity: fmtDec(curEq),
            drawdown: fmtDec(dd),
            drawdownPct: fmtDec(ddPct),
            benchmarkEquity: fmtDec(benchEq),
          });
        }

        // 2. Evaluate strategy signal strictly on closed PIT-visible bar (after warmup)
        if (i >= warmupBars && i < allBars.length - 1 && decisionBar) {
          const visibleBarIndex = visibleBars.length - 1;
          const signal = this.evaluateBarSignal({
            bars: visibleBars,
            barIndex: visibleBarIndex,
            instrument: dataset.instrument,
            strategy: request.strategy,
            signalGenerator: options.signalGenerator,
            conditionPlan,
            cutoffTs: decisionCutoffTs,
          });
          if (signal) {
            const { stopLossPrice, takeProfitTargets } = this.resolveTradeStopsAndTargets({
              direction: signal.direction,
              refPrice: decisionBar.close,
              bars: visibleBars,
              barIndex: visibleBarIndex,
              instrument: dataset.instrument,
              strategy: request.strategy,
              signal,
            });
            const entryType = request.strategy.entryType ?? "MARKET";
            let entryPrice = decisionBar.close;
            if ((entryType === "LIMIT" || entryType === "POST_ONLY") && request.strategy.limitOffsetBps) {
              const offsetRate = bpsToRate(request.strategy.limitOffsetBps);
              const rawLim =
                signal.direction === "long"
                  ? dec(decisionBar.close).times(dec("1").minus(offsetRate))
                  : dec(decisionBar.close).times(dec("1").plus(offsetRate));
              entryPrice = roundPriceToTick(
                rawLim,
                dataset.instrument.priceTick,
                signal.direction === "long" ? "floor" : "ceil",
              );
            } else if (entryType === "STOP_MARKET") {
              if (request.strategy.limitOffsetBps) {
                const offsetRate = bpsToRate(request.strategy.limitOffsetBps);
                const rawStop =
                  signal.direction === "long"
                    ? dec(decisionBar.close).times(dec("1").plus(offsetRate))
                    : dec(decisionBar.close).times(dec("1").minus(offsetRate));
                entryPrice = roundPriceToTick(
                  rawStop,
                  dataset.instrument.priceTick,
                  signal.direction === "long" ? "ceil" : "floor",
                );
              }
              const tick = dec(dataset.instrument.priceTick);
              if (signal.direction === "long" && dec(entryPrice).lte(dec(decisionBar.close))) {
                entryPrice = fmtDec(dec(decisionBar.close).plus(tick));
              } else if (signal.direction === "short" && dec(entryPrice).gte(dec(decisionBar.close))) {
                entryPrice = fmtDec(dec(decisionBar.close).minus(tick));
              }
            }

            const planCandidate: TradePlanPayload = {
              subAccountId,
              instrumentId: dataset.instrument.instrumentId,
              direction: signal.direction,
              entryType,
              entryPrice,
              stopLossPrice,
              takeProfitTargets: [...takeProfitTargets],
              ...(request.strategy.trailingStop
                ? { trailingStop: request.strategy.trailingStop }
                : {}),
              ...(request.strategy.maxHoldingMs !== undefined
                ? { maxHoldingMs: request.strategy.maxHoldingMs }
                : {}),
              sizingMode: request.strategy.sizingMode ?? "r_unit",
              ...(request.strategy.rUnitPct ? { rUnitPct: request.strategy.rUnitPct } : {}),
              ...(request.strategy.fixedNotional
                ? { fixedNotional: request.strategy.fixedNotional }
                : {}),
              ...(request.strategy.fixedQty ? { fixedQty: request.strategy.fixedQty } : {}),
              ...(request.strategy.leverage !== undefined
                ? { leverage: request.strategy.leverage }
                : {}),
              marginMode: request.strategy.marginMode ?? "isolated",
              ...(request.strategy.probeRatio ? { probeRatio: request.strategy.probeRatio } : {}),
              validUntilTs:
                entryType === "STOP_MARKET"
                  ? barEndTs + timeframeToMs(request.timeframe)
                  : entryType === "LIMIT" || entryType === "POST_ONLY"
                    ? barEndTs + 2 * timeframeToMs(request.timeframe)
                    : request.endTs + 86_400_000,
              source: "SCRIPT",
            };

            const cooldownBars = request.strategy.consecutiveLossCooldownBars ?? 6;
            const riskStats = ledger.getSubAccountRiskStats(subAccountId, decisionCutoffTs);
            if (
              riskStats.consecutiveLosses >= subAccount.maxConsecutiveLosses &&
              lastLossCloseTs !== null &&
              decisionCutoffTs - lastLossCloseTs >= cooldownBars * timeframeToMs(request.timeframe)
            ) {
              ledger.updateSubAccountRiskStats(subAccountId, {
                consecutiveLosses: 0,
                updatedTs: decisionCutoffTs,
              });
            }

            planSeq += 1;
            const verdict = evaluateRiskPipeline({
              plan: planCandidate,
              instrument: dataset.instrument,
              subAccount,
              systemMode: "ACTIVE",
              principal: "RESEARCH_SCRIPT",
              marketPrice: decisionBar.close,
              markPrice: latestMarkPrice,
              nowTs: decisionCutoffTs,
              ledger,
              healthReader: NOOP_HEALTH_READER,
              planIdOverride: `bt-plan-${planSeq}`,
              roundIdOverride: `bt-round-${planSeq}`,
            });

            if (
              (verdict.status === "ALLOW" || verdict.status === "RESIZE") &&
              verdict.approvedPlan
            ) {
              const plan = verdict.approvedPlan;
              const entryCid = nextCid("ent");
              const ordId = `bt-${entryCid}`;
              const { entryOrder } = machine.openOrPrepareRound({
                plan,
                mode: "backtest",
                clientOrderId: entryCid,
                orderId: ordId,
              });
              roundAnalytics.set(plan.roundId, {
                signalRefPrice: entryPrice,
                initialStopLossPrice: plan.stopLossPrice,
                plannedRiskAmount: plan.riskAmount,
                grossTheoreticalPnl: dec("0"),
                latencyDriftCost: dec("0"),
                slippageCost: dec("0"),
                bestHigh: dec(entryPrice),
                worstLow: dec(entryPrice),
                entryQtySeen: dec("0"),
                entryPriceWeighted: dec("0"),
                lastExitPrice: entryPrice,
                exitReason: "END_OF_BACKTEST",
                exitFills: [],
              });

              // Dual Latency Wall: order cannot execute inside this bar, only after effective bar availability + orderLatencyMs.
              matcher.submitOrder({
                order: entryOrder,
                eligibleTs:
                  Math.max(decisionCutoffTs, getEffectiveAvailableTs(decisionBar, availabilityMode)) +
                  orderLatencyMs,
                signalRefPrice: entryPrice,
                pendingTransferId: plan.pendingTransferId,
                ...(entryType === "LIMIT" || entryType === "POST_ONLY" || entryType === "STOP_MARKET"
                  ? { expiresAtTs: plan.expiresAtTs }
                  : {}),
              });
            }
          }
        }

        if (options.onProgress && (i % 16 === 0 || i === allBars.length - 1)) {
          options.onProgress({ barsProcessed: i + 1, totalBars: allBars.length });
        }
        if (i % 64 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      // Force settle any remaining open rounds or pending orders at backtest end
      const finalBar =
        availabilityMode === "strict_pit"
          ? lastVisiblePrimaryBar
          : hasDelayedRevisions
            ? lastVisiblePrimaryBar ?? allBars[allBars.length - 1]!
            : allBars[allBars.length - 1]!;
      if (!finalBar) {
        throw new StrictPitUnverifiableError(
          `No PIT-visible terminal bar observed for ${request.instrumentId} (${request.timeframe}) up to endTs=${request.endTs}`,
        );
      }
      const finalEndTs = barCloseTs(finalBar.tsEvent, request.timeframe);
      for (const round of ledger.listRounds({ subAccountId, activeOnly: true })) {
        matcher.cancelOrdersForRound(round.roundId);
        if (dec(round.currentQty).lte("0")) {
          for (const ord of ledger.listOrders({ roundId: round.roundId, activeOnly: true })) {
            ledger.saveOrder({ ...ord, status: "CANCELLED", updatedTs: finalEndTs });
            if (ord.planId) {
              ledger.voidPendingReserve(`pend-${ord.planId}`, finalEndTs, "void");
            }
          }
          ledger.saveRound({ ...round, status: "CANCELLED", closedTs: finalEndTs }, finalEndTs);
          continue;
        }
        const exitSide = round.direction === "long" ? "SELL" : "BUY";
        const eodCid = nextCid("eod");
        const eodOrder: ExecutionOrder = {
          orderId: `bt-${eodCid}`,
          clientOrderId: eodCid,
          subAccountId,
          roundId: round.roundId,
          instrumentId: dataset.instrument.instrumentId,
          side: exitSide,
          type: "MARKET",
          purpose: "TIME_STOP",
          status: "OPEN",
          requestedQty: round.currentQty,
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: subAccount.quoteAsset,
          reduceOnly: true,
          postOnly: false,
          createdTs: finalEndTs,
          updatedTs: finalEndTs,
        };
        ledger.saveOrder(eodOrder);
        const takerRate = dec(request.takerFeeRate ?? spec.defaultTakerFeeRate);
        const qtyDec = dec(round.currentQty);
        const fillPrice = finalBar.close;
        const fee = fmtDec(qtyDec.times(dec(fillPrice)).times(takerRate));
        const res = machine.recordFill({
          roundId: round.roundId,
          orderId: eodOrder.orderId,
          fillPrice,
          fillQty: round.currentQty,
          fee,
          feeAsset: subAccount.quoteAsset,
          isMaker: false,
          slippageCost: ZERO_DEC,
          latencyDriftCost: ZERO_DEC,
          tsUtc: finalEndTs,
          subAccount,
        });
        turnoverNotional = turnoverNotional.plus(qtyDec.times(dec(fillPrice)));
        totalTradingFees = totalTradingFees.plus(dec(fee));
        const meta = roundAnalytics.get(round.roundId);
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
          totalGrossTheo = totalGrossTheo.plus(sliceGrossTheo);
          recordClosedRoundTrade(res.round, meta, finalEndTs);
        }
      }

      const ledgerCheck = ledger.verifyAllTransfersBalanced();
      if (ledgerCheck.unbalancedTransferIds.length > 0 || ledgerCheck.globalSum !== "0") {
        throw new Error(
          `Ledger balance invariant violated: unbalanced=${ledgerCheck.unbalancedTransferIds.join(",")}, globalSum=${ledgerCheck.globalSum}`,
        );
      }

      const finalEquity = fmtDec(getCurrentEquity(finalBar.close));
      const waterfall = computeSixDimWaterfall({
        initialCapital,
        finalEquity,
        trades: completedTrades,
        netFundingTotal: fmtDec(totalNetFunding),
        tradingFeesTotal: fmtDec(totalTradingFees),
        liquidationPenaltyTotal: fmtDec(totalLiqPenalty),
        slippageCostTotal: fmtDec(totalSlippage),
        latencyDriftTotal: fmtDec(totalLatencyDrift),
        grossTheoreticalPnlTotal: fmtDec(totalGrossTheo),
      });

      const metrics = computeBacktestMetrics({
        initialCapital,
        finalEquity,
        startTs: activeStartTs,
        endTs: request.endTs,
        trades: completedTrades,
        equityCurve,
        waterfall,
        buyHoldFirstClose,
        buyHoldLastClose: finalBar.close,
        turnoverNotional: fmtDec(turnoverNotional),
      });

      const deterministicDigest = stableDigest({
        waterfall,
        metrics,
        trades: completedTrades,
        equityCurve,
      });

      return {
        runId,
        deterministicDigest,
        instrumentId: request.instrumentId,
        timeframe: request.timeframe,
        startTs: request.startTs,
        endTs: request.endTs,
        initialCapital,
        finalEquity,
        waterfall,
        metrics,
        trades: completedTrades,
        equityCurve,
        warnings,
        availabilityMode,
        availabilityAssumption,
      };
    } finally {
      ledger.close();
    }
  }

  private sliceDatasetWindow(
    dataset: HistoricalRangeDataset,
    startTs: number,
    endTs: number,
    availabilityMode: BacktestAvailabilityMode,
  ): HistoricalRangeDataset {
    const revCutoffCeiling =
      availabilityMode === "strict_pit" ? endTs + STRICT_PIT_REALTIME_GRACE_MS : endTs;
    return {
      ...dataset,
      startTs,
      endTs,
      cutoffTs: revCutoffCeiling,
      bars: dataset.bars.filter((b) => b.tsEvent >= startTs && b.tsEvent <= endTs),
      ...(dataset.barRevisions !== undefined
        ? {
            barRevisions: dataset.barRevisions.filter(
              (b) =>
                b.tsEvent >= startTs &&
                b.tsEvent <= endTs &&
                getEffectiveAvailableTs(b, availabilityMode) <= revCutoffCeiling,
            ),
          }
        : {}),
      executionBars1m: dataset.executionBars1m.filter(
        (b) => b.tsEvent >= startTs && b.tsEvent <= endTs,
      ),
      fundingRates: dataset.fundingRates.filter(
        (d) => d.tsEvent >= startTs && d.tsEvent <= endTs,
      ),
      markPrices: dataset.markPrices.filter((d) => d.tsEvent >= startTs && d.tsEvent <= endTs),
      indexPrices: dataset.indexPrices.filter((d) => d.tsEvent >= startTs && d.tsEvent <= endTs),
    };
  }

  async run(requestInput: BacktestRequest, options: BacktestRunOptions = {}): Promise<BacktestReport> {
    const request = BacktestRequestSchema.parse(requestInput);
    const availabilityMode = resolveBacktestAvailabilityMode(request);
    const rawDataset = await this.loadDataset(request);
    const hydratedDataset = await this.hydrateBarRevisionsIfNeeded(request, rawDataset);
    const dataset = normalizeHistoricalBackfillDataset(hydratedDataset, request);
    const preflight = await this.runPreFlightAudits(
      request,
      dataset.bars,
      dataset.instrument,
      options.signalGenerator,
    );
    const baseReport = await this.runCoreSimulation(request, dataset, options);

    let validation: BacktestValidationSummary | undefined;
    if (request.validation && !options.skipValidationSuite) {
      const splits: BacktestValidationSplitResult[] = [];
      const walkForward: BacktestWalkForwardWindowResult[] = [];
      const totalSpan = request.endTs - request.startTs;
      const tfMs = timeframeToMs(request.timeframe);
      const minEmbargo =
        (request.strategy.maxHoldingMs ?? 0) + (request.warmupBars ?? 10) * tfMs;
      const embargoMs = Math.max(request.validation.embargoMs ?? 0, minEmbargo);

      if (request.validation.enableTrainValidationOos && totalSpan > embargoMs * 3) {
        const trainPct = request.validation.trainRatioPct ?? 60;
        const valPct = request.validation.validationRatioPct ?? 20;
        const usableSpan = totalSpan - embargoMs * 2;
        const trainEnd = request.startTs + Math.floor((usableSpan * trainPct) / 100);
        const valStart = trainEnd + embargoMs;
        const valEnd = valStart + Math.floor((usableSpan * valPct) / 100);
        const oosStart = valEnd + embargoMs;

        const segments: Array<{
          name: "train" | "validation" | "holdout_oos";
          startTs: number;
          endTs: number;
        }> = [
          { name: "train", startTs: request.startTs, endTs: trainEnd },
          { name: "validation", startTs: valStart, endTs: valEnd },
          { name: "holdout_oos", startTs: oosStart, endTs: request.endTs },
        ];
        for (const seg of segments) {
          if (seg.endTs <= seg.startTs) continue;
          const subDataset = this.sliceDatasetWindow(
            dataset,
            seg.startTs,
            seg.endTs,
            availabilityMode,
          );
          const subRep = await this.runCoreSimulation(
            { ...request, startTs: seg.startTs, endTs: seg.endTs, persistLedger: false },
            subDataset,
            { ...options, skipValidationSuite: true },
          );
          splits.push({
            name: seg.name,
            startTs: seg.startTs,
            endTs: seg.endTs,
            netReturnPct: subRep.metrics.netReturnPct,
            sharpeRatio: subRep.metrics.sharpeRatio,
            totalRounds: subRep.metrics.totalRounds,
          });
        }
      }

      if (request.validation.walkForwardWindows && request.validation.walkForwardWindows >= 2) {
        const wCount = request.validation.walkForwardWindows;
        const stepMs = Math.floor(totalSpan / (wCount + 1));
        for (let w = 0; w < wCount; w += 1) {
          const trainStartTs = request.startTs + w * Math.floor(stepMs / 2);
          const trainEndTs = Math.min(request.endTs, trainStartTs + stepMs);
          const testStartTs = Math.min(request.endTs, trainEndTs + Math.min(embargoMs, Math.floor(stepMs / 4)));
          const testEndTs = Math.min(request.endTs, testStartTs + stepMs);
          if (testEndTs <= testStartTs) continue;
          const subDataset = this.sliceDatasetWindow(
            dataset,
            testStartTs,
            testEndTs,
            availabilityMode,
          );
          const subRep = await this.runCoreSimulation(
            { ...request, startTs: testStartTs, endTs: testEndTs, persistLedger: false },
            subDataset,
            { ...options, skipValidationSuite: true },
          );
          walkForward.push({
            windowIndex: w,
            trainStartTs,
            trainEndTs,
            testStartTs,
            testEndTs,
            netReturnPct: subRep.metrics.netReturnPct,
            sharpeRatio: subRep.metrics.sharpeRatio,
            totalRounds: subRep.metrics.totalRounds,
          });
        }
      }

      let neighborhoodFlatness: BacktestValidationSummary["neighborhoodFlatness"];
      const perturbs = request.validation.sensitivityPerturbPct;
      if (perturbs && perturbs.length > 0) {
        const neighbors: BacktestNeighborhoodPoint[] = [];
        const baseRet = dec(baseReport.metrics.netReturnPct);
        let maxDev = dec("0");
        for (const p of perturbs) {
          const factor = dec("1").plus(dec(p).dividedBy(dec("100")));
          const adjustedStrategy: BacktestStrategyConfig = {
            ...request.strategy,
            ...(request.strategy.fixedStopLossPct
              ? {
                  fixedStopLossPct: fmtDec(
                    dec(request.strategy.fixedStopLossPct).times(factor),
                  ),
                }
              : {}),
            ...(request.strategy.stopLossAtrMultiplier
              ? {
                  stopLossAtrMultiplier: fmtDec(
                    dec(request.strategy.stopLossAtrMultiplier).times(factor),
                  ),
                }
              : {}),
            ...(request.strategy.takeProfitRR
              ? {
                  takeProfitRR: fmtDec(dec(request.strategy.takeProfitRR).times(factor)),
                }
              : {}),
          };
          const subRep = await this.runCoreSimulation(
            { ...request, strategy: adjustedStrategy, persistLedger: false },
            dataset,
            { ...options, skipValidationSuite: true },
          );
          const dev = dec(subRep.metrics.netReturnPct).minus(baseRet).abs();
          if (dev.gt(maxDev)) maxDev = dev;
          neighbors.push({
            label: `${dec(p).gte("0") ? "+" : ""}${p}%`,
            perturbPct: p,
            netReturnPct: subRep.metrics.netReturnPct,
            sharpeRatio: subRep.metrics.sharpeRatio,
          });
        }
        const denom = baseRet.abs().gt("1") ? baseRet.abs() : dec("10");
        const rawScore = dec("1").minus(maxDev.dividedBy(denom));
        const clampedScore = rawScore.gt("0") ? (rawScore.lt("1") ? rawScore : dec("1")) : dec("0");
        neighborhoodFlatness = {
          flatnessScore: fmtDec(clampedScore),
          neighbors,
        };
      }

      validation = {
        lookAheadAuditPassed: preflight.lookAheadAuditPassed,
        warmupDriftAuditPassed: preflight.warmupDriftAuditPassed,
        warmupDriftDeltaPct: preflight.warmupDriftDeltaPct,
        ...(splits.length > 0 ? { splits } : {}),
        ...(walkForward.length > 0 ? { walkForward } : {}),
        ...(neighborhoodFlatness ? { neighborhoodFlatness } : {}),
      };
    }

    return {
      ...baseReport,
      ...(validation ? { validation } : {}),
    };
  }
}
