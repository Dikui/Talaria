/**
 * Spec & PIT-invariance tests for classic indicator scanning, multi-parameter
 * `indicatorConditions` evaluation, 9-decimal comparison parity, and ResearchJobManager.
 * Provenance: Ticket 04, ADR-0011, spec.md.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  classicSpecs,
  evaluateClassicSpecFromStrings,
  evaluateIndicatorOperatorFromStrings,
} from "@talaria/classic-indicators";
import { PluginRegistry } from "@talaria/core";
import { TalariaDataFoundation } from "@talaria/data-foundation";
import type { PluginManifest, PluginReadonlyContext, TalariaPlugin } from "@talaria/plugin-sdk";
import {
  assertDecimalStr,
  type BarRecord,
  type IndicatorAlertCondition,
} from "@talaria/types";
import {
  ResearchJobManager,
  auditFutureAppendInvariance,
  createResearchScanner,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-research-classic-"));
  tempDirs.push(dir);
  return dir;
}

const BASE_TS = 1_700_000_000_000;
const STEP_MS = 900_000;

function makeBar(
  idx: number,
  open: string,
  high: string,
  low: string,
  close: string,
  tsAvailableOverride?: number,
  revision?: number,
): BarRecord {
  const tsEvent = BASE_TS + idx * STEP_MS;
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "15m",
    tsEvent,
    tsAvailable: tsAvailableOverride ?? tsEvent + STEP_MS,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed: true,
    ...(revision !== undefined ? { revision } : {}),
  };
}

function makeCloseSeriesBars(closes: readonly number[]): BarRecord[] {
  return closes.map((c, idx) => {
    const prev = idx > 0 ? closes[idx - 1]! : c;
    const high = Math.max(prev, c) + 2;
    const low = Math.min(prev, c) - 2;
    return makeBar(idx, String(prev), String(high), String(low), String(c));
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Research Tool Classic Indicator & Condition Scanning (Ticket 04)", () => {
  it("enumerates all mounted classic indicators alongside custom plugins and excludes ADR-0011 physical exceptions", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    const writer = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });
    await writer.ingestBar(makeBar(0, "100", "101", "99", "100"));
    await writer.close();

    const scanner = createResearchScanner({ dataDir, pluginsDir });
    const plugins = await scanner.listPlugins();
    await scanner.close();

    const ids = new Set(plugins.map((p) => p.manifest.id));
    expect(ids.has("classic.ema")).toBe(true);
    expect(ids.has("classic.rsi")).toBe(true);
    expect(ids.has("classic.macd")).toBe(true);
    expect(ids.has("classic.zigzag")).toBe(true);
    expect(ids.has("structure.fvg")).toBe(true);
    expect(ids.has("signal.structure-touch")).toBe(true);

    // Physical exceptions per ADR-0011
    expect(ids.has("classic.volume")).toBe(false);
    expect(ids.has("classic.vpvr")).toBe(false);
    expect(ids.has("classic.correlation-coefficient")).toBe(false);
    expect(ids.has("classic.correlation-log")).toBe(false);

    const classicPlugins = plugins.filter((p) => p.classic === true);
    expect(classicPlugins.length).toBeGreaterThanOrEqual(100);
  });

  it("evaluates dual-series EMA(3) cross_above EMA(7), price cross, and constant RSI threshold bit-identically with classic-indicators on closed bars", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    // Downtrend followed by strong rally so EMA(3) crosses above EMA(7) and RSI > 65
    const closes = [
      120, 118, 116, 114, 112, 110, 108, 106, 104, 102,
      100, 98, 96, 95, 97, 102, 108, 115, 123, 130,
      135, 138, 140, 142, 145, 143, 141, 146, 150, 154,
    ];
    const bars = makeCloseSeriesBars(closes);

    const df = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });
    for (const bar of bars) {
      await df.ingestBar(bar);
    }

    const emaCrossCondition: IndicatorAlertCondition = {
      kind: "indicator_condition",
      lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 3 } },
      op: "cross_above",
      rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 7 } },
      evaluationMode: "on_bar_close",
    };
    const rsiGtCondition: IndicatorAlertCondition = {
      kind: "indicator_condition",
      lhs: { kind: "series", pluginId: "classic.rsi", seriesKey: "rsi", params: { length: 6 } },
      op: "gt",
      rhs: { kind: "constant", value: assertDecimalStr("70") },
      evaluationMode: "on_bar_close",
    };
    const priceCrossCondition: IndicatorAlertCondition = {
      kind: "indicator_condition",
      lhs: { kind: "price", field: "close" },
      op: "cross_above",
      rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 7 } },
      evaluationMode: "on_bar_close",
    };

    const scanner = createResearchScanner({ dataFoundation: df, pluginsDir });
    const startIdx = 8;
    const endIdx = 24;
    const report = await scanner.scan({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: bars[startIdx]!.tsEvent,
      endTs: bars[endIdx]!.tsEvent,
      indicatorConditions: [emaCrossCondition, rsiGtCondition, priceCrossCondition],
      horizonBars: 4,
      warmupBars: 30,
    });

    // Compute ground-truth directly using @talaria/classic-indicators bridge + compare helpers
    const emaSpec = classicSpecs.find((s) => s.type === "ema")!;
    const rsiSpec = classicSpecs.find((s) => s.type === "rsi")!;
    const stringBars = bars.map((b) => ({
      time: b.tsEvent,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
    }));
    const emaFast = evaluateClassicSpecFromStrings(emaSpec, stringBars, { length: 3 }).plots[0]!.values;
    const emaSlow = evaluateClassicSpecFromStrings(emaSpec, stringBars, { length: 7 }).plots[0]!.values;
    const rsiVals = evaluateClassicSpecFromStrings(rsiSpec, stringBars, { length: 6 }).plots[0]!.values;

    const expectedEmaCrossTs: number[] = [];
    const expectedRsiGtTs: number[] = [];
    const expectedPriceCrossTs: number[] = [];
    for (let i = startIdx; i <= endIdx; i += 1) {
      if (
        evaluateIndicatorOperatorFromStrings(
          "cross_above",
          emaFast[i - 1],
          emaSlow[i - 1],
          emaFast[i],
          emaSlow[i],
        )
      ) {
        expectedEmaCrossTs.push(bars[i]!.tsEvent);
      }
      if (evaluateIndicatorOperatorFromStrings("gt", null, null, rsiVals[i], "70")) {
        expectedRsiGtTs.push(bars[i]!.tsEvent);
      }
      if (
        evaluateIndicatorOperatorFromStrings(
          "cross_above",
          bars[i - 1]!.close,
          emaSlow[i - 1],
          bars[i]!.close,
          emaSlow[i],
        )
      ) {
        expectedPriceCrossTs.push(bars[i]!.tsEvent);
      }
    }

    const emaCrossHits = report.hits.filter((h) =>
      h.key.startsWith("indicator_condition:classic.ema.ema("),
    );
    const rsiGtHits = report.hits.filter((h) => h.pluginId === "classic.rsi");
    const priceCrossHits = report.hits.filter((h) =>
      h.key.startsWith("indicator_condition:price.close:"),
    );

    expect(expectedEmaCrossTs.length).toBeGreaterThanOrEqual(1);
    expect(expectedRsiGtTs.length).toBeGreaterThanOrEqual(1);
    expect(expectedPriceCrossTs.length).toBeGreaterThanOrEqual(1);

    expect(emaCrossHits.map((h) => h.activationTs)).toEqual(expectedEmaCrossTs);
    expect(rsiGtHits.map((h) => h.activationTs)).toEqual(expectedRsiGtTs);
    expect(priceCrossHits.map((h) => h.activationTs)).toEqual(expectedPriceCrossTs);

    // MFE / MAE stats populated and positive on rally after EMA cross
    expect(emaCrossHits[0]!.direction).toBe("bullish");
    expect(emaCrossHits[0]!.evaluatedForwardBars).toBe(4);
    expect(Number(emaCrossHits[0]!.mfePct)).toBeGreaterThan(0);
    expect(report.byPlugin["classic.ema"]?.barsEvaluated).toBe(endIdx - startIdx + 1);
    expect(report.byPlugin["classic.rsi"]?.barsEvaluated).toBe(endIdx - startIdx + 1);
    expect(Number(report.summary.meanMfePct)).toBeGreaterThan(0);

    await df.close();
  });

  it("enforces 9-decimal boundary noise resistance and warmup/null safety on custom and classic series", async () => {
    const dataDir = makeTempDir();
    const df = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });

    const bars = [
      makeBar(0, "100", "101", "99", "100"),
      makeBar(1, "100", "101", "99", "100"),
      makeBar(2, "100", "101", "99", "100"),
      makeBar(3, "100", "101", "99", "100"),
      makeBar(4, "100", "101", "99", "100"),
    ];
    for (const b of bars) {
      await df.ingestBar(b);
    }

    // Custom plugin returning warmup nulls and 10th-decimal boundary noise
    const noiseManifest: PluginManifest = {
      id: "indicator.noise-probe",
      version: "0.1.0",
      kind: "indicator",
      displayName: "Noise Probe",
      paramsSchema: {},
      seriesSchema: {
        fast: { label: "Fast", pane: "subpane", style: "line" },
        slow: { label: "Slow", pane: "subpane", style: "line" },
      },
    };
    const noisePlugin: TalariaPlugin = {
      manifest: noiseManifest,
      compute(ctx: PluginReadonlyContext) {
        const fastVals: Array<string | null> = [
          null,
          "100.0000000001", // 10th decimal diff -> rounds to 100
          "100.0000000004", // 10th decimal diff -> rounds to 100
          "100.0000000010", // 9th decimal diff -> 100.000000001 > 100
          "100.0000000010",
        ];
        const slowVals: Array<string | null> = [
          null,
          "100",
          "100",
          "100",
          "100",
        ];
        return {
          series: {
            fast: ctx.bars.map((b, i) => ({
              tsEvent: b.tsEvent,
              value: fastVals[i] !== undefined && fastVals[i] !== null ? assertDecimalStr(fastVals[i]!) : null,
            })),
            slow: ctx.bars.map((b, i) => ({
              tsEvent: b.tsEvent,
              value: slowVals[i] !== undefined && slowVals[i] !== null ? assertDecimalStr(slowVals[i]!) : null,
            })),
          },
        };
      },
    };

    const registry = new PluginRegistry({ includeClassic: true });
    registry.registerPlugin(noisePlugin);

    const scanner = createResearchScanner({ dataFoundation: df, registry });
    const report = await scanner.scan({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: bars[0]!.tsEvent,
      endTs: bars[4]!.tsEvent,
      indicatorConditions: [
        {
          kind: "indicator_condition",
          lhs: { kind: "series", pluginId: "indicator.noise-probe", seriesKey: "fast", params: {} },
          op: "cross_above",
          rhs: { kind: "series", pluginId: "indicator.noise-probe", seriesKey: "slow", params: {} },
          evaluationMode: "on_bar_close",
        },
        {
          // Warmup nulls on SMA(4) for first 3 bars must never trigger cross_above
          kind: "indicator_condition",
          lhs: { kind: "series", pluginId: "classic.sma", seriesKey: "sma", params: { length: 4 } },
          op: "cross_above",
          rhs: { kind: "constant", value: assertDecimalStr("50") },
          evaluationMode: "on_bar_close",
        },
      ],
      horizonBars: 1,
      warmupBars: 5,
    });

    // Bar 0 is null, bars 1 & 2 differ only at 10th decimal (rounded equal), bar 3 crosses at 9th decimal!
    const noiseHits = report.hits.filter((h) => h.pluginId === "indicator.noise-probe");
    expect(noiseHits.map((h) => h.activationTs)).toEqual([bars[3]!.tsEvent]);

    // SMA(4) transitions from null (bar 2) -> "100" (bar 3), never triggers cross_above from null prev
    const smaHits = report.hits.filter((h) => h.pluginId === "classic.sma");
    expect(smaHits).toHaveLength(0);

    await df.close();
  });

  it("supports multi-parameter indicatorConditions comparison in ResearchJobManager", async () => {
    const dataDir = makeTempDir();
    const closes = [
      110, 108, 106, 104, 102, 100, 99, 101, 104, 108,
      112, 116, 114, 110, 106, 103, 105, 110, 116, 122,
    ];
    const bars = makeCloseSeriesBars(closes);
    const df = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });
    for (const bar of bars) {
      await df.ingestBar(bar);
    }

    const scanner = createResearchScanner({ dataFoundation: df });
    const manager = new ResearchJobManager({ scanner });

    const fastCond: IndicatorAlertCondition = {
      kind: "indicator_condition",
      lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 2 } },
      op: "cross_above",
      rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 5 } },
      evaluationMode: "on_bar_close",
    };
    const slowCond: IndicatorAlertCondition = {
      kind: "indicator_condition",
      lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 4 } },
      op: "cross_above",
      rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 10 } },
      evaluationMode: "on_bar_close",
    };

    const job = manager.submitJob({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: bars[5]!.tsEvent,
      endTs: bars[17]!.tsEvent,
      horizonBars: 2,
      warmupBars: 10,
      parameterSets: [
        { label: "Fast EMA(2/5)", indicatorConditions: [fastCond] },
        { label: "Slow EMA(4/10)", indicatorConditions: [slowCond] },
      ],
    });

    let completed = manager.getJob(job.jobId);
    for (let i = 0; i < 100; i += 1) {
      if (completed && (completed.status === "completed" || completed.status === "failed")) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      completed = manager.getJob(job.jobId);
    }

    expect(completed?.status).toBe("completed");
    expect(completed?.sets).toHaveLength(2);
    expect(completed?.sets[0]?.label).toBe("Fast EMA(2/5)");
    expect(completed?.sets[0]?.indicatorConditions).toEqual([fastCond]);
    expect(completed?.sets[0]?.report.hits.length).toBeGreaterThanOrEqual(1);
    expect(completed?.sets[1]?.label).toBe("Slow EMA(4/10)");
    expect(completed?.sets[1]?.indicatorConditions).toEqual([slowCond]);
    expect(completed?.sets[1]?.report.hits.length).toBeGreaterThanOrEqual(1);
    // Distinct parameterizations produce distinct hit timestamps
    expect(completed?.sets[0]?.report.hits.map((h) => h.activationTs)).not.toEqual(
      completed?.sets[1]?.report.hits.map((h) => h.activationTs),
    );

    await manager.dispose();
    await df.close();
  });

  it("proves bit-for-bit Point-in-Time future-append invariance for classic indicators and indicatorConditions (hits + MFE/MAE)", async () => {
    const pastDir = makeTempDir();
    const extDir = makeTempDir();

    const initialCloses = [
      120, 118, 115, 112, 109, 106, 104, 102, 100, 99,
      101, 105, 110, 116, 122, 126, 124, 120, 117, 121,
      127, 132, 135, 133, 130,
    ];
    const futureCloses = [160, 175, 190, 150, 140, 200, 210];
    const allBars = makeCloseSeriesBars([...initialCloses, ...futureCloses]);
    const pastBars = allBars.slice(0, initialCloses.length);
    const futureBars = allBars.slice(initialCloses.length);

    const pastDf = new TalariaDataFoundation({ dataDir: pastDir, flushThreshold: 100 });
    const extDf = new TalariaDataFoundation({ dataDir: extDir, flushThreshold: 100 });
    for (const b of pastBars) {
      await pastDf.ingestBar(b);
      await extDf.ingestBar(b);
    }
    await pastDf.flushColdStore();
    await extDf.flushColdStore();
    for (const fb of futureBars) {
      await extDf.ingestBar(fb);
    }
    // Also inject a late revision of bar 10 available only far in the future
    await extDf.ingestBar(
      makeBar(
        10,
        "101",
        "109",
        "98",
        "108",
        allBars[allBars.length - 1]!.tsAvailable + STEP_MS,
        2,
      ),
    );

    // 1. Audit classic indicator series parity via auditFutureAppendInvariance
    const auditReport = await auditFutureAppendInvariance({
      pastDataFoundation: pastDf,
      extendedDataFoundation: extDf,
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTimestamps: [
        pastBars[12]!.tsAvailable,
        pastBars[18]!.tsAvailable,
        pastBars[24]!.tsAvailable,
      ],
      pluginIds: [
        "classic.ema",
        "classic.rsi",
        "classic.macd",
        "classic.bollinger-bands",
        "classic.average-true-range",
        "classic.zigzag",
        "classic.williams-fractal",
      ],
      warmupBars: 30,
    });
    expect(auditReport.passed).toBe(true);
    expect(auditReport.mismatches).toEqual([]);

    // 2. Compare full ResearchScanner.scan() report (hits + MFE/MAE stats) before vs after future append
    const conditions: IndicatorAlertCondition[] = [
      {
        kind: "indicator_condition",
        lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 3 } },
        op: "cross_above",
        rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 7 } },
        evaluationMode: "on_bar_close",
      },
      {
        kind: "indicator_condition",
        lhs: { kind: "series", pluginId: "classic.rsi", seriesKey: "rsi", params: { length: 6 } },
        op: "gt",
        rhs: { kind: "constant", value: assertDecimalStr("65") },
        evaluationMode: "on_bar_close",
      },
    ];

    const fixedNow = 1_700_100_000_000;
    const pastScanner = createResearchScanner({ dataFoundation: pastDf, now: () => fixedNow });
    const extScanner = createResearchScanner({ dataFoundation: extDf, now: () => fixedNow });

    // Cutoff scan window + horizon fits strictly within pastBars [0..24]
    const scanRequest = {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m" as const,
      startTs: pastBars[8]!.tsEvent,
      endTs: pastBars[20]!.tsEvent,
      indicatorConditions: conditions,
      horizonBars: 4,
      warmupBars: 30,
    };

    const reportBefore = await pastScanner.scan(scanRequest);
    const reportAfter = await extScanner.scan(scanRequest);

    expect(reportBefore.hits.length).toBeGreaterThanOrEqual(2);
    // Byte-for-byte identical report (hits, MFE/MAE, summary, byPlugin)
    expect(JSON.stringify(reportAfter)).toBe(JSON.stringify(reportBefore));

    await pastDf.close();
    await extDf.close();
  });
});
