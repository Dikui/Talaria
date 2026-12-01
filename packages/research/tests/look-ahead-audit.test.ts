/**
 * Spec tests for look-ahead parity audits (runLookAheadAudit & auditFutureAppendInvariance).
 * Provenance: Ticket 05, docs/architecture.md §5.2, ADR-0003, ADR-0004.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DataFoundationPort,
  type DerivativeRecord,
  type EvidenceSnapshot,
  type Instrument,
  type MarketTickEvent,
  type PitQueryOptions,
  type PointInTimeView,
  type SnapshotReason,
} from "@talaria/types";
import { TalariaDataFoundation } from "@talaria/data-foundation";
import { PluginRegistry } from "@talaria/core";
import type { PluginReadonlyContext, TalariaPlugin } from "@talaria/plugin-sdk";
import {
  auditFutureAppendInvariance,
  createResearchScanner,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-research-audit-"));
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
    volume: assertDecimalStr("25"),
    isClosed: true,
    ...(revision !== undefined ? { revision } : {}),
  };
}

function makeDeriv(idx: number, value: string): DerivativeRecord {
  const tsEvent = BASE_TS + idx * STEP_MS;
  return {
    instrumentId: "BTC-USDT-PERP",
    kind: "funding_rate",
    tsEvent,
    tsAvailable: tsEvent + 5_000,
    value: assertDecimalStr(value),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Look-Ahead Parity Audit", () => {
  it("verifies byte-identical plugin outputs and overlay sets before and after future bars and late revisions are appended", async () => {
    const pastDir = makeTempDir();
    const extendedDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    const initialBars: BarRecord[] = [
      makeBar(0, "100", "102", "99", "101"),
      makeBar(1, "101", "107", "100", "106"),
      makeBar(2, "106", "110", "104", "109"),
      makeBar(3, "109", "116", "108", "115"),
      makeBar(4, "115", "115", "108", "109"),
      makeBar(5, "109", "110", "103", "104"),
      makeBar(6, "104", "108", "101", "107"),
      makeBar(7, "107", "114", "106", "113"),
      makeBar(8, "113", "114", "109", "110"),
      makeBar(9, "110", "111", "104", "105"),
    ];
    const futureBars: BarRecord[] = [
      makeBar(10, "105", "120", "104", "119"),
      makeBar(11, "119", "125", "118", "124"),
      makeBar(12, "124", "126", "112", "114"),
      // Late revision to bar 5 available only at bar 12's tsAvailable
      makeBar(5, "109", "110", "103", "104.5", BASE_TS + 13 * STEP_MS, 2),
    ];

    const pastFoundation = new TalariaDataFoundation({ dataDir: pastDir, flushThreshold: 100 });
    const extFoundation = new TalariaDataFoundation({ dataDir: extendedDir, flushThreshold: 100 });

    for (let i = 0; i < initialBars.length; i += 1) {
      await pastFoundation.ingestBar(initialBars[i]!);
      await extFoundation.ingestBar(initialBars[i]!);
      await pastFoundation.ingestDerivative(makeDeriv(i, "0.0001"));
      await extFoundation.ingestDerivative(makeDeriv(i, "0.0001"));
    }
    await pastFoundation.flushColdStore();
    await extFoundation.flushColdStore();

    for (const fb of futureBars) {
      await extFoundation.ingestBar(fb);
    }

    const registry = new PluginRegistry({ pluginsDir });
    await registry.reload();

    const cutoffs = [
      initialBars[4]!.tsAvailable,
      initialBars[7]!.tsAvailable,
      initialBars[9]!.tsAvailable,
    ];

    const report = await auditFutureAppendInvariance({
      pastDataFoundation: pastFoundation,
      extendedDataFoundation: extFoundation,
      registry,
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTimestamps: cutoffs,
      warmupBars: 50,
    });

    await pastFoundation.close();
    await extFoundation.close();

    expect(report.passed).toBe(true);
    expect(report.mismatches).toEqual([]);
    expect(report.checkedCutoffs).toEqual(cutoffs);
    expect(report.checkedPlugins).toEqual([
      "indicator.ema",
      "indicator.liquidation-flow",
      "indicator.orderbook-liquidity",
      "indicator.orderflow-cvd",
      "indicator.perp-derivatives",
      "signal.structure-touch",
      "structure.fvg",
      "structure.liquidation-clusters",
      "structure.swing-key-level",
    ]);
  });

  it("runs standalone look-ahead audit across sampled or explicit cutoffs and catches PIT/state leaks", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    const writer = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });
    const bars = Array.from({ length: 12 }, (_, i) =>
      makeBar(i, String(100 + i), String(103 + i), String(99 + i), String(101 + i)),
    );
    for (const b of bars) {
      await writer.ingestBar(b);
    }
    await writer.close();

    const scanner = createResearchScanner({ dataDir, pluginsDir });
    const cleanAudit = await scanner.runLookAheadAudit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      sampleCount: 4,
      warmupBars: 50,
    });
    await scanner.close();

    expect(cleanAudit.passed).toBe(true);
    expect(cleanAudit.checkedCutoffs.length).toBe(4);
    expect(cleanAudit.mismatches).toEqual([]);

    // Now test mismatch detection on a leaky DataFoundationPort + stateful leaky plugin
    const inst: Instrument = {
      instrumentId: "BTC-USDT-PERP",
      venue: "binance_usdm",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    };

    const leakyPort: DataFoundationPort = {
      instruments: {
        get: (id) => (id === inst.instrumentId ? inst : null),
        list: () => [inst],
        findBySymbol: () => inst,
      },
      async *subscribeRealtime(): AsyncIterable<MarketTickEvent> {
        throw new Error("read-only");
      },
      async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
        // Intentionally ignore cutoffTs to simulate look-ahead leak!
        return {
          instrument: inst,
          timeframe: options.timeframe,
          cutoffTs: options.cutoffTs,
          bars: bars.slice(-options.limitBars),
          derivatives: [],
        };
      },
      async freezeEvidenceSnapshot(_opts: PitQueryOptions, _reason: SnapshotReason): Promise<EvidenceSnapshot> {
        throw new Error("read-only");
      },
      async getEvidenceSnapshot(): Promise<EvidenceSnapshot | null> {
        return null;
      },
    };

    const leakyScanner = createResearchScanner({ dataFoundation: leakyPort, pluginsDir });
    const leakyReport = await leakyScanner.runLookAheadAudit({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      cutoffTimestamps: [bars[3]!.tsAvailable],
    });
    expect(leakyReport.passed).toBe(false);
    expect(leakyReport.mismatches.some((m) => m.reason === "PIT_RECORD_LEAK")).toBe(true);

    // Stateful plugin leak test (clean DataFoundationPort, buggy plugin mutating internal state across calls)
    const cleanPort: DataFoundationPort = {
      ...leakyPort,
      async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
        return {
          instrument: inst,
          timeframe: options.timeframe,
          cutoffTs: options.cutoffTs,
          bars: bars.filter((b) => b.tsAvailable <= options.cutoffTs).slice(-options.limitBars),
          derivatives: [],
        };
      },
    };

    let leakedMaxBarCount = 0;
    const statefulLeakyPlugin: TalariaPlugin = {
      manifest: {
        id: "test.stateful-leak",
        version: "0.1.0",
        kind: "indicator",
        displayName: "Stateful Leaky Plugin",
        paramsSchema: {},
      },
      compute(ctx: PluginReadonlyContext) {
        if (ctx.bars.length > leakedMaxBarCount) {
          leakedMaxBarCount = ctx.bars.length;
        }
        return {
          series: {
            leaked: [
              {
                tsEvent: ctx.cutoffTs,
                value: assertDecimalStr(String(leakedMaxBarCount)),
              },
            ],
          },
        };
      },
    };

    const leakyRegistry = new PluginRegistry();
    leakyRegistry.registerPlugin(statefulLeakyPlugin);

    const statefulScanner = createResearchScanner({
      dataFoundation: cleanPort,
      registry: leakyRegistry,
    });
    const statefulReport = await statefulScanner.runLookAheadAudit({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      cutoffTimestamps: [bars[2]!.tsAvailable],
    });
    expect(statefulReport.passed).toBe(false);
    expect(statefulReport.mismatches.some((m) => m.reason === "NON_DETERMINISTIC_OUTPUT")).toBe(true);
  });
});
