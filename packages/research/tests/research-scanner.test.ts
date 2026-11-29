/**
 * Contract tests for strictly read-only ResearchScanner bar-by-bar PIT scanning.
 * Provenance: Ticket 05, docs/architecture.md §1.2 & §4.4, ADR-0004.
 * Scale: medium | Kind: spec
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DataFoundationPort,
  type EvidenceSnapshot,
  type Instrument,
  type MarketTickEvent,
  type PitQueryOptions,
  type PointInTimeView,
  type SnapshotReason,
  type Timeframe,
} from "@talaria/types";
import { TalariaDataFoundation } from "@talaria/data-foundation";
import type { PluginManifest, PluginReadonlyContext, TalariaPlugin } from "@talaria/plugin-sdk";
import { PluginRegistry } from "@talaria/core";
import { createResearchScanner } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-research-scan-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(
  idx: number,
  open: string,
  high: string,
  low: string,
  close: string,
): BarRecord {
  const tsEvent = 1_700_000_000_000 + idx * 900_000;
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "15m",
    tsEvent,
    tsAvailable: tsEvent + 900_000,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed: true,
  };
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("ResearchScanner (read-only bar-by-bar PIT scan)", () => {
  it("opens dataDir read-only, runs plugins bar-by-bar with zero writes to core_state.sqlite, gateway.sqlite, or cold storage", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    // Seed real DataFoundation (hot + flushed cold Parquet) then close writer.
    const writer = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 1000,
      now: () => 1_700_050_000_000,
    });

    const bars: BarRecord[] = [
      makeBar(0, "100", "101", "99", "100"),
      makeBar(1, "100", "103", "100", "102"),
      makeBar(2, "102", "106", "101", "105"),
      makeBar(3, "105", "112", "104", "110"), // swing high pivot at 112
      makeBar(4, "110", "110", "104", "105"),
      makeBar(5, "105", "106", "102", "103"), // confirms swing high at idx=3 (confirmBars=2)
      makeBar(6, "103", "107", "102", "106"),
      makeBar(7, "106", "112.5", "105", "108"), // touches 112 and bounces down
      makeBar(8, "108", "109", "104", "105"),
      makeBar(9, "105", "106", "101", "102"),
    ];

    for (let i = 0; i < 6; i += 1) {
      await writer.ingestBar(bars[i]!);
    }
    const flushRes = await writer.flushColdStore();
    for (let i = 6; i < bars.length; i += 1) {
      await writer.ingestBar(bars[i]!);
    }
    await writer.close();

    const coldParquetPath = path.join(dataDir, flushRes.partitions[0]!.filePath);
    const coldHashBefore = sha256File(coldParquetPath);
    const manifestHashBefore = sha256File(path.join(dataDir, "data_manifest.sqlite"));

    // Place pre-existing sentinel files? Verify neither core_state.sqlite nor gateway.sqlite is created.
    expect(existsSync(path.join(dataDir, "core_state.sqlite"))).toBe(false);
    expect(existsSync(path.join(dataDir, "gateway.sqlite"))).toBe(false);

    const scanner = createResearchScanner({ dataDir, pluginsDir });
    const report = await scanner.scan({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: bars[0]!.tsEvent,
      endTs: bars[9]!.tsEvent,
      pluginIds: ["structure.swing-key-level"],
      pluginParams: {
        "structure.swing-key-level": { confirmBars: 2, maxLevels: 10 },
      },
      horizonBars: 3,
      warmupBars: 20,
      touchTolerancePct: assertDecimalStr("0.001"),
    });
    await scanner.close();

    expect(existsSync(path.join(dataDir, "core_state.sqlite"))).toBe(false);
    expect(existsSync(path.join(dataDir, "gateway.sqlite"))).toBe(false);
    expect(sha256File(coldParquetPath)).toBe(coldHashBefore);
    expect(sha256File(path.join(dataDir, "data_manifest.sqlite"))).toBe(manifestHashBefore);

    expect(report.instrumentId).toBe("BTC-USDT-PERP");
    expect(report.timeframe).toBe("15m");
    expect(report.barsScanned).toBe(10);
    expect(report.horizonBars).toBe(3);
    expect(report.hits.length).toBeGreaterThanOrEqual(1);
    const swingHit = report.hits.find((h) => h.key.includes(`:${bars[3]!.tsEvent}`));
    expect(swingHit).toBeDefined();
    expect(swingHit!.activationTs).toBe(bars[5]!.tsEvent);
    expect(swingHit!.touched).toBe(true);
    expect(swingHit!.bounced).toBe(true);
    expect(swingHit!.broken).toBe(false);
  });

  it("also leaves pre-existing core_state.sqlite and gateway.sqlite untouched", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    const writer = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });
    const b0 = makeBar(0, "100", "101", "99", "100");
    await writer.ingestBar(b0);
    await writer.close();

    const corePath = path.join(dataDir, "core_state.sqlite");
    const gwPath = path.join(dataDir, "gateway.sqlite");
    writeFileSync(corePath, "sentinel-core-state");
    writeFileSync(gwPath, "sentinel-gateway-state");

    const scanner = createResearchScanner({ dataDir, pluginsDir });
    await scanner.scan({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: b0.tsEvent,
      endTs: b0.tsEvent,
    });
    await scanner.close();

    expect(readFileSync(corePath, "utf8")).toBe("sentinel-core-state");
    expect(readFileSync(gwPath, "utf8")).toBe("sentinel-gateway-state");
  });

  it("steps bar-by-bar calling queryPit with cutoffTs = bar.tsAvailable and never exposes future bars to plugins", async () => {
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

    const bars = [
      makeBar(0, "100", "101", "99", "100"),
      makeBar(1, "100", "102", "99", "101"),
      makeBar(2, "101", "103", "100", "102"),
      makeBar(3, "102", "104", "101", "103"),
    ];

    const observedCutoffs: number[] = [];
    const seenMaxTsAvailablePerCall: number[] = [];

    const mockPort: DataFoundationPort = {
      instruments: {
        get: (id) => (id === inst.instrumentId ? inst : null),
        list: () => [inst],
        findBySymbol: () => inst,
      },
      async *subscribeRealtime(): AsyncIterable<MarketTickEvent> {
        throw new Error("ResearchScanner must not subscribeRealtime");
      },
      async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
        const visible = bars.filter((b) => b.tsAvailable <= options.cutoffTs).slice(-options.limitBars);
        if (options.cutoffTs <= bars[bars.length - 1]!.tsAvailable) {
          observedCutoffs.push(options.cutoffTs);
        }
        return {
          instrument: inst,
          timeframe: options.timeframe,
          cutoffTs: options.cutoffTs,
          bars: visible,
          derivatives: [],
        };
      },
      async freezeEvidenceSnapshot(_opts: PitQueryOptions, _reason: SnapshotReason): Promise<EvidenceSnapshot> {
        throw new Error("ResearchScanner must not freezeEvidenceSnapshot");
      },
      async getEvidenceSnapshot(): Promise<EvidenceSnapshot | null> {
        throw new Error("ResearchScanner must not getEvidenceSnapshot");
      },
    };

    const probeManifest: PluginManifest = {
      id: "test.pit-probe",
      version: "0.1.0",
      kind: "indicator",
      displayName: "PIT Probe",
      paramsSchema: {},
    };

    const probePlugin: TalariaPlugin = {
      manifest: probeManifest,
      compute(ctx: PluginReadonlyContext) {
        for (const b of ctx.bars) {
          expect(b.tsAvailable).toBeLessThanOrEqual(ctx.cutoffTs);
        }
        const maxAvail = ctx.bars.reduce((acc, b) => Math.max(acc, b.tsAvailable), 0);
        seenMaxTsAvailablePerCall.push(maxAvail);
        return { overlays: [] };
      },
    };

    const registry = new PluginRegistry();
    registry.registerPlugin(probePlugin);

    const scanner = createResearchScanner({ dataFoundation: mockPort, registry });
    const report = await scanner.scan({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      startTs: bars[1]!.tsEvent,
      endTs: bars[3]!.tsEvent,
      warmupBars: 10,
    });
    await scanner.close();

    expect(report.barsScanned).toBe(3);
    expect(observedCutoffs).toEqual([
      bars[0]!.tsAvailable,
      bars[1]!.tsAvailable,
      bars[2]!.tsAvailable,
      bars[3]!.tsAvailable,
    ]);
    expect(seenMaxTsAvailablePerCall).toEqual([
      bars[0]!.tsAvailable,
      bars[1]!.tsAvailable,
      bars[2]!.tsAvailable,
      bars[3]!.tsAvailable,
    ]);
  });
});
