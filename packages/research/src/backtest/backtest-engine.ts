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
import {
  BacktestMatchingAdapter,
  type BacktestPendingOrder,
  type BacktestSimulatedFill,
} from "./honest-matching-adapter.js";
import { computeBacktestMetrics, computeSixDimWaterfall } from "./metrics-waterfall.js";
import { PitBarTimeline, getEffectiveAvailableTs } from "./pit-timeline.js";

export const STRICT_PIT_REALTIME_GRACE_MS = 60_000;

export function resolveEventClockDelayMs(
  options?: { readonly eventClockDelayMs?: number },
): number {
  return options?.eventClockDelayMs ?? 0;
}

export function resolveStrictPitMaxDelayMs(
  options?: { readonly strictPitMaxFirstArrivalDelayMs?: number },
): number {
  return options?.strictPitMaxFirstArrivalDelayMs ?? STRICT_PIT_REALTIME_GRACE_MS;
}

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
  strictPitMaxFirstArrivalDelayMs: number = STRICT_PIT_REALTIME_GRACE_MS,
  eventClockDelayMs: number = 0,
): number {
  if (
    availabilityMode === "strict_pit" &&
    earliestAvail !== undefined &&
    earliestAvail <= barEndTs + strictPitMaxFirstArrivalDelayMs
  ) {
    return Math.max(barEndTs, earliestAvail);
  }
  if (
    availabilityMode === "event_clock" &&
    eventClockDelayMs > 0 &&
    earliestAvail !== undefined &&
    earliestAvail <= barEndTs + eventClockDelayMs
  ) {
    return Math.max(barEndTs, earliestAvail);
  }
  return barEndTs;
}

export const EVENT_CLOCK_AVAILABILITY_ASSUMPTION =
  "event_clock: assumes single-revision closed bars are readable at barCloseTs (+ configured eventClockDelayMs=0ms, orderLatencyMs for order arrival); multi-revision bars retain recorded tsAvailable." as const;

export const STRICT_PIT_AVAILABILITY_ASSUMPTION =
  `strict_pit: enforces recorded sourceTsAvailable ?? tsAvailable <= cutoffTs per bar and per 1m execution bar without timestamp rewriting (real-time coverage grace / max first-arrival delay: ${STRICT_PIT_REALTIME_GRACE_MS}ms; full closed-bar slot coverage required).` as const;

export function getBacktestAvailabilityAssumption(
  mode: BacktestAvailabilityMode,
  options?: {
    readonly eventClockDelayMs?: number;
    readonly strictPitMaxFirstArrivalDelayMs?: number;
  },
): string {
  if (mode === "strict_pit") {
    const maxDelayMs = resolveStrictPitMaxDelayMs(options);
    return maxDelayMs === STRICT_PIT_REALTIME_GRACE_MS
      ? STRICT_PIT_AVAILABILITY_ASSUMPTION
      : `strict_pit: enforces recorded sourceTsAvailable ?? tsAvailable <= cutoffTs per bar and per 1m execution bar without timestamp rewriting (real-time coverage grace / max first-arrival delay: ${maxDelayMs}ms; full closed-bar slot coverage required).`;
  }
  const eventDelayMs = resolveEventClockDelayMs(options);
  return eventDelayMs === 0
    ? EVENT_CLOCK_AVAILABILITY_ASSUMPTION
    : `event_clock: assumes single-revision closed bars are readable at barCloseTs + ${eventDelayMs}ms (+ configured eventClockDelayMs=${eventDelayMs}ms, orderLatencyMs for order arrival); multi-revision bars retain recorded tsAvailable.`;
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

const PRELOADED_RAW_DATASET_SEAL: unique symbol = Symbol("PreloadedRawHistoricalDatasetSeal");

interface PreloadedRawDatasetSealEntry {
  readonly dataset: HistoricalRangeDataset;
  readonly loadedWithSourceTsAvailable: boolean;
  readonly loadedCutoffTs: number;
}

const preloadedRawDatasetSeals = new WeakMap<object, PreloadedRawDatasetSealEntry>();

export interface PreloadedRawHistoricalDataset {
  readonly [PRELOADED_RAW_DATASET_SEAL]: true;
  readonly dataset: HistoricalRangeDataset;
  readonly loadedWithSourceTsAvailable: boolean;
  readonly loadedCutoffTs: number;
}

function deepFreezeInPlace<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      deepFreezeInPlace(value[i], seen);
    }
  } else {
    for (const key of Object.keys(value)) {
      deepFreezeInPlace((value as Record<string, unknown>)[key], seen);
    }
  }
  return Object.freeze(value);
}

function cloneAndFreezeDataset(dataset: HistoricalRangeDataset): HistoricalRangeDataset {
  return deepFreezeInPlace(structuredClone(dataset));
}

function mintPreloadedRawDataset(
  dataset: HistoricalRangeDataset,
  loadedWithSourceTsAvailable: boolean,
  loadedCutoffTs: number,
): PreloadedRawHistoricalDataset {
  const frozenSnapshot = cloneAndFreezeDataset(dataset);
  const sealed = Object.freeze({
    [PRELOADED_RAW_DATASET_SEAL]: true as const,
    dataset: frozenSnapshot,
    loadedWithSourceTsAvailable,
    loadedCutoffTs,
  });
  preloadedRawDatasetSeals.set(sealed, {
    dataset: frozenSnapshot,
    loadedWithSourceTsAvailable,
    loadedCutoffTs,
  });
  return sealed;
}

function throwDatasetValidationError(
  availabilityMode: BacktestAvailabilityMode,
  message: string,
): never {
  if (availabilityMode === "strict_pit") {
    throw new StrictPitUnverifiableError(message);
  }
  throw new RangeError(message);
}

function assertDatasetRowIdentity(
  dataset: HistoricalRangeDataset,
  request: BacktestRequest,
  availabilityMode: BacktestAvailabilityMode,
): void {
  if (
    dataset.instrument.instrumentId !== request.instrumentId ||
    dataset.timeframe !== request.timeframe
  ) {
    throwDatasetValidationError(
      availabilityMode,
      `Dataset header identity mismatch: dataset=(${dataset.instrument.instrumentId}, ${dataset.timeframe}) does not match request=(${request.instrumentId}, ${request.timeframe})`,
    );
  }
  const checkBars = (
    label: string,
    rows: readonly BarRecord[] | undefined,
    expectedTf: Timeframe,
  ) => {
    if (!rows) return;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.instrumentId !== request.instrumentId || row.timeframe !== expectedTf) {
        throwDatasetValidationError(
          availabilityMode,
          `Dataset row identity mismatch in ${label}[${i}]: got (${row.instrumentId}, ${row.timeframe}), expected (${request.instrumentId}, ${expectedTf})`,
        );
      }
    }
  };
  const checkDerivs = (label: string, rows: readonly DerivativeRecord[]) => {
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.instrumentId !== request.instrumentId) {
        throwDatasetValidationError(
          availabilityMode,
          `Dataset row identity mismatch in ${label}[${i}]: got ${row.instrumentId}, expected ${request.instrumentId}`,
        );
      }
    }
  };
  checkBars("bars", dataset.bars, request.timeframe);
  checkBars("barRevisions", dataset.barRevisions, request.timeframe);
  checkBars("executionBars1m", dataset.executionBars1m, "1m");
  checkBars("executionBarRevisions1m", dataset.executionBarRevisions1m, "1m");
  checkDerivs("fundingRates", dataset.fundingRates);
  checkDerivs("markPrices", dataset.markPrices);
  checkDerivs("indexPrices", dataset.indexPrices);
}

export interface BacktestRunOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: { readonly barsProcessed: number; readonly totalBars: number }) => void;
  readonly signalGenerator?: BacktestSignalGenerator;
  readonly skipValidationSuite?: boolean;
  readonly preloadedRawDataset?: PreloadedRawHistoricalDataset;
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
  eventClockDelayMs = 0,
): BarRecord[] {
  return bars.map((b) => {
    const closeTs = barCloseTs(b.tsEvent, timeframe);
    const targetAvailTs = closeTs + eventClockDelayMs;
    if (
      (b.revision ?? 1) <= 1 &&
      (revCountByEventTs.get(b.tsEvent) ?? 1) === 1 &&
      (eventClockDelayMs > 0 || b.tsAvailable > closeTs)
    ) {
      return { ...b, tsAvailable: targetAvailTs };
    }
    return b;
  });
}

function isUtcWeekend(ts: number): boolean {
  const day = new Date(ts).getUTCDay();
  return day === 0 || day === 6;
}

function enumerateExpectedClosedBarSlots(
  startTs: number,
  endTs: number,
  timeframe: Timeframe,
  contractType: Instrument["contractType"] | undefined,
  observedEventTimes: ReadonlyMap<number, number>,
): number[] {
  const skipWeekends = contractType === "equity";
  const slots: number[] = [];
  if (timeframe === "1M") {
    const startDate = new Date(startTs);
    let y = startDate.getUTCFullYear();
    let m = startDate.getUTCMonth();
    let cursor = Date.UTC(y, m, 1);
    if (cursor < startTs) {
      m += 1;
      if (m >= 12) {
        y += 1;
        m = 0;
      }
      cursor = Date.UTC(y, m, 1);
    }
    while (cursor <= endTs && barCloseTs(cursor, "1M") <= endTs) {
      slots.push(cursor);
      m += 1;
      if (m >= 12) {
        y += 1;
        m = 0;
      }
      cursor = Date.UTC(y, m, 1);
    }
    return slots;
  }

  const tfMs = timeframeToMs(timeframe);
  const weekOffsetMs = timeframe === "1w" ? 4 * 86_400_000 : 0;
  const alignedAnchor =
    Math.ceil((startTs - weekOffsetMs) / tfMs) * tfMs + weekOffsetMs;
  // Support unaligned synthetic test ranges whose bars start exactly at startTs (e.g. startTs + i * tfMs).
  const anchor =
    alignedAnchor !== startTs && observedEventTimes.has(startTs) ? startTs : alignedAnchor;
  for (let ts = anchor; ts <= endTs && barCloseTs(ts, timeframe) <= endTs; ts += tfMs) {
    if (skipWeekends && isUtcWeekend(ts)) continue;
    slots.push(ts);
  }
  return slots;
}

export function assertStrictPitCoverage(
  bars: readonly BarRecord[],
  barRevisions: readonly BarRecord[] | undefined,
  request: BacktestRequest,
  options?: {
    readonly maxFirstArrivalDelayMs?: number;
    readonly contractType?: Instrument["contractType"];
    readonly warmupBars?: number;
    readonly rawExecutionBars1m?: readonly BarRecord[];
    readonly rawExecutionBarRevisions1m?: readonly BarRecord[];
  },
): void {
  const maxDelayMs =
    options?.maxFirstArrivalDelayMs ?? resolveStrictPitMaxDelayMs(request);
  const sourceRevs = barRevisions && barRevisions.length > 0 ? barRevisions : bars;
  if (sourceRevs.length === 0) {
    throw new StrictPitUnverifiableError(
      `No PIT-visible bars found for ${request.instrumentId} (${request.timeframe}) in [${request.startTs}, ${request.endTs}] at cutoffTs=${request.endTs + maxDelayMs}`,
    );
  }
  const earliestByEventTs = new Map<number, number>();
  for (const b of sourceRevs) {
    if (!b.isClosed) continue;
    const eff = getEffectiveAvailableTs(b, "strict_pit");
    const prev = earliestByEventTs.get(b.tsEvent);
    if (prev === undefined || eff < prev) {
      earliestByEventTs.set(b.tsEvent, eff);
    }
  }
  if (earliestByEventTs.size === 0) {
    throw new StrictPitUnverifiableError(
      `No closed PIT-visible bars found for ${request.instrumentId} (${request.timeframe}) in [${request.startTs}, ${request.endTs}]`,
    );
  }
  let unverifiedCount = 0;
  let firstUnverifiedTsEvent: number | undefined;
  let firstUnverifiedLagMs = 0;
  for (const [tsEvent, minAvailTs] of earliestByEventTs.entries()) {
    const closeTs = barCloseTs(tsEvent, request.timeframe);
    if (minAvailTs > closeTs + maxDelayMs) {
      unverifiedCount += 1;
      if (firstUnverifiedTsEvent === undefined || tsEvent < firstUnverifiedTsEvent) {
        firstUnverifiedTsEvent = tsEvent;
        firstUnverifiedLagMs = minAvailTs - closeTs;
      }
    }
  }
  if (unverifiedCount > 0) {
    throw new StrictPitUnverifiableError(
      `Missing real-time recorded coverage for ${request.instrumentId} (${request.timeframe}): ${unverifiedCount}/${earliestByEventTs.size} bar(s) exceed ${maxDelayMs}ms grace (first tsEvent=${firstUnverifiedTsEvent}, lagMs=${firstUnverifiedLagMs})`,
    );
  }

  const closedEventTimes = Array.from(earliestByEventTs.keys()).sort((a, b) => a - b);
  let prevAvailTs = -Infinity;
  let prevSlotTs: number | undefined;
  for (const tsEvent of closedEventTimes) {
    const minAvailTs = earliestByEventTs.get(tsEvent)!;
    if (minAvailTs < prevAvailTs) {
      throw new StrictPitUnverifiableError(
        `Out-of-order bar availability inversion for ${request.instrumentId} (${request.timeframe}): bar ${prevSlotTs} first arrived at ${prevAvailTs} after subsequent bar ${tsEvent} arrived at ${minAvailTs}`,
      );
    }
    prevAvailTs = minAvailTs;
    prevSlotTs = tsEvent;
  }

  const expectedSlots = enumerateExpectedClosedBarSlots(
    request.startTs,
    request.endTs,
    request.timeframe,
    options?.contractType,
    earliestByEventTs,
  );
  if (expectedSlots.length === 0) {
    throw new StrictPitUnverifiableError(
      `No expected closed-bar slots for ${request.instrumentId} (${request.timeframe}) in [${request.startTs}, ${request.endTs}]`,
    );
  }
  const missingSlots = expectedSlots.filter((ts) => !earliestByEventTs.has(ts));
  if (missingSlots.length > 0) {
    throw new StrictPitUnverifiableError(
      `Incomplete real-time recorded coverage for ${request.instrumentId} (${request.timeframe}): missing ${missingSlots.length}/${expectedSlots.length} closed-bar slot(s) in [${request.startTs}, ${request.endTs}] (first missing tsEvent=${missingSlots[0]})`,
    );
  }

  const effectiveWarmup = options?.warmupBars ?? request.warmupBars ?? 0;
  const actionableBars = expectedSlots.length - effectiveWarmup - 1;
  if (actionableBars < 1) {
    throw new StrictPitUnverifiableError(
      `Insufficient actionable decision bars for ${request.instrumentId} (${request.timeframe}) in [${request.startTs}, ${request.endTs}]: ${expectedSlots.length} closed bar(s) with warmupBars=${effectiveWarmup} leaves 0 decision bars`,
    );
  }

  if (request.timeframe !== "1m") {
    const raw1mSource =
      options?.rawExecutionBarRevisions1m && options.rawExecutionBarRevisions1m.length > 0
        ? options.rawExecutionBarRevisions1m
        : options?.rawExecutionBars1m ?? [];
    if (raw1mSource.length > 0) {
      const earliest1mByEventTs = new Map<number, number>();
      for (const eb of raw1mSource) {
        if (!eb.isClosed) continue;
        const eff = getEffectiveAvailableTs(eb, "strict_pit");
        const prev = earliest1mByEventTs.get(eb.tsEvent);
        if (prev === undefined || eff < prev) {
          earliest1mByEventTs.set(eb.tsEvent, eff);
        }
      }
      let prev1mAvailTs = -Infinity;
      let prev1mSlotTs: number | undefined;
      for (const slotTs of expectedSlots) {
        const slotEndTs = barCloseTs(slotTs, request.timeframe);
        for (let mTs = slotTs; mTs < slotEndTs; mTs += 60_000) {
          const minAvail1m = earliest1mByEventTs.get(mTs);
          if (minAvail1m === undefined) {
            throw new StrictPitUnverifiableError(
              `Missing required 1m execution sub-bar slot ${mTs} inside ${request.timeframe} bar ${slotTs} for ${request.instrumentId}`,
            );
          }
          const mCloseTs = mTs + 60_000;
          if (minAvail1m > mCloseTs + maxDelayMs) {
            throw new StrictPitUnverifiableError(
              `Delayed 1m execution sub-bar ${mTs} exceeds ${maxDelayMs}ms grace (lagMs=${minAvail1m - mCloseTs}) for ${request.instrumentId}`,
            );
          }
          if (minAvail1m < prev1mAvailTs) {
            throw new StrictPitUnverifiableError(
              `Out-of-order bar availability inversion in 1m execution sub-bars for ${request.instrumentId}: sub-bar ${prev1mSlotTs} first arrived at ${prev1mAvailTs} after subsequent sub-bar ${mTs} arrived at ${minAvail1m}`,
            );
          }
          prev1mAvailTs = minAvail1m;
          prev1mSlotTs = mTs;
        }
      }
    }
  }
}

export function reconstructLatestBarsFromRevisions(
  revisions: readonly BarRecord[],
  mode: BacktestAvailabilityMode,
  maxAvailTs: number,
): BarRecord[] {
  const latestByEventTs = new Map<number, BarRecord>();
  for (const bar of revisions) {
    const avail = getEffectiveAvailableTs(bar, mode);
    if (avail > maxAvailTs) continue;
    const existing = latestByEventTs.get(bar.tsEvent);
    if (!existing) {
      latestByEventTs.set(bar.tsEvent, bar);
      continue;
    }
    const existingAvail = getEffectiveAvailableTs(existing, mode);
    const rev = bar.revision ?? 1;
    const existingRev = existing.revision ?? 1;
    if (
      avail > existingAvail ||
      (avail === existingAvail &&
        (rev > existingRev || (rev === existingRev && bar.tsAvailable >= existing.tsAvailable)))
    ) {
      latestByEventTs.set(bar.tsEvent, bar);
    }
  }
  return Array.from(latestByEventTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
}

function validatePreloadedRawDataset(
  preloaded: PreloadedRawHistoricalDataset,
  request: BacktestRequest,
  availabilityMode: BacktestAvailabilityMode,
  strictPitMaxDelayMs: number,
  eventClockDelayMs: number,
): HistoricalRangeDataset {
  const seal =
    typeof preloaded === "object" && preloaded !== null
      ? preloadedRawDatasetSeals.get(preloaded)
      : undefined;
  if (
    !seal ||
    preloaded[PRELOADED_RAW_DATASET_SEAL] !== true ||
    seal.dataset !== preloaded.dataset ||
    seal.loadedWithSourceTsAvailable !== preloaded.loadedWithSourceTsAvailable ||
    seal.loadedCutoffTs !== preloaded.loadedCutoffTs
  ) {
    throwDatasetValidationError(
      availabilityMode,
      "Preloaded raw dataset validation failed: unsealed or tampered PreloadedRawHistoricalDataset instance",
    );
  }
  const expectedSourceTs = availabilityMode === "strict_pit";
  const requiredCutoffTs =
    availabilityMode === "strict_pit"
      ? request.endTs + strictPitMaxDelayMs
      : request.endTs + eventClockDelayMs;
  const ds = seal.dataset;
  const effectiveLoadedCutoffTs = Math.min(seal.loadedCutoffTs, ds.cutoffTs);
  const mismatch =
    seal.loadedWithSourceTsAvailable !== expectedSourceTs
      ? `loadedWithSourceTsAvailable=${seal.loadedWithSourceTsAvailable} does not match availabilityMode=${availabilityMode} (expected ${expectedSourceTs})`
      : ds.instrument.instrumentId !== request.instrumentId ||
          ds.timeframe !== request.timeframe ||
          ds.startTs !== request.startTs ||
          ds.endTs !== request.endTs
        ? `dataset=(${ds.instrument.instrumentId}, ${ds.timeframe}, [${ds.startTs}, ${ds.endTs}]) does not match request=(${request.instrumentId}, ${request.timeframe}, [${request.startTs}, ${request.endTs}])`
        : effectiveLoadedCutoffTs < requiredCutoffTs
          ? `dataset cutoffTs=${effectiveLoadedCutoffTs} is below required cutoffTs=${requiredCutoffTs} for endTs=${request.endTs}`
          : null;
  if (mismatch !== null) {
    throwDatasetValidationError(
      availabilityMode,
      `Preloaded raw dataset validation failed: ${mismatch}`,
    );
  }
  assertDatasetRowIdentity(ds, request, availabilityMode);
  return ds;
}

export function normalizeHistoricalBackfillDataset(
  dataset: HistoricalRangeDataset,
  request: BacktestRequest,
): HistoricalRangeDataset {
  const availabilityMode = resolveBacktestAvailabilityMode(request);
  const eventClockDelayMs = resolveEventClockDelayMs(request);
  const strictPitMaxDelayMs = resolveStrictPitMaxDelayMs(request);
  assertDatasetRowIdentity(dataset, request, availabilityMode);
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
    const strictCutoffCeiling = request.endTs + strictPitMaxDelayMs;
    if (dataset.cutoffTs < strictCutoffCeiling) {
      throw new StrictPitUnverifiableError(
        `Dataset cutoffTs=${dataset.cutoffTs} is below required strict_pit cutoffTs=${strictCutoffCeiling} for endTs=${request.endTs}`,
      );
    }
    // Inspect RAW unfiltered revisions inside [startTs, endTs] BEFORE applying endTs + grace ceiling.
    const rawPrimaryBars = dataset.bars.filter(inPrimaryRange);
    const rawPrimaryRevisions =
      dataset.barRevisions !== undefined
        ? dataset.barRevisions.filter(inPrimaryRange)
        : undefined;
    const rawExec1mBars = dataset.executionBars1m.filter(inExec1mRange);
    const rawExec1mRevisions =
      dataset.executionBarRevisions1m !== undefined
        ? dataset.executionBarRevisions1m.filter(inExec1mRange)
        : undefined;
    assertStrictPitCoverage(rawPrimaryBars, rawPrimaryRevisions, request, {
      maxFirstArrivalDelayMs: strictPitMaxDelayMs,
      contractType: dataset.instrument.contractType,
      warmupBars: request.warmupBars ?? 0,
      rawExecutionBars1m: rawExec1mBars,
      rawExecutionBarRevisions1m: rawExec1mRevisions,
    });
    const barRevisions =
      rawPrimaryRevisions !== undefined
        ? rawPrimaryRevisions.filter(
            (b) => getEffectiveAvailableTs(b, "strict_pit") <= strictCutoffCeiling,
          )
        : undefined;
    const bars = reconstructLatestBarsFromRevisions(
      barRevisions && barRevisions.length > 0 ? barRevisions : rawPrimaryBars,
      "strict_pit",
      strictCutoffCeiling,
    );
    const executionBarRevisions1m =
      rawExec1mRevisions !== undefined
        ? rawExec1mRevisions.filter(
            (eb) => getEffectiveAvailableTs(eb, "strict_pit") <= strictCutoffCeiling,
          )
        : undefined;
    const executionBars1m = reconstructLatestBarsFromRevisions(
      executionBarRevisions1m && executionBarRevisions1m.length > 0
        ? executionBarRevisions1m
        : rawExec1mBars,
      "strict_pit",
      strictCutoffCeiling,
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
      ...(executionBarRevisions1m !== undefined ? { executionBarRevisions1m } : {}),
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
  const bars = normalizeSingleRevisionBars(
    dataset.bars.filter(inPrimaryRange),
    revCountByEventTs,
    tf,
    eventClockDelayMs,
  );
  const barRevisions =
    dataset.barRevisions !== undefined
      ? normalizeSingleRevisionBars(
          dataset.barRevisions.filter(inPrimaryRange),
          revCountByEventTs,
          tf,
          eventClockDelayMs,
        )
      : undefined;

  const exec1mFiltered = dataset.executionBars1m.filter(inExec1mRange);
  const exec1mRevsFiltered =
    dataset.executionBarRevisions1m !== undefined
      ? dataset.executionBarRevisions1m.filter(inExec1mRange)
      : undefined;
  const exec1mSourceRevs =
    exec1mRevsFiltered && exec1mRevsFiltered.length > 0
      ? exec1mRevsFiltered
      : exec1mFiltered;
  const revCount1mByEventTs = new Map<number, number>();
  for (const eb of exec1mSourceRevs) {
    revCount1mByEventTs.set(eb.tsEvent, (revCount1mByEventTs.get(eb.tsEvent) ?? 0) + 1);
  }
  const executionBars1m = normalizeSingleRevisionBars(
    exec1mFiltered,
    revCount1mByEventTs,
    "1m",
    eventClockDelayMs,
  );
  const executionBarRevisions1m =
    exec1mRevsFiltered !== undefined
      ? normalizeSingleRevisionBars(
          exec1mRevsFiltered,
          revCount1mByEventTs,
          "1m",
          eventClockDelayMs,
        )
      : undefined;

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
    ...(executionBarRevisions1m !== undefined ? { executionBarRevisions1m } : {}),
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
export interface FundingBoundarySnapshot {
  readonly tsEvent: number;
  readonly positions: ReadonlyArray<{
    readonly roundId: string;
    readonly direction: TradeDirection;
    readonly qty: DecimalStr;
  }>;
  readonly markPrice: DecimalStr | null;
}

export interface SettledFundingAdjustment {
  readonly roundId: string;
  readonly signedCashflow: DecimalStr;
}

export function applyDelayedFundingAdjustmentsToTrades(
  completedTrades: BacktestTradeRecord[],
  roundAnalytics: ReadonlyMap<string, { readonly plannedRiskAmount: DecimalStr }>,
  adjustments: readonly SettledFundingAdjustment[],
): void {
  if (adjustments.length === 0 || completedTrades.length === 0) return;
  for (const adj of adjustments) {
    const idx = completedTrades.findIndex((t) => t.roundId === adj.roundId);
    if (idx < 0) continue;
    const prev = completedTrades[idx]!;
    const delta = dec(adj.signedCashflow);
    const nextFunding = dec(prev.netFunding).plus(delta);
    const nextNetPnl = dec(prev.netPnl).plus(delta);
    const meta = roundAnalytics.get(adj.roundId);
    const initRisk = meta ? dec(meta.plannedRiskAmount) : dec("0");
    const nextR = initRisk.gt("0") ? nextNetPnl.dividedBy(initRisk) : dec("0");
    completedTrades[idx] = {
      ...prev,
      netFunding: fmtDec(nextFunding),
      netPnl: fmtDec(nextNetPnl),
      rMultiple: fmtDec(nextR),
    };
  }
}

export function collectBarMarkSamples(params: {
  readonly markPrices: readonly DerivativeRecord[];
  readonly markIdx: number;
  readonly processedMarkIndices: Set<number>;
  readonly barOpenTs: number;
  readonly barCloseTs: number;
  readonly availCutoffTs?: number;
  readonly simulationStartTs?: number;
  readonly availabilityMode: BacktestAvailabilityMode;
}): {
  readonly nextMarkIdx: number;
  readonly samples: readonly ObservableMarkSample[];
  readonly lateCrossWindowSamples: readonly ObservableMarkSample[];
} {
  const {
    markPrices,
    processedMarkIndices,
    barOpenTs,
    barCloseTs: windowCloseTs,
    availCutoffTs = windowCloseTs,
    simulationStartTs,
    availabilityMode,
  } = params;
  let idx = params.markIdx;
  let nextMarkIdx = idx;
  let advancedPrefix = true;
  const samples: ObservableMarkSample[] = [];
  const lateCrossWindowSamples: ObservableMarkSample[] = [];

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
    const sample: ObservableMarkSample = {
      value: mp.value,
      effectiveTs: timing.effectiveTs,
      isKline: timing.isKline,
    };
    if (timing.effectiveTs <= barOpenTs) {
      if (
        simulationStartTs !== undefined &&
        timing.effectiveTs === simulationStartTs &&
        timing.effectiveTs === barOpenTs
      ) {
        samples.push(sample);
      } else if (simulationStartTs === undefined || timing.effectiveTs >= simulationStartTs) {
        lateCrossWindowSamples.push(sample);
      }
    } else {
      samples.push(sample);
    }
  }

  samples.sort((a, b) => a.effectiveTs - b.effectiveTs);
  lateCrossWindowSamples.sort((a, b) => a.effectiveTs - b.effectiveTs);
  return { nextMarkIdx, samples, lateCrossWindowSamples };
}

export function isRoundAliveAtMarkSample(params: {
  readonly ledger: TwoPhaseLedger;
  readonly round: PositionRound;
  readonly sampleEffectiveTs: number;
}): boolean {
  const { ledger, round, sampleEffectiveTs } = params;
  const roundOpenedTs = round.firstFillTs ?? round.openedTs;
  if (roundOpenedTs > sampleEffectiveTs) {
    return false;
  }
  const fills = ledger.listFills({ roundId: round.roundId, limit: 1000 });
  if (fills.length === 0) {
    return dec(round.currentQty).gt("0");
  }
  const entrySide = round.direction === "long" ? "BUY" : "SELL";
  let qtyAtSample = dec("0");
  for (const f of fills) {
    if (f.tsUtc > sampleEffectiveTs) continue;
    qtyAtSample =
      f.side === entrySide ? qtyAtSample.plus(dec(f.qty)) : qtyAtSample.minus(dec(f.qty));
  }
  return qtyAtSample.gt("0");
}

export interface SettledExecBarSnapshot {
  readonly tsEvent: number;
  readonly closeTs: number;
  readonly open: DecimalStr;
  readonly high: DecimalStr;
  readonly low: DecimalStr;
  readonly close?: DecimalStr;
  readonly effAvailTs?: number;
}

export interface RoundStateSnapshot {
  readonly tsUtc: number;
  readonly qty: DecimalStr;
  readonly entryAvgPrice: DecimalStr;
  readonly lockedMargin: DecimalStr;
}

export interface ProtectiveStopInterval {
  readonly orderId: string;
  readonly stopPrice: DecimalStr;
  readonly eligibleTs: number;
  endTs: number;
}

export function recordSettledExecBar(
  bars: SettledExecBarSnapshot[],
  snapshot: SettledExecBarSnapshot,
): void {
  const last = bars[bars.length - 1];
  if (last && last.tsEvent === snapshot.tsEvent) {
    bars[bars.length - 1] = snapshot;
    return;
  }
  bars.push(snapshot);
}

export function toOpenOnlyExecBarSnapshot(
  bar: SettledExecBarSnapshot,
): SettledExecBarSnapshot {
  return {
    tsEvent: bar.tsEvent,
    closeTs: bar.tsEvent,
    open: bar.open,
    high: bar.open,
    low: bar.open,
  };
}

export function findSettledExecBarAtTs(
  bars: readonly SettledExecBarSnapshot[],
  tsUtc: number,
): SettledExecBarSnapshot | null {
  let lo = 0;
  let hi = bars.length - 1;
  let candidateIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const bar = bars[mid]!;
    if (bar.tsEvent < tsUtc) {
      candidateIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidateIdx >= 0) {
    const candidate = bars[candidateIdx]!;
    if (tsUtc <= candidate.closeTs) {
      return candidate;
    }
  }
  const nextBar = bars[candidateIdx + 1];
  if (nextBar && nextBar.tsEvent === tsUtc) {
    return toOpenOnlyExecBarSnapshot(nextBar);
  }
  return null;
}

export function resolveExecBarAtMarkSample(params: {
  readonly sampleEffectiveTs: number;
  readonly currentExecBar: SettledExecBarSnapshot;
  readonly settledExecBars: readonly SettledExecBarSnapshot[];
}): SettledExecBarSnapshot | null {
  const { sampleEffectiveTs, currentExecBar, settledExecBars } = params;
  if (
    sampleEffectiveTs > currentExecBar.tsEvent &&
    sampleEffectiveTs <= currentExecBar.closeTs
  ) {
    return currentExecBar;
  }
  return findSettledExecBarAtTs(settledExecBars, sampleEffectiveTs);
}

export function recordRoundStateSnapshot(
  timelines: Map<string, RoundStateSnapshot[]>,
  round: PositionRound,
  tsUtc: number,
): void {
  let list = timelines.get(round.roundId);
  if (!list) {
    list = [];
    timelines.set(round.roundId, list);
  }
  const snap: RoundStateSnapshot = {
    tsUtc,
    qty: round.currentQty,
    entryAvgPrice: round.entryAvgPrice,
    lockedMargin: round.lockedMargin,
  };
  let insertIdx = list.length;
  while (insertIdx > 0 && list[insertIdx - 1]!.tsUtc > tsUtc) {
    insertIdx -= 1;
  }
  if (insertIdx > 0 && list[insertIdx - 1]!.tsUtc === tsUtc) {
    list[insertIdx - 1] = snap;
  } else {
    list.splice(insertIdx, 0, snap);
  }
}

export function getRoundStateAtTs(
  timelines: ReadonlyMap<string, readonly RoundStateSnapshot[]>,
  roundId: string,
  tsUtc: number,
): RoundStateSnapshot | null {
  const list = timelines.get(roundId);
  if (!list || list.length === 0) return null;
  let lo = 0;
  let hi = list.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.tsUtc <= tsUtc) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return idx >= 0 ? list[idx]! : null;
}

export function recordProtectiveStopInterval(
  intervalsByRound: Map<string, ProtectiveStopInterval[]>,
  order: ExecutionOrder,
  eligibleTs: number,
): void {
  if (
    (order.purpose !== "HARD_STOP" && order.purpose !== "TRAILING_STOP") ||
    order.type !== "STOP_MARKET" ||
    !order.stopPrice
  ) {
    return;
  }
  let list = intervalsByRound.get(order.roundId);
  if (!list) {
    list = [];
    intervalsByRound.set(order.roundId, list);
  }
  list.push({
    orderId: order.orderId,
    stopPrice: order.stopPrice,
    eligibleTs,
    endTs: Infinity,
  });
}

export function closeProtectiveStopIntervals(
  intervalsByRound: Map<string, ProtectiveStopInterval[]>,
  roundId: string,
  cancelledOrders: readonly BacktestPendingOrder[],
  endTs: number,
): void {
  if (cancelledOrders.length === 0) return;
  const list = intervalsByRound.get(roundId);
  if (!list || list.length === 0) return;
  const cancelledIds = new Set(cancelledOrders.map((o) => o.order.orderId));
  for (const interval of list) {
    if (cancelledIds.has(interval.orderId) && interval.endTs === Infinity) {
      interval.endTs = endTs;
    }
  }
}

export function closeProtectiveStopIntervalByOrderId(
  intervalsByRound: Map<string, ProtectiveStopInterval[]>,
  roundId: string,
  orderId: string,
  endTs: number,
): void {
  const list = intervalsByRound.get(roundId);
  if (!list || list.length === 0) return;
  for (const interval of list) {
    if (interval.orderId === orderId && interval.endTs === Infinity) {
      interval.endTs = endTs;
    }
  }
}

export function isLiquidationSampleInterceptedByStop(params: {
  readonly roundDirection: TradeDirection;
  readonly liquidationPrice: DecimalStr;
  readonly sample: ObservableMarkSample;
  readonly barAtSample: SettledExecBarSnapshot | null | undefined;
  readonly stopIntervals: readonly ProtectiveStopInterval[];
}): boolean {
  const { roundDirection, liquidationPrice, sample, barAtSample, stopIntervals } = params;
  if (!barAtSample) return false;
  const liqDec = dec(liquidationPrice);
  const barOpenDec = dec(barAtSample.open);
  const barLowDec = dec(barAtSample.low);
  const barHighDec = dec(barAtSample.high);
  const isRealSpanBar = barAtSample.closeTs > barAtSample.tsEvent;
  return stopIntervals.some((interval) => {
    const isEligibleDuringBar = isRealSpanBar
      ? interval.eligibleTs <= sample.effectiveTs && interval.eligibleTs < barAtSample.closeTs
      : interval.eligibleTs <= sample.effectiveTs;
    if (!isEligibleDuringBar || sample.effectiveTs >= interval.endTs) {
      return false;
    }
    const stopPx = dec(interval.stopPrice);
    return roundDirection === "long"
      ? stopPx.gt(liqDec) && barOpenDec.gt(liqDec) && barLowDec.lte(stopPx)
      : stopPx.lt(liqDec) && barOpenDec.lt(liqDec) && barHighDec.gte(stopPx);
  });
}

/**
 * Resolves the latest observable mark price at or before `targetTs` (respecting
 * `effectiveTs <= targetTs` and `effectiveAvailableTs <= settleCutoffTs`), falling back
 * only to a previously closed execution bar whose `closeTs <= targetTs` and
 * `effAvailTs <= settleCutoffTs`, and never clipping away earlier samples via a lower bound.
 */
export function resolveMarkPriceAtTs(params: {
  readonly markPrices: readonly DerivativeRecord[];
  readonly targetTs: number;
  readonly settleCutoffTs: number;
  readonly windowStartTs?: number;
  readonly availabilityMode: BacktestAvailabilityMode;
  readonly fallbackPrice?: DecimalStr;
  readonly causalClosedBars?: readonly SettledExecBarSnapshot[];
}): DecimalStr | null {
  const {
    markPrices,
    targetTs,
    settleCutoffTs,
    availabilityMode,
    fallbackPrice,
    causalClosedBars,
  } = params;
  let bestTs = -Infinity;
  let bestAvailTs = -Infinity;
  let bestRev = -Infinity;
  let bestPrice: DecimalStr | null = null;
  for (const mp of markPrices) {
    const timing = resolveMarkSampleTiming(mp);
    if (timing.effectiveTs > targetTs) continue;
    const availTs = getEffectiveAvailableTs(mp, availabilityMode);
    if (availTs > settleCutoffTs) continue;
    const rev = mp.revision ?? 1;
    if (
      timing.effectiveTs > bestTs ||
      (timing.effectiveTs === bestTs &&
        (availTs > bestAvailTs || (availTs === bestAvailTs && rev >= bestRev)))
    ) {
      bestTs = timing.effectiveTs;
      bestAvailTs = availTs;
      bestRev = rev;
      bestPrice = mp.value;
    }
  }
  if (bestPrice !== null) {
    return bestPrice;
  }
  if (causalClosedBars && causalClosedBars.length > 0) {
    let bestBarCloseTs = -Infinity;
    let bestBarAvailTs = -Infinity;
    let bestBarPrice: DecimalStr | null = null;
    for (const bar of causalClosedBars) {
      if (bar.close === undefined || bar.effAvailTs === undefined) continue;
      if (bar.closeTs > targetTs || bar.effAvailTs > settleCutoffTs) continue;
      if (
        bar.closeTs > bestBarCloseTs ||
        (bar.closeTs === bestBarCloseTs && bar.effAvailTs >= bestBarAvailTs)
      ) {
        bestBarCloseTs = bar.closeTs;
        bestBarAvailTs = bar.effAvailTs;
        bestBarPrice = bar.close;
      }
    }
    if (bestBarPrice !== null) {
      return bestBarPrice;
    }
  }
  return fallbackPrice ?? null;
}

function throwUnverifiableFundingMarkPrice(
  availabilityMode: BacktestAvailabilityMode,
  instrumentId: string,
  fundingTsEvent: number,
  boundaryAvailCutoffTs: number,
): never {
  const message = `No causal mark_price or prior closed bar available at funding settlement tsEvent=${fundingTsEvent} (availCutoffTs=${boundaryAvailCutoffTs}) for ${instrumentId}`;
  if (availabilityMode === "strict_pit") {
    throw new StrictPitUnverifiableError(message);
  }
  throw new Error(`UNVERIFIABLE_FUNDING_MARK_PRICE: ${message}`);
}

/**
 * Advances through funding rate records up to `maxTs`, enforcing PIT record visibility,
 * capturing boundary position/mark snapshots for delayed settlements, skipping non-settlement
 * (predicted/live) quotes, and settling each eligible position idempotently using the mark
 * price observable at or before settlement time.
 */
export function resolveHistoricalPositionsAtFundingTs(params: {
  readonly ledger: TwoPhaseLedger;
  readonly subAccountId: string;
  readonly fundingTsEvent: number;
  readonly roundStateTimelines?: ReadonlyMap<string, readonly RoundStateSnapshot[]>;
}): ReadonlyArray<{
  readonly roundId: string;
  readonly direction: TradeDirection;
  readonly qty: DecimalStr;
}> {
  const allRounds = params.ledger.listRounds({ subAccountId: params.subAccountId });
  const positions: Array<{
    readonly roundId: string;
    readonly direction: TradeDirection;
    readonly qty: DecimalStr;
  }> = [];
  for (const r of allRounds) {
    const openedAt = r.firstFillTs ?? r.openedTs;
    if (openedAt > params.fundingTsEvent) continue;
    let qtyAtFunding: DecimalStr = ZERO_DEC;
    if (params.roundStateTimelines?.has(r.roundId)) {
      const snap = getRoundStateAtTs(params.roundStateTimelines, r.roundId, params.fundingTsEvent);
      qtyAtFunding = snap ? snap.qty : ZERO_DEC;
    } else {
      const fills = params.ledger.listFills({ roundId: r.roundId, limit: 100_000 });
      if (fills.length > 0) {
        const entrySide = r.direction === "long" ? "BUY" : "SELL";
        let net = dec("0");
        for (const f of fills) {
          if (f.tsUtc > params.fundingTsEvent) continue;
          net = f.side === entrySide ? net.plus(dec(f.qty)) : net.minus(dec(f.qty));
        }
        qtyAtFunding = net.gt("0") ? fmtDec(net) : ZERO_DEC;
      } else if (r.closedTs !== undefined && r.closedTs <= params.fundingTsEvent) {
        qtyAtFunding = ZERO_DEC;
      } else {
        qtyAtFunding = dec(r.currentQty).gt("0") ? r.currentQty : r.peakQty;
      }
    }
    if (dec(qtyAtFunding).gt("0")) {
      positions.push({
        roundId: r.roundId,
        direction: r.direction,
        qty: qtyAtFunding,
      });
    }
  }
  return positions;
}

export function applyFundingSettlementWindow(params: {
  readonly ledger: TwoPhaseLedger;
  readonly subAccount: SubAccountConfig;
  readonly fundingRates: readonly DerivativeRecord[];
  readonly fundingIdx: number;
  readonly maxTs: number;
  readonly settleTs: number;
  readonly latestMarkPrice?: DecimalStr;
  readonly transferIdPrefix: "btfund" | "arfund";
  readonly availabilityMode?: BacktestAvailabilityMode;
  readonly settleCutoffTs?: number;
  readonly markPrices?: readonly DerivativeRecord[];
  readonly causalClosedBars?: readonly SettledExecBarSnapshot[];
  readonly roundStateTimelines?: ReadonlyMap<string, readonly RoundStateSnapshot[]>;
  readonly markWindowStartTs?: number;
  readonly fallbackMarkPrice?: DecimalStr;
  readonly processedFundingIndices?: Set<number>;
  readonly boundarySnapshots?: Map<number, FundingBoundarySnapshot>;
  readonly onRecordSeen?: (record: DerivativeRecord) => void;
}): {
  readonly nextFundingIdx: number;
  readonly netFundingDelta: ReturnType<typeof dec>;
  readonly settledAdjustments: readonly SettledFundingAdjustment[];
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
    causalClosedBars,
    roundStateTimelines,
    fallbackMarkPrice,
    processedFundingIndices,
    boundarySnapshots,
    onRecordSeen,
  } = params;
  const resolvedFallback =
    fallbackMarkPrice ?? (causalClosedBars === undefined ? latestMarkPrice : undefined);
  let idx = params.fundingIdx;
  let nextFundingIdx = idx;
  let advancedPrefix = true;
  let netFundingDelta = dec("0");
  const settledAdjustments: SettledFundingAdjustment[] = [];

  while (idx < fundingRates.length && fundingRates[idx]!.tsEvent <= maxTs) {
    const fr = fundingRates[idx]!;
    const curIdx = idx;
    idx += 1;
    if (processedFundingIndices?.has(curIdx)) {
      if (advancedPrefix) nextFundingIdx = idx;
      continue;
    }
    const frAvailTs = getEffectiveAvailableTs(fr, availabilityMode);
    const boundaryAvailCutoffTs = Math.min(fr.tsEvent, settleCutoffTs);
    if (frAvailTs > settleCutoffTs) {
      // Snapshot open positions and mark price at the funding boundary so delayed settlement
      // uses historical positions/mark from fr.tsEvent rather than later arrival time state.
      if (
        boundarySnapshots &&
        isFundingSettlementRecord(fr) &&
        !boundarySnapshots.has(fr.tsEvent)
      ) {
        const positions = resolveHistoricalPositionsAtFundingTs({
          ledger,
          subAccountId: subAccount.subAccountId,
          fundingTsEvent: fr.tsEvent,
          roundStateTimelines,
        });
        const snapshotMark =
          markPrices || causalClosedBars
            ? resolveMarkPriceAtTs({
                markPrices: markPrices ?? [],
                targetTs: fr.tsEvent,
                settleCutoffTs: boundaryAvailCutoffTs,
                availabilityMode,
                fallbackPrice: resolvedFallback,
                causalClosedBars,
              })
            : (resolvedFallback ?? null);
        if (positions.length > 0 && snapshotMark === null) {
          throwUnverifiableFundingMarkPrice(
            availabilityMode,
            fr.instrumentId,
            fr.tsEvent,
            boundaryAvailCutoffTs,
          );
        }
        boundarySnapshots.set(fr.tsEvent, {
          tsEvent: fr.tsEvent,
          positions,
          markPrice: snapshotMark,
        });
      }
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
    const boundarySnap = boundarySnapshots?.get(fr.tsEvent);
    const targetPositions = boundarySnap
      ? boundarySnap.positions
      : resolveHistoricalPositionsAtFundingTs({
          ledger,
          subAccountId: subAccount.subAccountId,
          fundingTsEvent: fr.tsEvent,
          roundStateTimelines,
        });
    if (targetPositions.length === 0) {
      continue;
    }
    const markAtSettle =
      boundarySnap !== undefined
        ? boundarySnap.markPrice
        : markPrices || causalClosedBars
          ? resolveMarkPriceAtTs({
              markPrices: markPrices ?? [],
              targetTs: fr.tsEvent,
              settleCutoffTs: boundaryAvailCutoffTs,
              availabilityMode,
              fallbackPrice: resolvedFallback,
              causalClosedBars,
            })
          : (resolvedFallback ?? null);
    if (markAtSettle === null) {
      throwUnverifiableFundingMarkPrice(
        availabilityMode,
        fr.instrumentId,
        fr.tsEvent,
        boundaryAvailCutoffTs,
      );
    }
    for (const pos of targetPositions) {
      const round = ledger.getRound(pos.roundId);
      if (!round) continue;
      const transferId = `${transferIdPrefix}-${pos.roundId}-${fr.tsEvent}`;
      if (ledger.getTransfer(transferId)) continue;
      const notional = dec(pos.qty).times(dec(markAtSettle));
      const rawPayment = notional.times(dec(fr.value));
      const signedCashflow =
        pos.direction === "long" ? rawPayment.negated() : rawPayment;
      ledger.bookFunding({
        transferId,
        subAccountId: subAccount.subAccountId,
        venue: subAccount.venue,
        asset: subAccount.quoteAsset,
        roundId: pos.roundId,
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
      if (
        round.status === "CLOSED" ||
        round.status === "CANCELLED" ||
        round.status === "LIQUIDATED"
      ) {
        settledAdjustments.push({
          roundId: pos.roundId,
          signedCashflow: fmtDec(signedCashflow),
        });
      }
    }
  }

  return { nextFundingIdx, netFundingDelta, settledAdjustments };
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

  async loadRawHistoricalDataset(request: BacktestRequest): Promise<PreloadedRawHistoricalDataset> {
    const availabilityMode = resolveBacktestAvailabilityMode(request);
    const dataset = await this.loadDataset(request);
    const hydrated = await this.hydrateBarRevisionsIfNeeded(request, dataset);
    assertDatasetRowIdentity(hydrated, request, availabilityMode);
    return mintPreloadedRawDataset(
      hydrated,
      availabilityMode === "strict_pit",
      hydrated.cutoffTs,
    );
  }

  async loadHistoricalDataset(request: BacktestRequest): Promise<HistoricalRangeDataset> {
    const raw = await this.loadRawHistoricalDataset(request);
    return normalizeHistoricalBackfillDataset(raw.dataset, request);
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
    const eventClockDelayMs = resolveEventClockDelayMs(request);
    const strictPitMaxDelayMs = resolveStrictPitMaxDelayMs(request);
    const htfMs = timeframeToMs(htfTf);
    const warmupStartTs = Math.max(0, request.startTs - Math.max(1, warmupBarCount) * htfMs);
    const queryCutoffTs =
      availabilityMode === "strict_pit"
        ? request.endTs + strictPitMaxDelayMs
        : Number.MAX_SAFE_INTEGER;

    let rawBars: readonly BarRecord[] = [];
    let rawRevisions: readonly BarRecord[] | undefined;
    const inWindow = (b: BarRecord): boolean =>
      b.isClosed &&
      b.instrumentId === request.instrumentId &&
      b.timeframe === htfTf &&
      b.tsEvent >= warmupStartTs &&
      barCloseTs(b.tsEvent, htfTf) <= request.endTs;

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
        useSourceTsAvailable: availabilityMode === "strict_pit",
        localOnly: true,
      });
      if (htfDataset.instrument.instrumentId !== request.instrumentId || htfDataset.timeframe !== htfTf) {
        return { bars: [], barRevisions: [] };
      }
      rawBars = htfDataset.bars;
      rawRevisions = htfDataset.barRevisions;
    } else {
      const view = await this.dataFoundation.queryPit({
        instrumentId: request.instrumentId,
        timeframe: htfTf,
        cutoffTs:
          availabilityMode === "strict_pit"
            ? request.endTs + strictPitMaxDelayMs
            : request.endTs,
        limitBars: Math.ceil((request.endTs - warmupStartTs) / htfMs) + 1,
        maxEventTs: request.endTs,
        includeDerivatives: false,
        strictCutoff: true,
        localOnly: true,
      });
      if (view.instrument.instrumentId !== request.instrumentId || view.timeframe !== htfTf) {
        return { bars: [], barRevisions: [] };
      }
      rawBars = view.bars;
    }

    // A PIT-only reader returns just the latest visible version. Walk back at
    // revision boundaries, including revisions published between HTF closes.
    if (!rawRevisions?.length && rawBars.some((b) => inWindow(b) && (b.revision ?? 1) > 1)) {
      const history: BarRecord[] = [];
      for (const latest of rawBars.filter(inWindow)) {
        let current = latest;
        const versions = [latest];
        while ((current.revision ?? 1) > 1 && current.tsAvailable > 0) {
          const cutoffTs = current.tsAvailable - 1;
          const prior = await this.dataFoundation.queryPit({
            instrumentId: request.instrumentId,
            timeframe: htfTf,
            cutoffTs,
            maxEventTs: latest.tsEvent,
            limitBars: 1,
            includeDerivatives: false,
            localOnly: true,
            strictCutoff: true,
          });
          const older = prior.bars.at(-1);
          if (
            prior.instrument.instrumentId !== request.instrumentId ||
            prior.timeframe !== htfTf ||
            !older || !inWindow(older) ||
            older.tsEvent !== latest.tsEvent ||
            older.tsAvailable > cutoffTs ||
            (older.revision ?? 1) >= (current.revision ?? 1)
          ) break;
          versions.push(older);
          current = older;
        }
        history.push(...versions.reverse());
      }
      rawRevisions = history;
    }

    if (availabilityMode === "strict_pit") {
      const strictCutoffCeiling = request.endTs + strictPitMaxDelayMs;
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
      bars: normalizeSingleRevisionBars(filteredBars, revCountByEventTs, htfTf, eventClockDelayMs),
      barRevisions: filteredRevs
        ? normalizeSingleRevisionBars(filteredRevs, revCountByEventTs, htfTf, eventClockDelayMs)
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
    readonly availabilityMode?: BacktestAvailabilityMode;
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
    const eventClockDelayMs = resolveEventClockDelayMs(request);
    const strictPitMaxDelayMs = resolveStrictPitMaxDelayMs(request);
    const strictCutoffTs =
      availabilityMode === "strict_pit"
        ? request.endTs + strictPitMaxDelayMs
        : request.endTs + eventClockDelayMs;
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
        useSourceTsAvailable: availabilityMode === "strict_pit",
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
              createPluginReadonlyContext(
                {
                  instrument,
                  timeframe: request.timeframe,
                  cutoffTs: barCutoff,
                  bars: slice1x,
                  derivatives: [],
                },
                { useSourceTsAvailable: availabilityMode === "strict_pit" },
              ),
              params,
            );
            const out2 = plugin.compute(
              createPluginReadonlyContext(
                {
                  instrument,
                  timeframe: request.timeframe,
                  cutoffTs: barCutoff,
                  bars: slice2x,
                  derivatives: [],
                },
                { useSourceTsAvailable: availabilityMode === "strict_pit" },
              ),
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
    readonly availabilityMode?: BacktestAvailabilityMode;
  }): BacktestSignal | null {
    const {
      bars,
      barIndex,
      instrument,
      strategy,
      signalGenerator,
      conditionPlan,
      cutoffTs,
      availabilityMode = "event_clock",
    } = params;
    const bar = bars[barIndex]!;
    const effectiveCutoffTs = cutoffTs ?? bar.tsAvailable;
    const useSourceTsAvailable = availabilityMode === "strict_pit";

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
      const ctx = createPluginReadonlyContext(
        {
          instrument,
          timeframe: bar.timeframe,
          cutoffTs: effectiveCutoffTs,
          bars: bars.slice(0, barIndex + 1),
          derivatives: [],
        },
        { useSourceTsAvailable },
      );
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
        const ctx = createPluginReadonlyContext(
          {
            instrument,
            timeframe: bar.timeframe,
            cutoffTs: effectiveCutoffTs,
            bars: bars.slice(0, barIndex + 1),
            derivatives: [],
          },
          { useSourceTsAvailable },
        );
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
    const eventClockDelayMs = resolveEventClockDelayMs(request);
    const strictPitMaxDelayMs = resolveStrictPitMaxDelayMs(request);
    const availabilityAssumption = getBacktestAvailabilityAssumption(availabilityMode, {
      eventClockDelayMs,
      strictPitMaxFirstArrivalDelayMs: strictPitMaxDelayMs,
    });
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
      eventClockDelayMs,
      strictPitMaxFirstArrivalDelayMs: strictPitMaxDelayMs,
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
      const exec1mSourceRevs =
        dataset.executionBarRevisions1m && dataset.executionBarRevisions1m.length > 0
          ? dataset.executionBarRevisions1m
          : execBars1m;
      const exec1mPitTimeline = new PitBarTimeline(execBars1m, dataset.executionBarRevisions1m, {
        availabilityMode,
      });
      const earliestExec1mAvailByEventTs = buildEarliestAvailByEventTs(
        execBars1m,
        dataset.executionBarRevisions1m,
        availabilityMode,
      );
      const exec1mEventTimes = Array.from(
        new Set(exec1mSourceRevs.filter((b) => b.isClosed).map((b) => b.tsEvent)),
      ).sort((a, b) => a - b);
      const markPrices = dataset.markPrices;
      const fundingRates = dataset.fundingRates;
      let subBarIdx = 0;
      let markIdx = 0;
      let fundingIdx = 0;
      const processedMarkIndices = new Set<number>();
      const processedFundingIndices = new Set<number>();
      const fundingBoundarySnapshots = new Map<number, FundingBoundarySnapshot>();
      const settledExecBars: SettledExecBarSnapshot[] = [];
      const roundStateTimelines = new Map<string, RoundStateSnapshot[]>();
      const stopIntervalsByRound = new Map<string, ProtectiveStopInterval[]>();
      let lateMarkWarningAdded = false;
      let latestMarkPrice = allBars[0]!.close;
      let latestMarkPriceTs = -Infinity;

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
      let buyHoldFirstClose: DecimalStr | null = null;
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
        settleCutoffTs: number,
        markWindowStartTs: number,
      ) => {
        const res = applyFundingSettlementWindow({
          ledger,
          subAccount,
          fundingRates,
          fundingIdx,
          maxTs,
          settleTs,
          settleCutoffTs,
          transferIdPrefix: "btfund",
          availabilityMode,
          markPrices,
          causalClosedBars: settledExecBars,
          roundStateTimelines,
          markWindowStartTs,
          processedFundingIndices,
          boundarySnapshots: fundingBoundarySnapshots,
        });
        fundingIdx = res.nextFundingIdx;
        totalNetFunding = totalNetFunding.plus(res.netFundingDelta);
        applyDelayedFundingAdjustmentsToTrades(
          completedTrades,
          roundAnalytics,
          res.settledAdjustments,
        );
      };

      const processSettlementOnSubBar = (
        execBar: BarRecord,
        execCloseTs: number,
        execAvailCutoffTs: number = execCloseTs,
      ) => {
        const currentExecBarSnapshot: SettledExecBarSnapshot = {
          tsEvent: execBar.tsEvent,
          closeTs: execCloseTs,
          open: execBar.open,
          high: execBar.high,
          low: execBar.low,
          close: execBar.close,
          effAvailTs: getEffectiveAvailableTs(execBar, availabilityMode),
        };
        recordSettledExecBar(settledExecBars, currentExecBarSnapshot);

        // Apply funding at bar open BEFORE consuming later sub-bar mark samples or execBar.close.
        applyFundingWindow(
          execBar.tsEvent,
          execBar.tsEvent,
          Math.min(execBar.tsEvent, execAvailCutoffTs),
          execBar.tsEvent,
        );

        const collectedMarks = collectBarMarkSamples({
          markPrices,
          markIdx,
          processedMarkIndices,
          barOpenTs: execBar.tsEvent,
          barCloseTs: execCloseTs,
          availCutoffTs: execAvailCutoffTs,
          simulationStartTs: request.startTs,
          availabilityMode,
        });
        markIdx = collectedMarks.nextMarkIdx;
        if (collectedMarks.lateCrossWindowSamples.length > 0 && !lateMarkWarningAdded) {
          lateMarkWarningAdded = true;
          const firstLate = collectedMarks.lateCrossWindowSamples[0]!;
          warnings.push({
            code: "PARTIAL_DERIVATIVE_COVERAGE",
            severity: "warning",
            instrumentId: request.instrumentId,
            venue: dataset.instrument.venue,
            dataKind: "mark_price",
            pluginIds: ["backtest-engine"],
            requestedStartTs: request.startTs,
            requestedEndTs: request.endTs,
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
          if (s.effectiveTs >= latestMarkPriceTs) {
            latestMarkPriceTs = s.effectiveTs;
            latestMarkPrice = s.value;
          }
        }
        const candidateSamples: Array<{
          readonly sample: ObservableMarkSample;
          readonly isLate: boolean;
        }> = [
          ...lateMarkSamples.map((sample) => ({ sample, isLate: true })),
          ...samplesToCheck.map((sample) => ({ sample, isLate: false })),
        ];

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
          for (const { sample } of candidateSamples) {
            const stateAtSample = getRoundStateAtTs(
              roundStateTimelines,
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
              brackets: spec.leverageBrackets,
              liquidationFeeRate: effLiqFeeRate,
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
              settledExecBars,
            });
            const isInterceptedByRestingStop = isLiquidationSampleInterceptedByStop({
              roundDirection: round.direction,
              liquidationPrice: liqPxAtSample,
              sample,
              barAtSample,
              stopIntervals: stopIntervalsByRound.get(round.roundId) ?? [],
            });
            if (!isInterceptedByRestingStop) {
              breachSampleTs = sample.effectiveTs;
              break;
            }
          }
          if (breachSampleTs !== null) {
            const liqTs = Math.max(execBar.tsEvent, breachSampleTs);
            const cancelledOnLiq = matcher.cancelOrdersForRound(round.roundId);
            closeProtectiveStopIntervals(
              stopIntervalsByRound,
              round.roundId,
              cancelledOnLiq,
              liqTs,
            );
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
            recordRoundStateSnapshot(roundStateTimelines, filled.round, liqTs);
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
            recordRoundStateSnapshot(roundStateTimelines, res.round, fill.tsUtc);
            if (
              !matcher
                .listOpenOrders(fill.order.roundId)
                .some((o) => o.order.orderId === fill.order.orderId)
            ) {
              closeProtectiveStopIntervalByOrderId(
                stopIntervalsByRound,
                fill.order.roundId,
                fill.order.orderId,
                fill.tsUtc,
              );
            }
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
              const cancelledProtective = matcher.cancelOrdersForRound(res.round.roundId, [
                "HARD_STOP",
                "TAKE_PROFIT",
              ]);
              closeProtectiveStopIntervals(
                stopIntervalsByRound,
                res.round.roundId,
                cancelledProtective,
                slEligibleTs,
              );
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
              recordProtectiveStopInterval(stopIntervalsByRound, slOrder, slEligibleTs);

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
                const cancelledOnClose = matcher.cancelOrdersForRound(res.round.roundId);
                closeProtectiveStopIntervals(
                  stopIntervalsByRound,
                  res.round.roundId,
                  cancelledOnClose,
                  fill.tsUtc,
                );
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
            const cancelledStops = matcher.cancelOrdersForRound(trailed.roundId, [
              "HARD_STOP",
              "TRAILING_STOP",
            ]);
            closeProtectiveStopIntervals(
              stopIntervalsByRound,
              trailed.roundId,
              cancelledStops,
              execCloseTs,
            );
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
            recordProtectiveStopInterval(stopIntervalsByRound, trOrder, execCloseTs);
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
            const cancelledOnTimeStop = matcher.cancelOrdersForRound(latestRound.roundId);
            closeProtectiveStopIntervals(
              stopIntervalsByRound,
              latestRound.roundId,
              cancelledOnTimeStop,
              execCloseTs,
            );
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
        applyFundingWindow(
          execCloseTs,
          execCloseTs,
          execAvailCutoffTs,
          execBar.tsEvent,
        );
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
      let simAvailClockTs = -Infinity;
      let lastVisiblePrimaryBar: BarRecord | undefined;

      for (let i = 0; i < allBars.length; i += 1) {
        if (options.signal?.aborted) {
          throw new BacktestCancelledError("Backtest cancelled");
        }
        const bar = allBars[i]!;
        const barEndTs = barCloseTs(bar.tsEvent, request.timeframe);
        const primaryDecisionCutoffTs = resolveStrictDecisionCutoffTs(
          barEndTs,
          earliestPrimaryAvailByEventTs.get(bar.tsEvent),
          availabilityMode,
          strictPitMaxDelayMs,
          eventClockDelayMs,
        );

        // Gather eligible 1m execution sub-bars first so decisionCutoffTs advances monotonically
        // past the latest settled sub-bar availability (H03 causal monotonicity).
        const pendingSubBars: Array<{
          readonly tsEvent: number;
          readonly closeTs: number;
          readonly settleTs: number;
        }> = [];
        let maxSubBarAvailTs = -Infinity;
        while (subBarIdx < exec1mEventTimes.length && exec1mEventTimes[subBarIdx]! < barEndTs) {
          const ebTs = exec1mEventTimes[subBarIdx]!;
          subBarIdx += 1;
          const ebClose = barCloseTs(ebTs, "1m");
          const ebEarliestAvail = earliestExec1mAvailByEventTs.get(ebTs);
          if (ebEarliestAvail === undefined) continue;
          if (
            availabilityMode === "strict_pit"
              ? ebEarliestAvail > ebClose + strictPitMaxDelayMs
              : ebEarliestAvail > barEndTs + eventClockDelayMs
          ) {
            continue;
          }
          const ebSettleTs =
            availabilityMode === "strict_pit" || eventClockDelayMs > 0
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
        if (availabilityMode === "strict_pit" && rawDecisionCutoffTs < simAvailClockTs) {
          throw new StrictPitUnverifiableError(
            `Out-of-order bar availability inversion for ${request.instrumentId} (${request.timeframe}): bar ${bar.tsEvent} decision cutoff ${rawDecisionCutoffTs} precedes monotonic simulation clock ${simAvailClockTs}`,
          );
        }
        const decisionCutoffTs = Math.max(simAvailClockTs, rawDecisionCutoffTs);

        const barAvailTs = getEffectiveAvailableTs(bar, availabilityMode);
        if (barAvailTs > maxSeenBarAvailable) {
          maxSeenBarAvailable = barAvailTs;
        }

        const shouldResolvePit =
          availabilityMode === "strict_pit" ||
          hasDelayedRevisions ||
          i === 0 ||
          (buyHoldFirstClose === null && i >= warmupBars) ||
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

        if (i === 0 && latestMarkPriceTs === -Infinity && settlementBar) {
          latestMarkPrice = settlementBar.close;
        }

        // 1. Run fine-grained 1m execution clock across this primary bar window using PIT revisions
        let processed1m = 0;
        for (const sb of pendingSubBars) {
          const sbAvailCutoffTs = Math.min(sb.settleTs, decisionCutoffTs);
          if (availabilityMode === "strict_pit" && sbAvailCutoffTs < simAvailClockTs) {
            throw new StrictPitUnverifiableError(
              `Out-of-order bar availability inversion for ${request.instrumentId} (1m): sub-bar ${sb.tsEvent} availability cutoff ${sbAvailCutoffTs} precedes monotonic simulation clock ${simAvailClockTs}`,
            );
          }
          const cappedAvailCutoffTs = Math.max(simAvailClockTs, sbAvailCutoffTs);
          simAvailClockTs = cappedAvailCutoffTs;
          const eb = exec1mPitTimeline.getVisibleBarAtEvent(sb.tsEvent, cappedAvailCutoffTs);
          if (!eb || !eb.isClosed) continue;
          processSettlementOnSubBar(eb, sb.closeTs, cappedAvailCutoffTs);
          processed1m += 1;
        }
        if (processed1m === 0 && settlementBar) {
          processSettlementOnSubBar(settlementBar, barEndTs, decisionCutoffTs);
        }
        if (decisionCutoffTs > simAvailClockTs) {
          simAvailClockTs = decisionCutoffTs;
        }

        // Record equity curve point at primary bar close
        if (i >= warmupBars && settlementBar) {
          if (buyHoldFirstClose === null) {
            buyHoldFirstClose = settlementBar.close;
          }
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
            availabilityMode,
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
        const cancelledOnEod = matcher.cancelOrdersForRound(round.roundId);
        closeProtectiveStopIntervals(
          stopIntervalsByRound,
          round.roundId,
          cancelledOnEod,
          finalEndTs,
        );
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
        buyHoldFirstClose: buyHoldFirstClose ?? ZERO_DEC,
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
    strictPitMaxDelayMs: number = STRICT_PIT_REALTIME_GRACE_MS,
  ): HistoricalRangeDataset {
    const revCutoffCeiling =
      availabilityMode === "strict_pit" ? endTs + strictPitMaxDelayMs : Number.MAX_SAFE_INTEGER;
    const inPrimary = (b: BarRecord): boolean =>
      b.tsEvent >= startTs &&
      b.tsEvent <= endTs &&
      barCloseTs(b.tsEvent, dataset.timeframe) <= endTs;
    const inExec1m = (b: BarRecord): boolean =>
      b.tsEvent >= startTs &&
      b.tsEvent <= endTs &&
      b.tsEvent + 60_000 <= endTs;
    const primaryRevsInRange =
      dataset.barRevisions !== undefined ? dataset.barRevisions.filter(inPrimary) : undefined;
    const exec1mRevsInRange =
      dataset.executionBarRevisions1m !== undefined
        ? dataset.executionBarRevisions1m.filter(inExec1m)
        : undefined;
    const barRevisions =
      primaryRevsInRange !== undefined
        ? availabilityMode === "strict_pit"
          ? primaryRevsInRange.filter(
              (b) => getEffectiveAvailableTs(b, availabilityMode) <= revCutoffCeiling,
            )
          : primaryRevsInRange
        : undefined;
    const executionBarRevisions1m =
      exec1mRevsInRange !== undefined
        ? availabilityMode === "strict_pit"
          ? exec1mRevsInRange.filter(
              (b) => getEffectiveAvailableTs(b, availabilityMode) <= revCutoffCeiling,
            )
          : exec1mRevsInRange
        : undefined;
    const bars = reconstructLatestBarsFromRevisions(
      barRevisions && barRevisions.length > 0 ? barRevisions : dataset.bars.filter(inPrimary),
      availabilityMode,
      revCutoffCeiling,
    );
    const executionBars1m = reconstructLatestBarsFromRevisions(
      executionBarRevisions1m && executionBarRevisions1m.length > 0
        ? executionBarRevisions1m
        : dataset.executionBars1m.filter(inExec1m),
      availabilityMode,
      revCutoffCeiling,
    );
    return {
      ...dataset,
      startTs,
      endTs,
      cutoffTs: availabilityMode === "strict_pit" ? revCutoffCeiling : endTs,
      bars,
      ...(barRevisions !== undefined ? { barRevisions } : {}),
      executionBars1m,
      ...(executionBarRevisions1m !== undefined ? { executionBarRevisions1m } : {}),
      fundingRates: dataset.fundingRates.filter((d) => d.tsEvent >= startTs && d.tsEvent <= endTs),
      // Keep prior markPrices (tsEvent <= endTs) so delayed funding near split start resolves mark at fr.tsEvent.
      markPrices: dataset.markPrices.filter((d) => d.tsEvent <= endTs),
      indexPrices: dataset.indexPrices.filter((d) => d.tsEvent >= startTs && d.tsEvent <= endTs),
    };
  }

  async run(requestInput: BacktestRequest, options: BacktestRunOptions = {}): Promise<BacktestReport> {
    const request = BacktestRequestSchema.parse(requestInput);
    const availabilityMode = resolveBacktestAvailabilityMode(request);
    const eventClockDelayMs = resolveEventClockDelayMs(request);
    const strictPitMaxDelayMs = resolveStrictPitMaxDelayMs(request);
    const hydratedDataset = options.preloadedRawDataset
      ? validatePreloadedRawDataset(
          options.preloadedRawDataset,
          request,
          availabilityMode,
          strictPitMaxDelayMs,
          eventClockDelayMs,
        )
      : await this.hydrateBarRevisionsIfNeeded(request, await this.loadDataset(request));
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
          const subRequest: BacktestRequest = {
            ...request,
            startTs: seg.startTs,
            endTs: seg.endTs,
            persistLedger: false,
          };
          const rawSubDataset = this.sliceDatasetWindow(
            hydratedDataset,
            seg.startTs,
            seg.endTs,
            availabilityMode,
            strictPitMaxDelayMs,
          );
          const subDataset = normalizeHistoricalBackfillDataset(rawSubDataset, subRequest);
          const subRep = await this.runCoreSimulation(
            subRequest,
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
          const subRequest: BacktestRequest = {
            ...request,
            startTs: testStartTs,
            endTs: testEndTs,
            persistLedger: false,
          };
          const rawSubDataset = this.sliceDatasetWindow(
            hydratedDataset,
            testStartTs,
            testEndTs,
            availabilityMode,
            strictPitMaxDelayMs,
          );
          const subDataset = normalizeHistoricalBackfillDataset(rawSubDataset, subRequest);
          const subRep = await this.runCoreSimulation(
            subRequest,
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
