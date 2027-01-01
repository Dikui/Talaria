/**
 * Regression tests for deterministic synthetic noise generation and null/placebo benchmarking.
 * Ensures causal signal plugins & indicator conditions exhibit no synthetic edge on zero-drift
 * noise or bar-permuted series, while confirming the benchmark catches look-ahead bugs.
 * Scale: medium | Kind: spec
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PluginRegistry } from "@talaria/core";
import { barCloseTs } from "@talaria/data-foundation";
import type { PluginManifest, PluginReadonlyContext, TalariaPlugin } from "@talaria/plugin-sdk";
import {
  assertDecimalStr,
  cmpDec,
  type BarRecord,
  type IndicatorAlertCondition,
} from "@talaria/types";
import {
  aggregateSyntheticBars,
  createSeededPrng,
  generateRandomWalkBars,
  permuteBars,
  runSyntheticNoiseBenchmark,
  type SyntheticNoiseBenchmarkReport,
} from "../src/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGINS_DIR = path.resolve(HERE, "../../../plugins");

function assertValidOhlcGeometry(bars: readonly BarRecord[]): void {
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i]!;
    expect(bar.isClosed).toBe(true);
    expect(bar.tsAvailable).toBe(barCloseTs(bar.tsEvent, bar.timeframe));
    expect(cmpDec(bar.low, assertDecimalStr("0"))).toBeGreaterThan(0);
    expect(cmpDec(bar.low, bar.open)).toBeLessThanOrEqual(0);
    expect(cmpDec(bar.low, bar.close)).toBeLessThanOrEqual(0);
    expect(cmpDec(bar.high, bar.open)).toBeGreaterThanOrEqual(0);
    expect(cmpDec(bar.high, bar.close)).toBeGreaterThanOrEqual(0);
    expect(cmpDec(bar.volume, assertDecimalStr("0"))).toBeGreaterThan(0);
    if (bar.takerBuyVolume !== undefined) {
      expect(cmpDec(bar.takerBuyVolume, assertDecimalStr("0"))).toBeGreaterThanOrEqual(0);
      expect(cmpDec(bar.takerBuyVolume, bar.volume)).toBeLessThanOrEqual(0);
    }
    if (i > 0) {
      expect(bar.tsEvent).toBeGreaterThan(bars[i - 1]!.tsEvent);
    }
  }
}

function buildTrendingHeavyTailSourceBars(barCount: number): BarRecord[] {
  const rng = createSeededPrng(999);
  const bars: BarRecord[] = [];
  let prevClose = 10_000;
  let tsEvent = 1_700_006_400_000;
  for (let i = 0; i < barCount; i += 1) {
    const shock = i % 29 === 0 ? 0.025 : i % 31 === 0 ? -0.022 : 0;
    const drift = 0.0012;
    const ret = drift + rng.nextGaussian() * 0.007 + shock;
    const open = prevClose;
    const close = Math.max(1, Math.round(open * Math.exp(ret) * 100) / 100);
    const top = Math.max(open, close);
    const bot = Math.min(open, close);
    const high = Math.round(top * Math.exp(Math.abs(rng.nextGaussian()) * 0.004) * 100) / 100;
    const low = Math.max(0.01, Math.round(bot * Math.exp(-Math.abs(rng.nextGaussian()) * 0.004) * 100) / 100);
    const tsAvailable = barCloseTs(tsEvent, "15m");
    bars.push({
      instrumentId: "SYNTHETIC:HEAVY-TAIL-PERP",
      timeframe: "15m",
      tsEvent,
      tsAvailable,
      open: assertDecimalStr(open.toFixed(2)),
      high: assertDecimalStr(Math.max(top, high).toFixed(2)),
      low: assertDecimalStr(Math.min(bot, low).toFixed(2)),
      close: assertDecimalStr(close.toFixed(2)),
      volume: assertDecimalStr((400 + (i % 150)).toFixed(3)),
      takerBuyVolume: assertDecimalStr((200 + (i % 75)).toFixed(3)),
      isClosed: true,
    });
    prevClose = close;
    tsEvent = tsAvailable;
  }
  return bars;
}

function analyzeTrendAndFibReport(
  report: SyntheticNoiseBenchmarkReport,
  trialBarsList: readonly (readonly BarRecord[])[],
): {
  readonly signalCount: number;
  readonly signalBullishCount: number;
  readonly signalBearishCount: number;
  readonly signalEvaluatedCount: number;
  readonly signalWinRate: number;
  readonly signalMeanReturnPct: number;
  readonly signalMeanMfePct: number;
  readonly signalMeanMaePct: number;
  readonly signalMfeMinusMaePct: number;
  readonly structureCount: number;
  readonly structureTouchedCount: number;
  readonly structureBouncedCount: number;
  readonly structureBrokenCount: number;
} {
  let signalCount = 0;
  let signalBullishCount = 0;
  let signalBearishCount = 0;
  let signalEvaluatedCount = 0;
  let signalWins = 0;
  let sumReturnPct = 0;
  let sumMfePct = 0;
  let sumMaePct = 0;
  let structureCount = 0;
  let structureTouchedCount = 0;
  let structureBouncedCount = 0;
  let structureBrokenCount = 0;

  for (let tIdx = 0; tIdx < report.trials.length; tIdx += 1) {
    const trial = report.trials[tIdx]!;
    const bars = trialBarsList[tIdx]!;
    const barIndexByTs = new Map<number, number>();
    for (let i = 0; i < bars.length; i += 1) {
      barIndexByTs.set(bars[i]!.tsEvent, i);
    }

    for (const hit of trial.report.hits) {
      if (hit.hitKind === "structure") {
        structureCount += 1;
        if (hit.touched) structureTouchedCount += 1;
        if (hit.bounced) structureBouncedCount += 1;
        if (hit.broken) structureBrokenCount += 1;
        continue;
      }
      if (hit.hitKind !== "signal") {
        continue;
      }

      signalCount += 1;
      if (hit.direction === "bullish") {
        signalBullishCount += 1;
      } else if (hit.direction === "bearish") {
        signalBearishCount += 1;
      } else {
        continue;
      }
      if (hit.evaluatedForwardBars <= 0) {
        continue;
      }

      const pos = barIndexByTs.get(hit.touchTs ?? hit.activationTs);
      if (pos === undefined) {
        continue;
      }
      const horizonBar = bars[Math.min(bars.length - 1, pos + hit.evaluatedForwardBars)];
      if (!horizonBar) {
        continue;
      }
      const ref = Number(hit.referencePrice);
      const close = Number(horizonBar.close);
      if (!Number.isFinite(ref) || ref <= 0 || !Number.isFinite(close)) {
        continue;
      }
      const retPct =
        hit.direction === "bullish" ? ((close - ref) / ref) * 100 : ((ref - close) / ref) * 100;
      const mfe = Number(hit.mfePct);
      const mae = Number(hit.maePct);
      if (!Number.isFinite(retPct) || !Number.isFinite(mfe) || !Number.isFinite(mae)) {
        continue;
      }

      signalEvaluatedCount += 1;
      if (retPct > 0) {
        signalWins += 1;
      }
      sumReturnPct += retPct;
      sumMfePct += mfe;
      sumMaePct += mae;
    }
  }

  const signalWinRate = signalEvaluatedCount > 0 ? signalWins / signalEvaluatedCount : 0;
  const signalMeanReturnPct = signalEvaluatedCount > 0 ? sumReturnPct / signalEvaluatedCount : 0;
  const signalMeanMfePct = signalEvaluatedCount > 0 ? sumMfePct / signalEvaluatedCount : 0;
  const signalMeanMaePct = signalEvaluatedCount > 0 ? sumMaePct / signalEvaluatedCount : 0;
  const signalMfeMinusMaePct = signalMeanMfePct - signalMeanMaePct;

  return {
    signalCount,
    signalBullishCount,
    signalBearishCount,
    signalEvaluatedCount,
    signalWinRate,
    signalMeanReturnPct,
    signalMeanMfePct,
    signalMeanMaePct,
    signalMfeMinusMaePct,
    structureCount,
    structureTouchedCount,
    structureBouncedCount,
    structureBrokenCount,
  };
}

describe("Synthetic Noise Generator & Null Benchmark", () => {
  it("enforces determinism, OHLC invariants, antithetic symmetry, bar permutation, and HTF aggregation", () => {
    const a1 = generateRandomWalkBars({ seed: 42, barCount: 80, timeframe: "15m" });
    const a2 = generateRandomWalkBars({ seed: 42, barCount: 80, timeframe: "15m" });
    const b1 = generateRandomWalkBars({ seed: 43, barCount: 80, timeframe: "15m" });

    expect(a1).toEqual(a2);
    expect(b1[10]!.close).not.toBe(a1[10]!.close);
    assertValidOhlcGeometry(a1);
    assertValidOhlcGeometry(b1);

    const mirror = generateRandomWalkBars({
      seed: 42,
      barCount: 80,
      timeframe: "15m",
      invertReturns: true,
    });
    assertValidOhlcGeometry(mirror);
    expect(mirror[0]!.open).toBe(a1[0]!.open);

    // Antithetic bar-0 return & log-return over the full path cancel closely around 0.
    const logRetA = Math.log(Number(a1[a1.length - 1]!.close) / Number(a1[0]!.open));
    const logRetMirror = Math.log(Number(mirror[mirror.length - 1]!.close) / Number(mirror[0]!.open));
    expect(Math.abs(logRetA + logRetMirror)).toBeLessThan(0.01);

    const permuted = permuteBars(a1, { seed: 777 });
    expect(permuted.length).toBe(a1.length);
    assertValidOhlcGeometry(permuted);
    expect(permuted[0]!.close).toBe(a1[0]!.close);
    for (let i = 0; i < a1.length; i += 1) {
      expect(permuted[i]!.tsEvent).toBe(a1[i]!.tsEvent);
      expect(permuted[i]!.tsAvailable).toBe(a1[i]!.tsAvailable);
    }
    const differs = permuted.some((bar, idx) => bar.close !== a1[idx]!.close);
    expect(differs).toBe(true);

    // Aggregate 15m bars into complete 1h buckets (starting from UTC midnight aligned barCount=80 -> 20 x 1h bars).
    const startMidnight = 1_700_006_400_000;
    const bars15m = generateRandomWalkBars({
      seed: 99,
      barCount: 80,
      timeframe: "15m",
      startTs: startMidnight,
    });
    const bars1h = aggregateSyntheticBars(bars15m, "1h");
    expect(bars1h.length).toBe(20);
    for (let hIdx = 0; hIdx < bars1h.length; hIdx += 1) {
      const hBar = bars1h[hIdx]!;
      const slice = bars15m.slice(hIdx * 4, hIdx * 4 + 4);
      expect(hBar.timeframe).toBe("1h");
      expect(hBar.tsEvent).toBe(slice[0]!.tsEvent);
      expect(hBar.tsAvailable).toBe(slice[3]!.tsAvailable);
      expect(hBar.open).toBe(slice[0]!.open);
      expect(hBar.close).toBe(slice[3]!.close);
      expect(hBar.isClosed).toBe(true);
    }
  });

  it("produces symmetric null performance for classic EMA(9)/EMA(21) crossover conditions across antithetic pairs", async () => {
    const emaCrossAbove: IndicatorAlertCondition = {
      kind: "indicator_condition",
      lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 9 } },
      op: "cross_above",
      rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 21 } },
      evaluationMode: "on_bar_close",
    };
    const emaCrossBelow: IndicatorAlertCondition = {
      kind: "indicator_condition",
      lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 9 } },
      op: "cross_below",
      rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 21 } },
      evaluationMode: "on_bar_close",
    };

    const report = await runSyntheticNoiseBenchmark({
      mode: "random_walk",
      seeds: [101, 202, 303, 404, 505, 606],
      antithetic: true,
      barCount: 360,
      warmupBars: 60,
      horizonBars: 8,
      indicatorConditions: [emaCrossAbove, emaCrossBelow],
    });

    expect(report.trialCount).toBe(12);
    expect(report.directionalEvaluatedCount).toBeGreaterThanOrEqual(40);
    expect(report.bullishCount).toBeGreaterThan(0);
    expect(report.bearishCount).toBeGreaterThan(0);

    const winRate = Number(report.directionalWinRate);
    const meanRet = Number(report.meanDirectionalReturnPct);
    const mfeMinusMae = Number(report.directionalMfeMinusMaePct);

    expect(Number.isFinite(winRate)).toBe(true);
    expect(Number.isFinite(meanRet)).toBe(true);
    expect(Number.isFinite(mfeMinusMae)).toBe(true);
    expect(winRate).toBeGreaterThanOrEqual(0.35);
    expect(winRate).toBeLessThanOrEqual(0.65);
    expect(Math.abs(meanRet)).toBeLessThanOrEqual(0.45);
    expect(Math.abs(mfeMinusMae)).toBeLessThanOrEqual(0.45);
  });

  it("shows no fake edge or hit-count explosion across causal close-priced signal emitters on random walks", { timeout: 30_000 }, async () => {
    const registry = new PluginRegistry({
      pluginsDir: PLUGINS_DIR,
      includeClassic: false,
    });
    await registry.reload();

    const causalManifest: PluginManifest = {
      id: "signal.test-causal-momentum",
      version: "0.1.0",
      kind: "signal",
      displayName: "Causal Two-Bar Momentum",
      description: "Test-only causal negative-control signal emitted at bar close.",
      paramsSchema: {},
      signalsSchema: {
        momentum_long: {
          label: "Momentum Long",
          direction: "bullish",
        },
        momentum_short: {
          label: "Momentum Short",
          direction: "bearish",
        },
      },
      dataRequirements: {},
    };
    const causalSignalPlugin: TalariaPlugin<Record<string, unknown>> = {
      manifest: causalManifest,
      compute(ctx: PluginReadonlyContext) {
        const len = ctx.bars.length;
        if (len < 2) {
          return { signals: [] };
        }
        const prevBar = ctx.bars[len - 2]!;
        const lastBar = ctx.bars[len - 1]!;
        const prevDelta = cmpDec(prevBar.close, prevBar.open);
        const lastDelta = cmpDec(lastBar.close, lastBar.open);
        if (prevDelta > 0 && lastDelta > 0) {
          return {
            signals: [
              {
                signalName: "momentum_long",
                tsEvent: lastBar.tsEvent,
                price: lastBar.close,
                direction: "bullish",
              },
            ],
          };
        }
        if (prevDelta < 0 && lastDelta < 0) {
          return {
            signals: [
              {
                signalName: "momentum_short",
                tsEvent: lastBar.tsEvent,
                price: lastBar.close,
                direction: "bearish",
              },
            ],
          };
        }
        return { signals: [] };
      },
    };
    registry.registerPlugin(causalSignalPlugin, "BUILTIN");

    const report = await runSyntheticNoiseBenchmark({
      mode: "random_walk",
      seeds: [11, 22, 33],
      antithetic: true,
      barCount: 180,
      warmupBars: 35,
      horizonBars: 8,
      registry,
      includeClassicIndicators: false,
      pluginIds: [
        "signal.test-causal-momentum",
        "structure.bos-choch",
        "indicator.market-regime",
      ],
    });

    expect(report.trialCount).toBe(6);
    expect(report.directionalEvaluatedCount).toBeGreaterThanOrEqual(30);
    // Sanity cap against repainting/duplicate-emission explosion (<< 2 hits per bar across 6 trials)
    expect(report.overallSummary.totalEvents).toBeLessThan(report.totalBarsScanned * 2);

    const winRate = Number(report.directionalWinRate);
    const meanRet = Number(report.meanDirectionalReturnPct);
    const mfeMinusMae = Number(report.directionalMfeMinusMaePct);

    expect(Number.isFinite(winRate)).toBe(true);
    expect(Number.isFinite(meanRet)).toBe(true);
    expect(Number.isFinite(mfeMinusMae)).toBe(true);
    expect(winRate).toBeGreaterThanOrEqual(0.35);
    expect(winRate).toBeLessThanOrEqual(0.65);
    expect(Math.abs(meanRet)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(mfeMinusMae)).toBeLessThanOrEqual(0.5);
  });

  it("destroys drift edge when permuting trending heavy-tail bars", async () => {
    const sourceBars = buildTrendingHeavyTailSourceBars(320);
    const emaCrossAbove: IndicatorAlertCondition = {
      kind: "indicator_condition",
      lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 9 } },
      op: "cross_above",
      rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 21 } },
      evaluationMode: "on_bar_close",
    };
    const emaCrossBelow: IndicatorAlertCondition = {
      kind: "indicator_condition",
      lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 9 } },
      op: "cross_below",
      rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 21 } },
      evaluationMode: "on_bar_close",
    };

    const report = await runSyntheticNoiseBenchmark({
      mode: "permutation",
      sourceBars,
      seeds: [1, 2, 3, 4, 5],
      warmupBars: 60,
      horizonBars: 8,
      indicatorConditions: [emaCrossAbove, emaCrossBelow],
    });

    expect(report.trialCount).toBe(5);
    expect(report.directionalEvaluatedCount).toBeGreaterThanOrEqual(20);

    const winRate = Number(report.directionalWinRate);
    const meanRet = Number(report.meanDirectionalReturnPct);
    expect(winRate).toBeGreaterThanOrEqual(0.3);
    expect(winRate).toBeLessThanOrEqual(0.7);
    expect(Math.abs(meanRet)).toBeLessThanOrEqual(0.6);
  });

  it("detects a positive-control look-ahead leaky plugin via anomalous directional win rate and return", async () => {
    const leakyManifest: PluginManifest = {
      id: "signal.test-lookahead-canary",
      version: "0.1.0",
      kind: "signal",
      displayName: "Lookahead Canary",
      description: "Test-only canary peeking 3 bars ahead.",
      paramsSchema: {},
      signalsSchema: {
        leaky_long: {
          label: "Leaky Long",
          direction: "bullish",
        },
        leaky_short: {
          label: "Leaky Short",
          direction: "bearish",
        },
      },
      dataRequirements: {},
    };

    const report = await runSyntheticNoiseBenchmark({
      mode: "random_walk",
      seeds: [7, 8, 9],
      antithetic: true,
      barCount: 160,
      warmupBars: 20,
      horizonBars: 5,
      includeClassicIndicators: false,
      pluginIds: [leakyManifest.id],
      registryFactory: (allTrialBars) => {
        const idxByTs = new Map<number, number>();
        for (let i = 0; i < allTrialBars.length; i += 1) {
          idxByTs.set(allTrialBars[i]!.tsEvent, i);
        }
        const leakyPlugin: TalariaPlugin<Record<string, unknown>> = {
          manifest: leakyManifest,
          compute(ctx: PluginReadonlyContext) {
            const lastBar = ctx.bars[ctx.bars.length - 1];
            if (!lastBar) {
              return { signals: [] };
            }
            const idx = idxByTs.get(lastBar.tsEvent);
            if (idx === undefined || idx + 3 >= allTrialBars.length) {
              return { signals: [] };
            }
            const futureClose = Number(allTrialBars[idx + 3]!.close);
            const currClose = Number(lastBar.close);
            const direction = futureClose >= currClose ? "bullish" : "bearish";
            return {
              signals: [
                {
                  signalName: direction === "bullish" ? "leaky_long" : "leaky_short",
                  tsEvent: lastBar.tsEvent,
                  price: lastBar.close,
                  direction,
                },
              ],
            };
          },
        };
        const reg = new PluginRegistry({ includeClassic: false });
        reg.registerPlugin(leakyPlugin, "BUILTIN");
        return reg;
      },
    });

    expect(report.trialCount).toBe(6);
    expect(report.directionalEvaluatedCount).toBeGreaterThanOrEqual(100);
    expect(Number(report.directionalWinRate)).toBeGreaterThan(0.7);
    expect(Number(report.meanDirectionalReturnPct)).toBeGreaterThan(0.4);
    expect(Number(report.directionalMfeMinusMaePct)).toBeGreaterThan(0.3);
  });

  it("benchmarks structure.auto-trendlines (pivot_clustered vs rolling_envelope) on random-walk antithetic pairs", { timeout: 30_000 }, async () => {
    const registry = new PluginRegistry({
      pluginsDir: PLUGINS_DIR,
      includeClassic: false,
    });
    await registry.reload();

    const tlPivotReport = await runSyntheticNoiseBenchmark({
      mode: "random_walk",
      seeds: [101, 202],
      antithetic: true,
      barCount: 150,
      warmupBars: 35,
      horizonBars: 8,
      registry,
      includeClassicIndicators: false,
      pluginIds: ["structure.auto-trendlines"],
      pluginParams: {
        "structure.auto-trendlines": {
          engine: "pivot_clustered",
          swingLeft: 3,
          swingRight: 3,
          islandAtrMult: "3",
        },
      },
    });

    const tlEnvelopeReport = await runSyntheticNoiseBenchmark({
      mode: "random_walk",
      seeds: [101, 202],
      antithetic: true,
      barCount: 150,
      warmupBars: 35,
      horizonBars: 8,
      registry,
      includeClassicIndicators: false,
      pluginIds: ["structure.auto-trendlines"],
      pluginParams: {
        "structure.auto-trendlines": {
          engine: "rolling_envelope",
          envelopeLookbackBars: 24,
        },
      },
    });

    for (const rep of [tlPivotReport, tlEnvelopeReport]) {
      expect(rep.trialCount).toBe(4);
      const trialBars = rep.trials.map((t) =>
        generateRandomWalkBars({
          seed: t.seed,
          invertReturns: t.invertReturns,
          barCount: 150,
          timeframe: "15m",
        }),
      );
      const stats = analyzeTrendAndFibReport(rep, trialBars);

      expect(stats.structureCount).toBeGreaterThan(0);
      expect(stats.signalCount).toBeLessThan(rep.totalBarsScanned);
      expect(stats.structureCount).toBeLessThan(rep.totalBarsScanned * 4);
      expect(Number.isFinite(stats.signalWinRate)).toBe(true);
      expect(Number.isFinite(stats.signalMeanReturnPct)).toBe(true);
      expect(Number.isFinite(stats.signalMfeMinusMaePct)).toBe(true);
      // Verify finite structure reaction metrics under synthetic noise
      expect(Number.isFinite(Number(rep.overallSummary.meanMfePct))).toBe(true);
      expect(Number.isFinite(Number(rep.overallSummary.meanMaePct))).toBe(true);

      // Signal-only null symmetry (separated from untouched structure lines evaluated against linePrice != close)
      if (stats.signalEvaluatedCount >= 20) {
        expect(stats.signalWinRate).toBeGreaterThanOrEqual(0.3);
        expect(stats.signalWinRate).toBeLessThanOrEqual(0.7);
        expect(Math.abs(stats.signalMeanReturnPct)).toBeLessThanOrEqual(0.6);
        expect(Math.abs(stats.signalMfeMinusMaePct)).toBeLessThanOrEqual(0.6);
      }
    }
  });

  it("validates structure.auto-trendlines engine='both' parameter sensitivity and signal null symmetry on random walks", { timeout: 45_000 }, async () => {
    const registry = new PluginRegistry({
      pluginsDir: PLUGINS_DIR,
      includeClassic: false,
    });
    await registry.reload();

    const tlBothStrictReport = await runSyntheticNoiseBenchmark({
      mode: "random_walk",
      seeds: [101, 202],
      antithetic: true,
      barCount: 150,
      warmupBars: 35,
      horizonBars: 8,
      registry,
      includeClassicIndicators: false,
      pluginIds: ["structure.auto-trendlines"],
      pluginParams: {
        "structure.auto-trendlines": {
          engine: "both",
          swingLeft: 3,
          swingRight: 3,
          maxTrendlines: 3,
          enableChannels: false,
          envelopeLookbackBars: 24,
        },
      },
    });

    const tlBothLooseReport = await runSyntheticNoiseBenchmark({
      mode: "random_walk",
      seeds: [101, 202],
      antithetic: true,
      barCount: 150,
      warmupBars: 35,
      horizonBars: 8,
      registry,
      includeClassicIndicators: false,
      pluginIds: ["structure.auto-trendlines"],
      pluginParams: {
        "structure.auto-trendlines": {
          engine: "both",
          swingLeft: 2,
          swingRight: 2,
          maxTrendlines: 6,
          enableChannels: true,
          envelopeLookbackBars: 20,
        },
      },
    });

    for (const rep of [tlBothStrictReport, tlBothLooseReport]) {
      expect(rep.trialCount).toBe(4);
      const trialBars = rep.trials.map((t) =>
        generateRandomWalkBars({
          seed: t.seed,
          invertReturns: t.invertReturns,
          barCount: 150,
          timeframe: "15m",
        }),
      );
      const stats = analyzeTrendAndFibReport(rep, trialBars);

      expect(stats.structureCount).toBeGreaterThan(0);
      expect(stats.signalCount).toBeLessThan(rep.totalBarsScanned * 2);
      expect(stats.structureCount).toBeLessThan(rep.totalBarsScanned * 4);
      expect(Number.isFinite(stats.signalWinRate)).toBe(true);
      expect(Number.isFinite(stats.signalMeanReturnPct)).toBe(true);
      expect(Number.isFinite(stats.signalMfeMinusMaePct)).toBe(true);

      if (stats.signalEvaluatedCount >= 20) {
        expect(stats.signalWinRate).toBeGreaterThanOrEqual(0.3);
        expect(stats.signalWinRate).toBeLessThanOrEqual(0.7);
        expect(Math.abs(stats.signalMeanReturnPct)).toBeLessThanOrEqual(0.6);
        expect(Math.abs(stats.signalMfeMinusMaePct)).toBeLessThanOrEqual(0.6);
      }
    }

    // Parameter sensitivity: stricter swingRight=3/no channels produces <= looser swingRight=2/with channels events
    expect(tlBothStrictReport.overallSummary.totalEvents).toBeLessThanOrEqual(
      tlBothLooseReport.overallSummary.totalEvents,
    );
  });

  it("benchmarks structure.auto-fibonacci (linear vs log & minSwingAtrMult sensitivity) on random-walk antithetic pairs", { timeout: 30_000 }, async () => {
    const registry = new PluginRegistry({
      pluginsDir: PLUGINS_DIR,
      includeClassic: false,
    });
    await registry.reload();

    const fibLinearReport = await runSyntheticNoiseBenchmark({
      mode: "random_walk",
      seeds: [101, 202, 303, 404, 505],
      antithetic: true,
      barCount: 200,
      warmupBars: 35,
      horizonBars: 8,
      registry,
      includeClassicIndicators: false,
      pluginIds: ["structure.auto-fibonacci"],
      pluginParams: {
        "structure.auto-fibonacci": {
          swingLeft: 3,
          swingRight: 3,
          minSwingAtrMult: "1.5",
          priceScaleMode: "linear",
        },
      },
    });

    const fibLogStrictReport = await runSyntheticNoiseBenchmark({
      mode: "random_walk",
      seeds: [101, 202, 303, 404, 505],
      antithetic: true,
      barCount: 200,
      warmupBars: 35,
      horizonBars: 8,
      registry,
      includeClassicIndicators: false,
      pluginIds: ["structure.auto-fibonacci"],
      pluginParams: {
        "structure.auto-fibonacci": {
          swingLeft: 3,
          swingRight: 3,
          minSwingAtrMult: "3",
          priceScaleMode: "log",
        },
      },
    });

    for (const rep of [fibLinearReport, fibLogStrictReport]) {
      expect(rep.trialCount).toBe(10);
      const trialBars = rep.trials.map((t) =>
        generateRandomWalkBars({
          seed: t.seed,
          invertReturns: t.invertReturns,
          barCount: 200,
          timeframe: "15m",
        }),
      );
      const stats = analyzeTrendAndFibReport(rep, trialBars);

      // Auto-fibonacci emits 7 retracements + 4 extensions + 1 Golden Pocket per swing (bounded <= 4x scanned bars)
      expect(stats.signalCount).toBeLessThan(rep.totalBarsScanned);
      expect(stats.structureCount).toBeLessThan(rep.totalBarsScanned * 4);
      expect(Number.isFinite(stats.signalWinRate)).toBe(true);
      expect(Number.isFinite(stats.signalMeanReturnPct)).toBe(true);
      expect(Number.isFinite(stats.signalMfeMinusMaePct)).toBe(true);
      expect(Number.isFinite(Number(rep.overallSummary.meanMfePct))).toBe(true);
      expect(Number.isFinite(Number(rep.overallSummary.meanMaePct))).toBe(true);

      if (stats.signalEvaluatedCount >= 20) {
        expect(stats.signalWinRate).toBeGreaterThanOrEqual(0.3);
        expect(stats.signalWinRate).toBeLessThanOrEqual(0.7);
        expect(Math.abs(stats.signalMeanReturnPct)).toBeLessThanOrEqual(0.6);
        expect(Math.abs(stats.signalMfeMinusMaePct)).toBeLessThanOrEqual(0.6);
      }
    }

    // Parameter sensitivity: stricter minSwingAtrMult reduces/bounds Fibonacci hits
    expect(fibLogStrictReport.overallSummary.totalEvents).toBeLessThanOrEqual(
      fibLinearReport.overallSummary.totalEvents,
    );
  });

  it("destroys directional edge for structure.auto-trendlines and structure.auto-fibonacci under bar-permutation null benchmark", { timeout: 30_000 }, async () => {
    const registry = new PluginRegistry({
      pluginsDir: PLUGINS_DIR,
      includeClassic: false,
    });
    await registry.reload();

    const sourceBars = buildTrendingHeavyTailSourceBars(190);
    const permReport = await runSyntheticNoiseBenchmark({
      mode: "permutation",
      sourceBars,
      seeds: [11, 22, 33],
      warmupBars: 40,
      horizonBars: 8,
      registry,
      includeClassicIndicators: false,
      pluginIds: ["structure.auto-trendlines", "structure.auto-fibonacci"],
      pluginParams: {
        "structure.auto-trendlines": {
          engine: "both",
          swingLeft: 3,
          swingRight: 3,
          envelopeLookbackBars: 24,
        },
        "structure.auto-fibonacci": {
          swingLeft: 3,
          swingRight: 3,
          minSwingAtrMult: "1.5",
        },
      },
    });

    expect(permReport.trialCount).toBe(3);
    const trialBars = permReport.trials.map((t) => permuteBars(sourceBars, { seed: t.seed }));
    const stats = analyzeTrendAndFibReport(permReport, trialBars);

    expect(stats.structureCount).toBeGreaterThan(0);
    expect(stats.signalCount).toBeLessThan(permReport.totalBarsScanned * 2);
    expect(stats.structureCount).toBeLessThan(permReport.totalBarsScanned * 4);
    expect(Number.isFinite(stats.signalWinRate)).toBe(true);
    expect(Number.isFinite(stats.signalMeanReturnPct)).toBe(true);
    expect(Number.isFinite(stats.signalMfeMinusMaePct)).toBe(true);

    if (stats.signalEvaluatedCount >= 20) {
      expect(stats.signalWinRate).toBeGreaterThanOrEqual(0.3);
      expect(stats.signalWinRate).toBeLessThanOrEqual(0.7);
      expect(Math.abs(stats.signalMeanReturnPct)).toBeLessThanOrEqual(0.75);
    }
  });
});
