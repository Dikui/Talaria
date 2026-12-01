/**
 * PIT parity tests between DeterministicCore.computeChartState and Research Tool
 * for indicator.orderbook-liquidity and indicator.liquidation-flow.
 * Provenance: Ticket 03, spec.md, docs/architecture.md §1.2 & §4.4, ADR-0004.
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
  type Instrument,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
} from "@talaria/types";
import { TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore, PluginRegistry } from "@talaria/core";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { canonicalJson } from "../src/audit.js";
import { createResearchScanner } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-micro-parity-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const T0 = 1_760_000_040_000;
const INSTRUMENT: Instrument = {
  instrumentId: "OKX:BTC-USDT-PERP",
  venue: "okx",
  symbol: "BTC/USDT:USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "perpetual",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.001"),
  priceScale: 1,
  qtyScale: 3,
  contractSize: assertDecimalStr("0.01"),
  active: true,
};

function makeBar(idx: number, low: string, high: string, close: string): BarRecord {
  const tsEvent = T0 + idx * 60_000;
  return {
    instrumentId: INSTRUMENT.instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("20"),
    isClosed: true,
  };
}

function makeOb(
  idx: number,
  bidWallPrice: string,
  askWallPrice: string,
  spreadBps: string,
): OrderBookSummaryRecord {
  const tsEvent = T0 + idx * 60_000 + 25_000;
  return {
    instrumentId: INSTRUMENT.instrumentId,
    tsEvent,
    tsAvailable: tsEvent + 200,
    bestBid: assertDecimalStr("90000"),
    bestAsk: assertDecimalStr("90010"),
    spreadBps: assertDecimalStr(spreadBps),
    bidDepth05Pct: assertDecimalStr("500000"),
    askDepth05Pct: assertDecimalStr("450000"),
    obi05Pct: assertDecimalStr("0.0526"),
    bidDepth20Pct: assertDecimalStr("1400000"),
    askDepth20Pct: assertDecimalStr("1200000"),
    obi20Pct: assertDecimalStr("0.0769"),
    wallBandPct: assertDecimalStr("0.05"),
    bidWallPrice: assertDecimalStr(bidWallPrice),
    bidWallNotional: assertDecimalStr("1200000"),
    askWallPrice: assertDecimalStr(askWallPrice),
    askWallNotional: assertDecimalStr("800000"),
  };
}

function makeLiq(
  tsEvent: number,
  side: "long" | "short",
  price: string,
  notional: string,
  eventId: string,
): LiquidationRecord {
  return {
    instrumentId: INSTRUMENT.instrumentId,
    tsEvent,
    tsAvailable: tsEvent + 150,
    side,
    price: assertDecimalStr(price),
    qty: assertDecimalStr("2"),
    notional: assertDecimalStr(notional),
    source: "ws",
    eventId,
  };
}

describe("Microstructure Plugins Research PIT Parity (Ticket 03)", () => {
  it("produces byte-identical series, overlays, and signals between Research Tool and DeterministicCore.computeChartState", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    const writer = new TalariaDataFoundation({
      dataDir,
      initialInstruments: [INSTRUMENT],
      flushThreshold: 100,
      now: () => T0 + 600_000,
    });

    const bars = [
      makeBar(0, "89950", "90050", "90000"),
      makeBar(1, "89950", "90050", "90010"),
      makeBar(2, "89850", "90050", "89900"),
      makeBar(3, "89850", "90050", "89920"),
      makeBar(4, "89780", "90200", "90150"),
    ];
    for (const bar of bars) {
      await writer.ingestBar(bar);
    }

    // Persistent Bid Wall across minutes 1..4 (4m >= 3m), spoofing Ask Wall jumps at minute 4
    const obs = [
      makeOb(0, "89200", "90400", "2"),
      makeOb(1, "89800", "90400", "2.5"),
      makeOb(2, "89810", "90400", "3"),
      makeOb(3, "89805", "90400", "4"),
      makeOb(4, "89800", "91500", "11.5"),
    ];
    for (const ob of obs) {
      await writer.ingestOrderBookSummary(ob);
    }

    const liqs = [
      makeLiq(T0 + 60_000 + 10_000, "long", "89920", "45000", "l-small"),
      makeLiq(T0 + 2 * 60_000 + 20_000, "long", "89880.1", "250000", "l-whale"),
      // Minute 3 intentionally has zero liquidations (quiet bar)
      makeLiq(T0 + 4 * 60_000 + 35_000, "short", "90180", "650000", "s-squeeze"),
      // Future liquidation after cutoffTs (bars[4].tsAvailable) must not leak
      makeLiq(T0 + 5 * 60_000 + 5_000, "long", "89500", "900000", "l-future"),
    ];
    for (const liq of liqs) {
      await writer.ingestLiquidation(liq);
    }

    // Flush older records into cold Parquet while keeping latest in hot SQLite
    await writer.flushColdStore();
    await writer.close();

    const cutoffTs = bars[4]!.tsAvailable;
    const reader = new TalariaDataFoundation({ dataDir, initialInstruments: [INSTRUMENT] });
    const registry = new PluginRegistry({ pluginsDir });
    await registry.reload();

    const core = new DeterministicCore({
      dataFoundation: reader,
      registry,
      dbPath: ":memory:",
      defaultPluginEnabled: false,
    });
    await core.initialize();
    for (const pluginId of [
      "indicator.orderbook-liquidity",
      "indicator.liquidation-flow",
    ]) {
      await core.setPluginConfig({
        pluginId,
        enabled: true,
        params: {},
        updatedTs: cutoffTs,
      });
    }

    const coreState = await core.computeChartState(INSTRUMENT.instrumentId, "1m", cutoffTs, {
      limitBars: 100,
    });

    const scanner = createResearchScanner({ dataFoundation: reader, registry });
    await scanner.initialize();

    const pitView = await reader.queryPit({
      instrumentId: INSTRUMENT.instrumentId,
      timeframe: "1m",
      cutoffTs,
      limitBars: 100,
      includeDerivatives: true,
      includeLiquidations: true,
      includeOrderBookSummaries: true,
    });
    const researchCtx = createPluginReadonlyContext(pitView);

    for (const pluginId of [
      "indicator.orderbook-liquidity",
      "indicator.liquidation-flow",
    ]) {
      const plugin = scanner.registry.get(pluginId)!;
      const params = scanner.registry.validateParams(pluginId, {});
      const researchResult = plugin.compute(researchCtx, params);

      const coreSeriesRows = coreState.seriesByPlugin[pluginId] ?? [];
      const researchSeriesByTs = new Map<number, Record<string, string | null>>();
      for (const [seriesName, points] of Object.entries(researchResult.series ?? {})) {
        for (const pt of points) {
          let row = researchSeriesByTs.get(pt.tsEvent);
          if (!row) {
            row = {};
            researchSeriesByTs.set(pt.tsEvent, row);
          }
          row[seriesName] = pt.value;
        }
      }
      const researchSeriesRows = Array.from(researchSeriesByTs.entries())
        .sort(([a], [b]) => a - b)
        .map(([tsEvent, values]) => ({ tsEvent, values }));

      expect(canonicalJson(researchSeriesRows)).toBe(canonicalJson(coreSeriesRows));

      const coreOverlaysForPlugin = coreState.overlays
        .filter((o) => o.pluginId === pluginId)
        .map((o) => ({
          key: o.overlayId.replace(`${pluginId}:${INSTRUMENT.instrumentId}:1m:`, ""),
          kind: o.kind,
          title: o.title,
          geometry: o.geometry,
          timeframe: o.timeframe,
        }));
      const researchOverlays = plugin.describeChartOverlays
        ? plugin.describeChartOverlays(researchResult)
        : (researchResult.overlays ?? []);
      expect(canonicalJson(researchOverlays)).toBe(canonicalJson(coreOverlaysForPlugin));

      const coreSignalsForPlugin = coreState.signals
        .filter((s) => s.pluginId === pluginId)
        .map((s) => s.signal);
      expect(canonicalJson(researchResult.signals ?? [])).toBe(canonicalJson(coreSignalsForPlugin));
    }

    // Verify spoofing ask wall is filtered out, bid wall persisted (4m), and quiet bar 3 is "0"
    expect(coreState.overlays.some((o) => o.overlayId.endsWith(":bid-wall-active"))).toBe(true);
    expect(coreState.overlays.some((o) => o.overlayId.endsWith(":ask-wall-active"))).toBe(false);
    expect(
      coreState.overlays.filter(
        (o) => o.pluginId === "indicator.liquidation-flow" && o.kind === "annotation",
      ),
    ).toHaveLength(2);
    expect(
      coreState.seriesByPlugin["indicator.liquidation-flow"]?.[3]?.values.longLiqNotional,
    ).toBe("0");

    // Verify ResearchScanner.scan and runLookAheadAudit execute cleanly with new plugins
    const scanReport = await scanner.scan({
      instrumentId: INSTRUMENT.instrumentId,
      timeframe: "1m",
      startTs: bars[0]!.tsEvent,
      endTs: bars[4]!.tsEvent,
      pluginIds: ["indicator.orderbook-liquidity", "indicator.liquidation-flow"],
      horizonBars: 2,
      warmupBars: 20,
    });
    expect(scanReport.barsScanned).toBe(5);
    expect(scanReport.byPlugin["indicator.orderbook-liquidity"]?.barsEvaluated).toBe(5);
    expect(scanReport.byPlugin["indicator.liquidation-flow"]?.barsEvaluated).toBe(5);

    const auditReport = await scanner.runLookAheadAudit({
      instrumentId: INSTRUMENT.instrumentId,
      timeframe: "1m",
      cutoffTimestamps: [bars[2]!.tsAvailable, bars[4]!.tsAvailable],
      pluginIds: ["indicator.orderbook-liquidity", "indicator.liquidation-flow"],
      warmupBars: 20,
    });
    expect(auditReport.passed).toBe(true);
    expect(auditReport.mismatches).toEqual([]);

    core.close();
    await reader.close();
  });
});
