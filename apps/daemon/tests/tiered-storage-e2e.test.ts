/**
 * End-to-end acceptance tests for tiered storage, concurrent backfill + live deduplication,
 * isolated ViewingCache + self-contained EvidenceSnapshot readback, and Research Tool coverage guard.
 * Provenance: Ticket 04 (tiered-data-storage-and-venue-capabilities), ADR-0006.
 * Scale: large | Kind: spec
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type LiquidationRecord,
  type MarketTickEvent,
  type OrderBookSummaryRecord,
  type ResearchCoverageWarning,
} from "@talaria/types";
import {
  OKX_EXCHANGE_MARKETS,
  TalariaDataFoundation,
  type HistoricalQueryOptions,
  type MarketFeed,
} from "@talaria/data-foundation";
import { startTalariaDaemon } from "../src/daemon.js";

const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
const WORKSPACE_PLUGINS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../plugins",
);

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-tiered-e2e-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeBar(
  instrumentId: string,
  tsEvent: number,
  tsAvailable: number,
  close: string,
  options: { readonly revision?: number; readonly takerBuyVolume?: string } = {},
): BarRecord {
  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable,
    open: assertDecimalStr(close),
    high: assertDecimalStr(String(Number(close) + 10)),
    low: assertDecimalStr(String(Number(close) - 10)),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    takerBuyVolume: assertDecimalStr(options.takerBuyVolume ?? "55"),
    isClosed: true,
    ...(options.revision !== undefined ? { revision: options.revision } : {}),
  };
}

function makeDeriv(
  instrumentId: string,
  kind: DerivativeKind,
  tsEvent: number,
  tsAvailable: number,
  value: string,
  revision?: number,
): DerivativeRecord {
  return {
    instrumentId,
    kind,
    tsEvent,
    tsAvailable,
    value: assertDecimalStr(value),
    ...(revision !== undefined ? { revision } : {}),
  };
}

describe("Tiered Data Storage & Venue Capabilities E2E Acceptance (Ticket 04)", () => {
  it("deduplicates concurrent historical download chunks and live realtime closed bars/derivatives on archived Binance perp without lookahead bias", async () => {
    const dataDir = makeTempDir();
    const t0 = Date.UTC(2026, 11, 1, 0, 0, 0);
    // 6 consecutive 1m bars: [0..3] from historical backfill, [3..5] overlapping + live stream + revision on bar 3
    const histBars: BarRecord[] = [
      makeBar("BINANCE:BTC-USDT-PERP", t0 + 0 * MIN_MS, t0 + 1 * MIN_MS, "90000"),
      makeBar("BINANCE:BTC-USDT-PERP", t0 + 1 * MIN_MS, t0 + 2 * MIN_MS, "90010"),
      makeBar("BINANCE:BTC-USDT-PERP", t0 + 2 * MIN_MS, t0 + 3 * MIN_MS, "90020"),
      makeBar("BINANCE:BTC-USDT-PERP", t0 + 3 * MIN_MS, t0 + 4 * MIN_MS, "90030", { revision: 1 }),
    ];
    const liveTicks: MarketTickEvent[] = [
      // Overlapping bar 3 arriving slightly later as a revision (must overwrite bar 3 on cutoff >= tsAvailable, never duplicate!)
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: t0 + 3 * MIN_MS,
        tsAvailable: t0 + 4 * MIN_MS + 150,
        bar: makeBar("BINANCE:BTC-USDT-PERP", t0 + 3 * MIN_MS, t0 + 4 * MIN_MS + 150, "90035", {
          revision: 2,
          takerBuyVolume: "62",
        }),
        isBarClosed: true,
      },
      // Intra-bar unclosed tick must never be persisted
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: t0 + 4 * MIN_MS,
        tsAvailable: t0 + 4 * MIN_MS + 30_000,
        bar: {
          ...makeBar("BINANCE:BTC-USDT-PERP", t0 + 4 * MIN_MS, t0 + 4 * MIN_MS + 30_000, "90042"),
          isClosed: false,
        },
        isBarClosed: false,
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: t0 + 4 * MIN_MS,
        tsAvailable: t0 + 5 * MIN_MS,
        bar: makeBar("BINANCE:BTC-USDT-PERP", t0 + 4 * MIN_MS, t0 + 5 * MIN_MS, "90040"),
        isBarClosed: true,
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: t0 + 5 * MIN_MS,
        tsAvailable: t0 + 6 * MIN_MS,
        bar: makeBar("BINANCE:BTC-USDT-PERP", t0 + 5 * MIN_MS, t0 + 6 * MIN_MS, "90050"),
        isBarClosed: true,
      },
    ];

    const histDerivs: DerivativeRecord[] = [
      makeDeriv("BINANCE:BTC-USDT-PERP", "open_interest", t0, t0 + 5_000, "10000"),
      makeDeriv("BINANCE:BTC-USDT-PERP", "funding_rate", t0, t0 + 5_000, "0.0001"),
    ];
    const liveDerivs: DerivativeRecord[] = [
      // Overlapping open_interest revision arriving after midView cutoff + newer tsEvent
      makeDeriv("BINANCE:BTC-USDT-PERP", "open_interest", t0, t0 + 4 * MIN_MS + 180, "10150", 2),
      makeDeriv("BINANCE:BTC-USDT-PERP", "open_interest", t0 + 5 * MIN_MS, t0 + 5 * MIN_MS + 2_000, "10500"),
    ];

    const concurrentFeed: MarketFeed = {
      async fetchHistoricalBars(inst, _tf, opts: HistoricalQueryOptions) {
        // Yield microtask to overlap with live stream ingestion
        await Promise.resolve();
        const since = opts.sinceTs ?? 0;
        const until = opts.untilTs ?? Number.MAX_SAFE_INTEGER;
        return histBars.filter(
          (b) => b.instrumentId === inst.instrumentId && b.tsEvent >= since && b.tsEvent <= until,
        );
      },
      async fetchHistoricalDerivatives(inst, kinds) {
        await Promise.resolve();
        return histDerivs.filter(
          (d) => d.instrumentId === inst.instrumentId && kinds.includes(d.kind),
        );
      },
      async *streamBars() {
        for (const tick of liveTicks) {
          await Promise.resolve();
          yield tick;
        }
      },
      async *streamDerivatives() {
        for (const rec of liveDerivs) {
          await Promise.resolve();
          yield rec;
        }
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: concurrentFeed,
      flushThreshold: 1000,
      now: () => t0 + 10 * MIN_MS,
    });
    cleanups.push(() => foundation.close());

    // Launch historical download job AND live bar/derivative streams concurrently
    const downloadPromise = foundation.enqueueDownloadJob({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframes: ["1m"],
      includeDerivatives: true,
      startTs: t0,
      endTs: t0 + 3 * MIN_MS,
    });
    const streamBarsPromise = (async () => {
      const received: MarketTickEvent[] = [];
      for await (const tick of foundation.subscribeRealtime("BINANCE:BTC-USDT-PERP", "1m")) {
        received.push(tick);
      }
      return received;
    })();
    const streamDerivsPromise = (async () => {
      const received: DerivativeRecord[] = [];
      for await (const rec of foundation.subscribeDerivatives("BINANCE:BTC-USDT-PERP")) {
        received.push(rec);
      }
      return received;
    })();

    const [job] = await Promise.all([downloadPromise, streamBarsPromise, streamDerivsPromise]);
    await foundation.waitForDownloadsIdle();
    const completedJob = foundation.listDownloadJobs().find((j) => j.jobId === job.jobId);
    expect(completedJob?.state).toBe("COMPLETED");

    // Check PIT view BEFORE bar 3 revision & BEFORE bars 4-5 arrived (strict zero lookahead!)
    const midView = await foundation.queryPit({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: t0 + 4 * MIN_MS + 50,
      limitBars: 100,
      includeDerivatives: true,
    });
    expect(midView.bars.map((b) => b.tsEvent)).toEqual([
      t0 + 0 * MIN_MS,
      t0 + 1 * MIN_MS,
      t0 + 2 * MIN_MS,
      t0 + 3 * MIN_MS,
    ]);
    expect(midView.bars[3]?.close).toBe("90030"); // Revision 1 only; revision 2 at +150ms must not leak
    expect(
      midView.derivatives.find((d) => d.kind === "open_interest" && d.tsEvent === t0)?.value,
    ).toBe("10000");

    // Check full PIT view AFTER all chunks + live bars + revisions (both before and after ColdStore flush)
    const verifyFullView = async () => {
      const fullView = await foundation.queryPit({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: t0 + 10 * MIN_MS,
        limitBars: 100,
        includeDerivatives: true,
      });
      expect(fullView.bars).toHaveLength(6);
      expect(fullView.bars.map((b) => b.tsEvent)).toEqual([
        t0 + 0 * MIN_MS,
        t0 + 1 * MIN_MS,
        t0 + 2 * MIN_MS,
        t0 + 3 * MIN_MS,
        t0 + 4 * MIN_MS,
        t0 + 5 * MIN_MS,
      ]);
      expect(fullView.bars[3]?.close).toBe("90035");
      expect(fullView.bars[3]?.takerBuyVolume).toBe("62");
      const oiRows = fullView.derivatives.filter((d) => d.kind === "open_interest");
      expect(oiRows).toHaveLength(2);
      expect(oiRows[0]?.value).toBe("10150");
      expect(oiRows[1]?.value).toBe("10500");
    };

    await verifyFullView();
    await foundation.flushColdStore();
    await verifyFullView();

    const datasets = await foundation.listLocalDatasets();
    expect(datasets).toHaveLength(1);
    const binanceDs = datasets[0]!;
    expect(binanceDs.instrumentId).toBe("BINANCE:BTC-USDT-PERP");
    expect(binanceDs.hasGaps).toBe(false);
    expect(binanceDs.timeframes[0]?.barCount).toBe(6);
    expect(binanceDs.timeframes[0]?.gapWindows).toEqual([]);
  });

  it("isolates casual OKX viewing in ViewingCache, preserves SHA-256-verified EvidenceSnapshot after clearViewingCache(), and leaves listLocalDatasets() untouched", async () => {
    const dataDir = makeTempDir();
    const okxSol = OKX_EXCHANGE_MARKETS.find((m) => m.instrumentId === "OKX:SOL-USDT-PERP")!;
    const t0 = Date.UTC(2026, 11, 2, 12, 0, 0);

    const okxBars: BarRecord[] = [
      makeBar(okxSol.instrumentId, t0, t0 + MIN_MS, "210.5"),
      makeBar(okxSol.instrumentId, t0 + MIN_MS, t0 + 2 * MIN_MS, "212.0"),
    ];
    const okxDeriv = makeDeriv(okxSol.instrumentId, "funding_rate", t0, t0 + 5_000, "0.0002");
    const okxLiq: LiquidationRecord = {
      instrumentId: okxSol.instrumentId,
      tsEvent: t0 + 70_000,
      tsAvailable: t0 + 70_200,
      side: "short",
      price: assertDecimalStr("211.8"),
      qty: assertDecimalStr("100"),
      notional: assertDecimalStr("21180"),
      source: "ws",
      eventId: "okx-sol-liq-1",
    };
    const okxOb: OrderBookSummaryRecord = {
      instrumentId: okxSol.instrumentId,
      tsEvent: t0 + 65_000,
      tsAvailable: t0 + 65_100,
      bestBid: assertDecimalStr("211.7"),
      bestAsk: assertDecimalStr("211.9"),
      spreadBps: assertDecimalStr("9.44"),
      bidDepth05Pct: assertDecimalStr("400000"),
      askDepth05Pct: assertDecimalStr("380000"),
      obi05Pct: assertDecimalStr("0.0256"),
      bidDepth20Pct: assertDecimalStr("1200000"),
      askDepth20Pct: assertDecimalStr("1100000"),
      obi20Pct: assertDecimalStr("0.0435"),
      wallBandPct: assertDecimalStr("0.05"),
      bidWallPrice: assertDecimalStr("210.0"),
      bidWallNotional: assertDecimalStr("600000"),
      askWallPrice: assertDecimalStr("214.0"),
      askWallNotional: assertDecimalStr("550000"),
    };

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars(inst) {
        if (inst.instrumentId === okxSol.instrumentId) {
          return okxBars;
        }
        return [makeBar(inst.instrumentId, t0, t0 + MIN_MS, "95000")];
      },
      async fetchHistoricalDerivatives(inst) {
        if (inst.instrumentId === okxSol.instrumentId) {
          return [okxDeriv];
        }
        return [];
      },
      async fetchRecentLiquidations(inst) {
        return inst.instrumentId === okxSol.instrumentId ? [okxLiq] : [];
      },
      async fetchOrderBookSummary(inst) {
        return inst.instrumentId === okxSol.instrumentId ? okxOb : null;
      },
      async *streamBars() {},
      async *streamDerivatives() {},
    };

    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      port: 0,
      marketFeed: mockFeed,
      now: () => t0 + 5 * MIN_MS,
    });
    cleanups.push(() => daemon.stop());

    // 1. Archive BINANCE:BTC-USDT-PERP via ingestBar so listLocalDatasets() is non-empty baseline
    await daemon.dataFoundation.ingestBar(
      makeBar("BINANCE:BTC-USDT-PERP", t0, t0 + MIN_MS, "95000"),
    );
    const baselineDatasets = await daemon.dataFoundation.listLocalDatasets();
    expect(baselineDatasets.map((d) => d.instrumentId)).toEqual(["BINANCE:BTC-USDT-PERP"]);

    // 2. Casually view unarchived OKX:SOL-USDT-PERP and draw a HUMAN key_level overlay (must NOT promote!)
    daemon.dataFoundation.registerInstrument(okxSol);
    await daemon.dataFoundation.ensureRecentHistory(okxSol.instrumentId, "1m", 200);
    await daemon.core.upsertOverlay({
      overlayId: "human-sol-level",
      instrumentId: okxSol.instrumentId,
      timeframe: "1m",
      kind: "key_level",
      source: "HUMAN",
      title: "Casual SOL Support",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("210.0"),
        startTs: t0,
      },
      lineage: [],
      active: true,
      createdTs: t0 + 2 * MIN_MS,
      updatedTs: t0 + 2 * MIN_MS,
    });

    expect(daemon.dataFoundation.isArchivedInstrument(okxSol.instrumentId)).toBe(false);
    expect(daemon.dataFoundation.getViewingCacheStats().instrumentIds).toEqual([okxSol.instrumentId]);
    expect((await daemon.dataFoundation.listLocalDatasets()).map((d) => d.instrumentId)).toEqual([
      "BINANCE:BTC-USDT-PERP",
    ]);

    // 3. Freeze self-contained EvidenceSnapshot while casually viewing OKX:SOL-USDT-PERP
    const cutoffTs = t0 + 2 * MIN_MS;
    const frozen = await daemon.dataFoundation.freezeEvidenceSnapshot(
      {
        instrumentId: okxSol.instrumentId,
        timeframe: "1m",
        cutoffTs,
        limitBars: 200,
        includeDerivatives: true,
        includeLiquidations: true,
        includeOrderBookSummaries: true,
      },
      "MANUAL_VIEW",
    );
    expect(frozen.view?.bars).toHaveLength(2);
    expect(frozen.view?.derivatives).toHaveLength(1);
    expect(frozen.view?.liquidations).toHaveLength(1);
    expect(frozen.view?.orderBookSummaries).toHaveLength(1);
    expect(frozen.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(frozen.parquetPath).toBeTruthy();

    // 4. Clear ViewingCache via PermissionGateway HTTP endpoint (HUMAN)
    const clearRes = await fetch(`${daemon.descriptor.baseUrl}/api/viewing-cache/clear`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(clearRes.status).toBe(200);
    expect(daemon.dataFoundation.getViewingCacheStats().instrumentCount).toBe(0);

    // 5. listLocalDatasets() remains untouched (only BINANCE:BTC-USDT-PERP)
    expect((await daemon.dataFoundation.listLocalDatasets()).map((d) => d.instrumentId)).toEqual([
      "BINANCE:BTC-USDT-PERP",
    ]);

    // 6. EvidenceSnapshot readback after ViewingCache wipe matches SHA-256 100%
    const readback = await daemon.dataFoundation.getEvidenceSnapshot(frozen.snapshotId);
    expect(readback).not.toBeNull();
    expect(readback!.sha256).toBe(frozen.sha256);
    const snapManifest = JSON.parse(
      readFileSync(path.join(dataDir, "snapshots", `${frozen.snapshotId}.manifest.json`), "utf8"),
    ) as { sha256: string; parquetSha256: string };
    expect(snapManifest.sha256).toBe(frozen.sha256);
    const actualParquetHash = createHash("sha256")
      .update(readFileSync(frozen.parquetPath!))
      .digest("hex");
    expect(actualParquetHash).toBe(snapManifest.parquetSha256);
    expect(readback!.view?.bars).toHaveLength(2);
    expect(readback!.view?.derivatives).toHaveLength(1);
    expect(readback!.view?.liquidations).toHaveLength(1);
    expect(readback!.view?.orderBookSummaries).toHaveLength(1);
  });

  it("surfaces Research Tool coverage warnings via daemon /api/research/scan for pre-2020-09 Binance OI, pre-5d OKX taker volume, and isolated cross-venue data", async () => {
    const dataDir = makeTempDir();
    const refNowTs = Date.UTC(2026, 11, 10, 0, 0, 0);
    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      port: 0,
      now: () => refNowTs,
    });
    cleanups.push(() => daemon.stop());

    // Seed Binance 2020-08-30 .. 2020-09-02 (OI only from 2020-09-01)
    const binancePreStart = Date.UTC(2020, 7, 30, 0, 0, 0);
    const binanceOiStart = Date.UTC(2020, 8, 1, 0, 0, 0);
    const binanceEnd = Date.UTC(2020, 8, 2, 0, 0, 0);
    for (let ts = binancePreStart; ts <= binanceEnd; ts += HOUR_MS) {
      await daemon.dataFoundation.ingestBar({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        tsEvent: ts,
        tsAvailable: ts + HOUR_MS,
        open: assertDecimalStr("11600"),
        high: assertDecimalStr("11650"),
        low: assertDecimalStr("11550"),
        close: assertDecimalStr("11610"),
        volume: assertDecimalStr("500"),
        takerBuyVolume: assertDecimalStr("280"),
        isClosed: true,
      });
      if (ts >= binanceOiStart) {
        await daemon.dataFoundation.ingestDerivative(
          makeDeriv("BINANCE:BTC-USDT-PERP", "open_interest", ts, ts + 5_000, "45000"),
        );
      }
    }

    // Seed OKX recent 10d 4h bars + taker_buy_volume only in last 5d, while Binance has full 10d derivatives
    const okxStart = refNowTs - 10 * DAY_MS;
    const okxFiveDays = refNowTs - 5 * DAY_MS;
    const stepMs = 4 * HOUR_MS;
    for (let ts = okxStart; ts <= refNowTs; ts += stepMs) {
      await daemon.dataFoundation.ingestBar({
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "4h",
        tsEvent: ts,
        tsAvailable: ts + stepMs,
        open: assertDecimalStr("95000"),
        high: assertDecimalStr("95100"),
        low: assertDecimalStr("94900"),
        close: assertDecimalStr("95020"),
        volume: assertDecimalStr("400"),
        isClosed: true,
      });
      await daemon.dataFoundation.ingestBar({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        tsEvent: ts,
        tsAvailable: ts + stepMs,
        open: assertDecimalStr("95000"),
        high: assertDecimalStr("95100"),
        low: assertDecimalStr("94900"),
        close: assertDecimalStr("95020"),
        volume: assertDecimalStr("400"),
        takerBuyVolume: assertDecimalStr("220"),
        isClosed: true,
      });
      await daemon.dataFoundation.ingestDerivative(
        makeDeriv("BINANCE:BTC-USDT-PERP", "open_interest", ts, ts + 5_000, "50000"),
      );
      await daemon.dataFoundation.ingestDerivative(
        makeDeriv("BINANCE:BTC-USDT-PERP", "taker_buy_volume", ts, ts + 5_000, "500"),
      );
      await daemon.dataFoundation.ingestDerivative(
        makeDeriv("BINANCE:BTC-USDT-PERP", "taker_sell_volume", ts, ts + 5_000, "450"),
      );
      if (ts >= okxFiveDays) {
        await daemon.dataFoundation.ingestDerivative(
          makeDeriv("OKX:BTC-USDT-PERP", "taker_buy_volume", ts, ts + 5_000, "200"),
        );
        await daemon.dataFoundation.ingestDerivative(
          makeDeriv("OKX:BTC-USDT-PERP", "taker_sell_volume", ts, ts + 5_000, "180"),
        );
      }
    }

    // Seed OKX 5m bars pre-5d (no taker_buy_volume) and post-5d (with taker_buy_volume)
    // matching OKX 5m taker lookback limit = 5 days
    const fiveMinMs = 5 * MIN_MS;
    for (let i = 0; i < 20; i += 1) {
      const preTs = okxStart + i * fiveMinMs;
      await daemon.dataFoundation.ingestBar({
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "5m",
        tsEvent: preTs,
        tsAvailable: preTs + fiveMinMs,
        open: assertDecimalStr("95000"),
        high: assertDecimalStr("95100"),
        low: assertDecimalStr("94900"),
        close: assertDecimalStr("95020"),
        volume: assertDecimalStr("400"),
        isClosed: true,
      });
      const postTs = okxFiveDays + i * fiveMinMs;
      await daemon.dataFoundation.ingestBar({
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "5m",
        tsEvent: postTs,
        tsAvailable: postTs + fiveMinMs,
        open: assertDecimalStr("95000"),
        high: assertDecimalStr("95100"),
        low: assertDecimalStr("94900"),
        close: assertDecimalStr("95020"),
        volume: assertDecimalStr("400"),
        isClosed: true,
      });
    }

    const postScan = async (body: Record<string, unknown>) => {
      const res = await fetch(`${daemon.descriptor.baseUrl}/api/research/scan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${daemon.descriptor.tokens.RESEARCH_SCRIPT}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { warnings: ResearchCoverageWarning[] };
    };

    const binancePreScan = await postScan({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      startTs: binancePreStart,
      endTs: binanceEnd,
      pluginIds: ["structure.liquidation-clusters"],
    });
    expect(
      binancePreScan.warnings.some(
        (w) => w.code === "VENUE_DERIVATIVE_HISTORY_BOUND" && w.dataKind === "open_interest",
      ),
    ).toBe(true);

    const okxPre5dTakerScan = await postScan({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "5m",
      startTs: okxStart,
      endTs: okxStart + 15 * fiveMinMs,
      pluginIds: ["indicator.orderflow-cvd"],
    });
    expect(
      okxPre5dTakerScan.warnings.some(
        (w) =>
          w.code === "VENUE_DERIVATIVE_LOOKBACK_BOUND" &&
          w.dataKind === "taker_buy_volume" &&
          w.venueMaxLookbackDays === 5,
      ),
    ).toBe(true);

    // Cross-venue isolation: OKX missing open_interest must warn even though BINANCE has all derivatives
    const okxOiScan = await postScan({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "4h",
      startTs: okxStart,
      endTs: refNowTs,
      pluginIds: ["structure.liquidation-clusters"],
    });
    expect(
      okxOiScan.warnings.some(
        (w) =>
          w.code === "MISSING_LOCAL_DERIVATIVE" &&
          w.dataKind === "open_interest" &&
          w.venue === "okx",
      ),
    ).toBe(true);
  }, 15_000);
});
