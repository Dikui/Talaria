import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  BacktestRequestSchema,
  NOOP_HEALTH_READER,
  TimeframeSchema,
  assertDecimalStr,
  isFundingSettlementRecord,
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
import { PitBarTimeline } from "./pit-timeline.js";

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

function normalizeHistoricalBackfillDataset(
  dataset: HistoricalRangeDataset,
  request: BacktestRequest,
): HistoricalRangeDataset {
  const tf = request.timeframe;
  const sourceRevs =
    dataset.barRevisions && dataset.barRevisions.length > 0
      ? dataset.barRevisions
      : dataset.bars;
  const revCountByEventTs = new Map<number, number>();
  for (const b of sourceRevs) {
    revCountByEventTs.set(b.tsEvent, (revCountByEventTs.get(b.tsEvent) ?? 0) + 1);
  }
  const normalizeBar = (b: BarRecord): BarRecord => {
    const closeTs = barCloseTs(b.tsEvent, tf);
    if (
      (b.revision ?? 1) <= 1 &&
      (revCountByEventTs.get(b.tsEvent) ?? 1) === 1 &&
      b.tsAvailable > closeTs
    ) {
      return { ...b, tsAvailable: closeTs };
    }
    return b;
  };
  const inPrimaryRange = (b: BarRecord): boolean =>
    b.tsEvent >= request.startTs &&
    b.tsEvent <= request.endTs &&
    barCloseTs(b.tsEvent, tf) <= request.endTs;

  const bars = dataset.bars.filter(inPrimaryRange).map(normalizeBar);
  const barRevisions =
    dataset.barRevisions !== undefined
      ? dataset.barRevisions.filter(inPrimaryRange).map(normalizeBar)
      : undefined;
  const executionBars1m = dataset.executionBars1m
    .filter(
      (eb) =>
        eb.tsEvent >= request.startTs &&
        eb.tsEvent <= request.endTs &&
        barCloseTs(eb.tsEvent, "1m") <= request.endTs,
    )
    .map((eb) => {
      const closeTs = barCloseTs(eb.tsEvent, "1m");
      if ((eb.revision ?? 1) <= 1 && eb.tsAvailable > closeTs) {
        return { ...eb, tsAvailable: closeTs };
      }
      return eb;
    });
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

/**
 * Advances through funding rate records up to `maxTs`, skipping non-settlement
 * (predicted/live) quotes and settling each round idempotently per settlement timestamp.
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
    onRecordSeen,
  } = params;
  let idx = params.fundingIdx;
  let netFundingDelta = dec("0");

  while (idx < fundingRates.length && fundingRates[idx]!.tsEvent <= maxTs) {
    const fr = fundingRates[idx]!;
    idx += 1;
    onRecordSeen?.(fr);
    if (!isFundingSettlementRecord(fr)) {
      continue;
    }
    for (const round of ledger.listRounds({
      subAccountId: subAccount.subAccountId,
      activeOnly: true,
    })) {
      if (dec(round.currentQty).lte("0")) continue;
      if ((round.firstFillTs ?? round.openedTs) > fr.tsEvent) continue;
      const transferId = `${transferIdPrefix}-${round.roundId}-${fr.tsEvent}`;
      if (ledger.getTransfer(transferId)) continue;
      const notional = dec(round.currentQty).times(dec(latestMarkPrice));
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

  return { nextFundingIdx: idx, netFundingDelta };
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
    if (this.dataFoundation.queryHistoricalRange) {
      return this.dataFoundation.queryHistoricalRange({
        instrumentId: request.instrumentId,
        timeframe: request.timeframe,
        startTs: request.startTs,
        endTs: request.endTs,
        cutoffTs: Number.MAX_SAFE_INTEGER,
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
      cutoffTs: request.endTs,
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
            cutoffTs: request.endTs,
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
      cutoffTs: request.endTs,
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
    const hasDelayed = dataset.bars.some(
      (b) => b.tsAvailable > barCloseTs(b.tsEvent, request.timeframe),
    );
    if (!hasDelayed) {
      return dataset;
    }

    const revByKey = new Map<string, BarRecord>();
    const addBar = (b: BarRecord) => {
      const key = `${b.tsEvent}:${b.tsAvailable}:${b.revision ?? 1}`;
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
      if (bar.tsAvailable > maxSeenAvailable) {
        maxSeenAvailable = bar.tsAvailable;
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
          pb.tsAvailable <= decisionCutoffTs &&
          pb.tsEvent >= request.startTs &&
          pb.tsEvent <= bar.tsEvent
        ) {
          addBar(pb);
        }
      }
    }

    const barRevisions = Array.from(revByKey.values()).sort(
      (a, b) =>
        a.tsAvailable - b.tsAvailable ||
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
          for (let i = evalStart; i < bars.length; i += step) {
            const bar = bars[i]!;
            const slice1x = bars.slice(Math.max(0, i - baseWarmup), i + 1);
            const slice2x = bars.slice(Math.max(0, i - baseWarmup * 2), i + 1);
            const out1 = plugin.compute(
              createPluginReadonlyContext({
                instrument,
                timeframe: request.timeframe,
                cutoffTs: bar.tsAvailable,
                bars: slice1x,
                derivatives: [],
              }),
              params,
            );
            const out2 = plugin.compute(
              createPluginReadonlyContext({
                instrument,
                timeframe: request.timeframe,
                cutoffTs: bar.tsAvailable,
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
      let latestMarkPrice = allBars[0]!.close;
      let latestMarkSample: DecimalStr | null = null;
      let latestMarkTs: number | null = null;
      let latestMarkIsKline = false;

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

      const applyFundingWindow = (maxTs: number, settleTs: number) => {
        const res = applyFundingSettlementWindow({
          ledger,
          subAccount,
          fundingRates,
          fundingIdx,
          maxTs,
          settleTs,
          latestMarkPrice,
          transferIdPrefix: "btfund",
        });
        fundingIdx = res.nextFundingIdx;
        totalNetFunding = totalNetFunding.plus(res.netFundingDelta);
      };

      const processSettlementOnSubBar = (execBar: BarRecord, execCloseTs: number) => {
        while (markIdx < markPrices.length) {
          const timing = resolveMarkSampleTiming(markPrices[markIdx]!);
          if (timing.effectiveTs > execCloseTs) break;
          latestMarkSample = markPrices[markIdx]!.value;
          latestMarkTs = timing.effectiveTs;
          latestMarkIsKline = timing.isKline;
          markIdx += 1;
        }
        latestMarkPrice =
          latestMarkSample !== null &&
          latestMarkTs !== null &&
          (latestMarkIsKline ? latestMarkTs > execBar.tsEvent : latestMarkTs >= execBar.tsEvent)
            ? latestMarkSample
            : execBar.close;
        // Apply any funding event up to bar open BEFORE new entries fill in this sub-bar
        applyFundingWindow(execBar.tsEvent, execBar.tsEvent);

        // Track MFE/MAE & check Mark Price tiered liquidation BEFORE matching bar exits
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
          const isInterceptedByRestingStop = matcher.listOpenOrders(round.roundId).some((item) => {
            if (
              (item.order.purpose !== "HARD_STOP" && item.order.purpose !== "TRAILING_STOP") ||
              item.order.type !== "STOP_MARKET" ||
              !item.order.stopPrice ||
              execCloseTs < item.eligibleTs
            ) {
              return false;
            }
            const stopPx = dec(item.order.stopPrice);
            const liqDec = dec(liqPx);
            return round.direction === "long"
              ? stopPx.gt(liqDec) && dec(execBar.open).gt(liqDec) && dec(execBar.low).lte(stopPx)
              : stopPx.lt(liqDec) && dec(execBar.open).lt(liqDec) && dec(execBar.high).gte(stopPx);
          });
          if (
            shouldTriggerIsolatedLiquidation({
              direction: round.direction,
              markPrice: latestMarkPrice,
              liquidationPrice: liqPx,
            }) &&
            !isInterceptedByRestingStop
          ) {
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
              createdTs: execCloseTs,
              updatedTs: execCloseTs,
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
              tsUtc: execCloseTs,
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
                ts: execCloseTs,
                price: liqPx,
                qty: round.currentQty,
                reason: "LIQUIDATION",
              });
              totalGrossTheo = totalGrossTheo.plus(sliceGrossTheo);
              recordClosedRoundTrade(filled.round, meta, execCloseTs);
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
          const postEntry = matcher.processExecutionBar({
            bar: { ...execBar, open: entryFills[entryFills.length - 1]!.fillPrice },
            barCloseTs: execCloseTs,
            instrument: dataset.instrument,
            markPrice: execBar.close,
          });
          if (postEntry.fills.length > 0) {
            applyBacktestFills(postEntry.fills);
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
              const retracedThroughTrail =
                trailed.direction === "long"
                  ? dec(execBar.close).lte(dec(trailed.stopLossPrice))
                  : dec(execBar.close).gte(dec(trailed.stopLossPrice));
              if (retracedThroughTrail) {
                const postTrail = matcher.processExecutionBar({
                  bar:
                    trailed.direction === "long"
                      ? { ...execBar, open: execBar.high, high: execBar.high, low: execBar.close }
                      : { ...execBar, open: execBar.low, low: execBar.low, high: execBar.close },
                  barCloseTs: execCloseTs,
                  instrument: dataset.instrument,
                  markPrice: execBar.close,
                });
                if (postTrail.fills.length > 0) {
                  applyBacktestFills(postTrail.fills);
                }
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
        applyFundingWindow(execCloseTs, execCloseTs);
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
      const pitTimeline = new PitBarTimeline(allBars, dataset.barRevisions);
      const hasDelayedRevisions = pitTimeline.hasDelayedRevisions(request.timeframe);
      let maxSeenBarAvailable = 0;

      for (let i = 0; i < allBars.length; i += 1) {
        if (options.signal?.aborted) {
          throw new BacktestCancelledError("Backtest cancelled");
        }
        const bar = allBars[i]!;
        const barEndTs = barCloseTs(bar.tsEvent, request.timeframe);
        const decisionCutoffTs = barEndTs;
        if (bar.tsAvailable > maxSeenBarAvailable) {
          maxSeenBarAvailable = bar.tsAvailable;
        }

        const shouldResolvePit =
          (i >= warmupBars && i < allBars.length - 1) ||
          (i < allBars.length - 1 && (hasDelayedRevisions || maxSeenBarAvailable > decisionCutoffTs));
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
                  b.tsAvailable <= decisionCutoffTs &&
                  b.tsEvent >= request.startTs &&
                  b.tsEvent <= bar.tsEvent,
              )
              .slice()
              .sort((a, b) => a.tsEvent - b.tsEvent);
          } else {
            visibleBars = allBars.slice(0, i + 1).filter((b) => b.tsAvailable <= decisionCutoffTs);
          }
        }
        const lastVisibleBar =
          visibleBars.length > 0 ? visibleBars[visibleBars.length - 1] : undefined;
        const decisionBar =
          lastVisibleBar &&
          lastVisibleBar.tsEvent === bar.tsEvent &&
          lastVisibleBar.isClosed &&
          lastVisibleBar.tsAvailable <= decisionCutoffTs
            ? lastVisibleBar
            : undefined;
        const settlementBar = decisionBar ?? bar;

        // 1. Run fine-grained 1m execution clock across this primary bar window
        let processed1m = 0;
        while (subBarIdx < execBars1m.length && execBars1m[subBarIdx]!.tsEvent < barEndTs) {
          const eb = execBars1m[subBarIdx]!;
          subBarIdx += 1;
          if (eb.tsAvailable > barEndTs) {
            continue;
          }
          const ebClose = barCloseTs(eb.tsEvent, "1m");
          processSettlementOnSubBar(eb, ebClose);
          processed1m += 1;
        }
        if (processed1m === 0) {
          processSettlementOnSubBar(settlementBar, barEndTs);
        }

        // Record equity curve point at primary bar close
        if (i >= warmupBars) {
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

              // Dual Latency Wall: order cannot execute inside this bar, only at barEndTs + orderLatencyMs!
              matcher.submitOrder({
                order: entryOrder,
                eligibleTs: Math.max(decisionCutoffTs, decisionBar.tsAvailable) + orderLatencyMs,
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
      const finalBar = allBars[allBars.length - 1]!;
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
      };
    } finally {
      ledger.close();
    }
  }

  private sliceDatasetWindow(
    dataset: HistoricalRangeDataset,
    startTs: number,
    endTs: number,
  ): HistoricalRangeDataset {
    return {
      ...dataset,
      startTs,
      endTs,
      cutoffTs: endTs,
      bars: dataset.bars.filter((b) => b.tsEvent >= startTs && b.tsEvent <= endTs),
      ...(dataset.barRevisions !== undefined
        ? {
            barRevisions: dataset.barRevisions.filter(
              (b) => b.tsEvent >= startTs && b.tsEvent <= endTs && b.tsAvailable <= endTs,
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
          const subDataset = this.sliceDatasetWindow(dataset, seg.startTs, seg.endTs);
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
          const subDataset = this.sliceDatasetWindow(dataset, testStartTs, testEndTs);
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
