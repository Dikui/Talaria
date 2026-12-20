import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DataFoundationPort,
  type MarketTickEvent,
} from "@talaria/types";
import { BarConsolidator, DeterministicCore } from "../src/index.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-consolidator-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function make1mTick(
  instrumentId: string,
  minuteIndex: number,
  open: string,
  high: string,
  low: string,
  close: string,
  volume: string,
  isClosed: boolean,
  quoteVolume?: string,
  takerBuyVolume?: string,
): MarketTickEvent {
  const baseTs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const tsEvent = baseTs + minuteIndex * 60_000;
  const tsAvailable = tsEvent + (isClosed ? 60_000 : 15_000);
  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable,
    isBarClosed: isClosed,
    bar: {
      instrumentId,
      timeframe: "1m",
      tsEvent,
      tsAvailable,
      open: assertDecimalStr(open),
      high: assertDecimalStr(high),
      low: assertDecimalStr(low),
      close: assertDecimalStr(close),
      volume: assertDecimalStr(volume),
      ...(quoteVolume !== undefined ? { quoteVolume: assertDecimalStr(quoteVolume) } : {}),
      ...(takerBuyVolume !== undefined ? { takerBuyVolume: assertDecimalStr(takerBuyVolume) } : {}),
      isClosed,
    },
  };
}

describe("BarConsolidator", () => {
  it("synthesizes exact DecimalStr OHLCV and volumes for 1m -> 5m and emits preview until close", () => {
    const consolidator = new BarConsolidator();
    const id = "BINANCE:BTC-USDT-PERP";
    consolidator.setTargetTimeframes(id, ["5m"]);

    const openPreview = consolidator.ingest1mTick(
      make1mTick(id, 0, "100.1", "101.2", "99.8", "100.5", "1.1", false, "110.5", "0.6"),
    );
    expect(openPreview).toHaveLength(1);
    expect(openPreview[0]!.isBarClosed).toBe(false);
    expect(openPreview[0]!.bar.close).toBe("100.5");

    for (const [idx, o, h, l, c, v, qv, tb] of [
      [0, "100.1", "101.2", "99.8", "100.9", "1.1", "110.5", "0.6"],
      [1, "100.9", "102.5", "100.5", "102.0", "2.2", "222.0", "1.1"],
      [2, "102.0", "102.3", "98.7", "99.0", "3.3", "330.0", "1.2"],
      [3, "99.0", "100.0", "98.9", "99.7", "0.4", "39.8", "0.2"],
    ] as const) {
      const res = consolidator.ingest1mTick(make1mTick(id, idx, o, h, l, c, v, true, qv, tb));
      expect(res[0]!.isBarClosed).toBe(false);
    }

    const finalRes = consolidator.ingest1mTick(
      make1mTick(id, 4, "99.7", "101.0", "99.5", "100.8", "1.0", true, "100.7", "0.5"),
    );
    expect(finalRes).toHaveLength(1);
    expect(finalRes[0]!.isBarClosed).toBe(true);
    expect(finalRes[0]!.bar).toMatchObject({
      timeframe: "5m",
      open: "100.1",
      high: "102.5",
      low: "98.7",
      close: "100.8",
      volume: "8",
      quoteVolume: "803",
      takerBuyVolume: "3.6",
      isClosed: true,
    });
  });

  it("blocks higher-timeframe finalization when a 1m bar is missing and finalizes once backfilled", () => {
    const consolidator = new BarConsolidator();
    const id = "OKX:ETH-USDT-PERP";
    consolidator.setTargetTimeframes(id, ["5m"]);

    // Minutes 0, 1, 3, 4 close (minute 2 is missing)
    for (const idx of [0, 1, 3, 4]) {
      const res = consolidator.ingest1mTick(
        make1mTick(id, idx, "3000", "3010", "2990", "3005", "10", true),
      );
      expect(res[0]!.isBarClosed).toBe(false);
    }

    // Even when minute 5 (next bucket) arrives, bucket 0 must NOT finalize yet
    const nextBucket = consolidator.ingest1mTick(
      make1mTick(id, 5, "3005", "3015", "3000", "3012", "5", false),
    );
    expect(nextBucket[0]!.isBarClosed).toBe(false);

    // Backfilling missing minute 2 immediately finalizes bucket 0
    const missingBar: BarRecord = make1mTick(
      id,
      2,
      "3002",
      "3050",
      "2950",
      "3004",
      "25",
      true,
    ).bar;
    const finalized = consolidator.ingestBackfilled1mBars([missingBar]);
    expect(finalized).toHaveLength(1);
    expect(finalized[0]!.isBarClosed).toBe(true);
    expect(finalized[0]!.bar.high).toBe("3050");
    expect(finalized[0]!.bar.low).toBe("2950");
    expect(finalized[0]!.bar.volume).toBe("65");
  });

  it("drives a 5m alert inside DeterministicCore from 1m ticks without enqueue deadlock", async () => {
    const dir = makeTempDir();
    const instId = "BINANCE:BTC-USDT-PERP";
    const instrument = {
      instrumentId: instId,
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual" as const,
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    };
    const df: DataFoundationPort = {
      instruments: {
        get: (id) => (id === instId ? instrument : null),
        list: () => [instrument],
        findBySymbol: () => instrument,
      },
      async *subscribeRealtime() {},
      promoteToArchivedDataset: async () => false,
      queryPit: async (opts) => ({
        instrumentId: opts.instrumentId,
        instrument,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        bars: [],
        derivatives: [],
      }),
      freezeEvidenceSnapshot: async (opts) => ({
        snapshotId: `snap-${opts.timeframe}-${opts.cutoffTs}`,
        instrumentId: opts.instrumentId,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        reason: "ALERT_TRIGGER",
        createdTs: opts.cutoffTs,
        sha256: "abc",
        barCount: 0,
        derivativeCount: 0,
        view: {
          instrumentId: opts.instrumentId,
          instrument,
          timeframe: opts.timeframe,
          cutoffTs: opts.cutoffTs,
          bars: [],
          derivatives: [],
        },
      }),
      getEvidenceSnapshot: async () => null,
    };

    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => Date.UTC(2026, 0, 1, 0, 5, 0),
    });
    await core.initialize();
    cleanups.push(() => core.close());

    await core.upsertAlertRule({
      alertId: "alert-5m-cross",
      instrumentId: instId,
      timeframe: "5m",
      name: "5m cross above 100",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: Date.UTC(2026, 0, 1, 0, 0, 0),
      updatedTs: Date.UTC(2026, 0, 1, 0, 0, 0),
    });
    core.getBarConsolidator().setTargetTimeframes(instId, ["5m"]);

    const triggers0 = await core.processMarketTick(
      make1mTick(instId, 0, "98", "99", "97", "99", "1", true),
    );
    expect(triggers0).toHaveLength(0);

    const triggers1 = await core.processMarketTick(
      make1mTick(instId, 1, "99", "101", "99", "101", "2", false),
    );
    expect(triggers1).toHaveLength(1);
    expect(triggers1[0]!.timeframe).toBe("5m");
    expect(triggers1[0]!.alertId).toBe("alert-5m-cross");
  });

  it("handles first-minute backfill before live minute 1 and out-of-order delayed bucket backfill", () => {
    const consolidator = new BarConsolidator();
    const instId = "BINANCE:BTC-USDT-PERP";
    consolidator.setTargetTimeframes(instId, ["5m"]);

    // Case A: Live minute 1 starts tracking bucket 0, then missing minute 0 arrives via gap backfill
    expect(
      consolidator.ingest1mTick(make1mTick(instId, 1, "100", "102", "99", "101", "1", true))[0]
        ?.isBarClosed,
    ).toBe(false);
    const backfilledMin0 = make1mTick(instId, 0, "100", "101", "99", "100", "1", true).bar;
    expect(consolidator.ingestBackfilled1mBars([backfilledMin0])).toEqual([]);
    for (let m = 2; m <= 3; m += 1) {
      const ev = consolidator.ingest1mTick(make1mTick(instId, m, "100", "102", "99", "101", "1", true));
      expect(ev[0]?.isBarClosed).toBe(false);
    }
    const doneA = consolidator.ingest1mTick(make1mTick(instId, 4, "101", "103", "100", "102", "1", true));
    expect(doneA).toHaveLength(1);
    expect(doneA[0]!.isBarClosed).toBe(true);
    expect(doneA[0]!.tsEvent).toBe(Date.UTC(2026, 0, 1, 0, 0, 0));

    // Case B: Bucket T0 (min 5..9) misses min 7, Bucket T1 (min 10..14) finalizes first, then min 7 backfills
    for (const m of [5, 6, 8, 9]) {
      consolidator.ingest1mTick(make1mTick(instId, m, "100", "101", "99", "100", "1", true));
    }
    let finalizedT1 = false;
    for (let m = 10; m <= 14; m += 1) {
      const ev = consolidator.ingest1mTick(make1mTick(instId, m, "110", "111", "109", "110", "1", true));
      if (ev.some((t) => t.isBarClosed && t.tsEvent === Date.UTC(2026, 0, 1, 0, 10, 0))) {
        finalizedT1 = true;
      }
    }
    expect(finalizedT1).toBe(true);

    const lateFill = consolidator.ingestBackfilled1mBars([
      make1mTick(instId, 7, "102", "105", "98", "104", "3", true).bar,
    ]);
    expect(lateFill).toHaveLength(1);
    expect(lateFill[0]!.isBarClosed).toBe(true);
    expect(lateFill[0]!.tsEvent).toBe(Date.UTC(2026, 0, 1, 0, 5, 0));
    expect(lateFill[0]!.bar.high).toBe("105");
  });

  it("ignores pre-live historical backfill and rejects buckets at or below evicted watermark", () => {
    const consolidator = new BarConsolidator();
    const instId = "BINANCE:BTC-USDT-PERP";
    consolidator.setTargetTimeframes(instId, ["5m"]);

    // 250 historical 1m bars arriving before any live tick must yield ZERO synthesized closes
    const histBars: BarRecord[] = [];
    for (let m = 0; m < 250; m += 1) {
      histBars.push(make1mTick(instId, m, "100", "105", "95", "102", "1", true).bar);
    }
    expect(consolidator.ingestBackfilled1mBars(histBars)).toEqual([]);

    // Start live tracking at bucket 50 (minutes 250..254)
    consolidator.ingest1mTick(make1mTick(instId, 250, "100", "101", "99", "100", "1", true));
    // Pre-live backfill (minute 249 and earlier) is still ignored
    expect(
      consolidator.ingestBackfilled1mBars([
        make1mTick(instId, 249, "100", "101", "99", "100", "1", true).bar,
      ]),
    ).toEqual([]);

    // Finalize 34 live buckets (buckets 50..83) so bucket 50 is evicted past MAX_FINALIZED=32
    for (let b = 50; b <= 83; b += 1) {
      for (let off = 0; off < 5; off += 1) {
        consolidator.ingest1mTick(
          make1mTick(instId, b * 5 + off, "100", "101", "99", "100", "1", true),
        );
      }
    }
    // Replaying bucket 50 (evicted below watermark) must never re-finalize
    const replayOld = [0, 1, 2, 3, 4].map(
      (off) => make1mTick(instId, 50 * 5 + off, "100", "200", "50", "150", "10", true).bar,
    );
    expect(consolidator.ingestBackfilled1mBars(replayOld)).toEqual([]);
  });
});
