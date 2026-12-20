import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SCANNER_CONFIG,
  ScannerConfigSchema,
  assertDecimalStr,
  type CoreEvent,
  type DataFoundationPort,
  type MarketTickerSnapshot,
} from "@talaria/types";
import { DeterministicCore, evaluateDynamicCandidatePool } from "../src/index.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-scanner-core-"));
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

function makeSnap(
  id: string,
  venue: string,
  quoteVol: string,
  changePct: string,
  overrides: Partial<MarketTickerSnapshot> = {},
): MarketTickerSnapshot {
  const base = id.split(":")[1]!.split("-")[0]!;
  return {
    instrumentId: id,
    venue,
    symbol: `${base}/USDT:USDT`,
    contractType: "perpetual",
    lastPrice: assertDecimalStr("100"),
    priceChangePct24h: assertDecimalStr(changePct),
    quoteVolume24h: assertDecimalStr(quoteVol),
    tsEvent: 1_700_000_000_000,
    tsAvailable: 1_700_000_000_000,
    ...overrides,
  };
}

describe("evaluateDynamicCandidatePool", () => {
  it("runs two-track top_volume(30) + anomaly(20) capped at maxPoolSize(50) with merged reasons and diffs", () => {
    const snapshots: MarketTickerSnapshot[] = [];
    for (let i = 1; i <= 40; i += 1) {
      snapshots.push(
        makeSnap(
          `BINANCE:TOP${String(i).padStart(2, "0")}-USDT-PERP`,
          "binance",
          String((100 - i) * 10_000_000),
          i === 1 ? "9.5" : "1.0",
        ),
      );
    }
    for (let i = 1; i <= 25; i += 1) {
      snapshots.push(
        makeSnap(
          `OKX:MOV${String(i).padStart(2, "0")}-USDT-PERP`,
          "okx",
          "8000000",
          String(6 + i),
          { fundingRate: i === 25 ? assertDecimalStr("-0.0012") : undefined },
        ),
      );
    }
    // Spot and below-threshold contracts must be excluded
    snapshots.push(
      makeSnap("BINANCE:LOWVOL-USDT-PERP", "binance", "1000000", "25"),
      makeSnap("BINANCE:BTC-USDT-SPOT", "binance", "9000000000", "15", { contractType: "spot" }),
    );

    const first = evaluateDynamicCandidatePool({
      snapshots,
      config: DEFAULT_SCANNER_CONFIG,
      previousPool: null,
      previousBaseline: new Map(),
      nowTs: 1_700_000_000_000,
    });

    expect(first.entries).toHaveLength(50);
    expect(first.totalUniverseCount).toBe(66);
    expect(first.entries[0]!.instrumentId).toBe("BINANCE:TOP01-USDT-PERP");
    expect(first.entries[0]!.reasons).toEqual(["top_volume", "price_mover"]);
    expect(first.entries.some((e) => e.instrumentId === "BINANCE:LOWVOL-USDT-PERP")).toBe(false);
    expect(first.entries.some((e) => e.instrumentId === "BINANCE:BTC-USDT-SPOT")).toBe(false);
    expect(first.addedInstrumentIds).toHaveLength(50);
    expect(first.removedInstrumentIds).toEqual([]);

    // Next refresh detects volume_spike and oi_mover against previous baseline
    const baseline = new Map<string, MarketTickerSnapshot>();
    for (const s of snapshots) baseline.set(s.instrumentId, s);
    const spikeSnap = makeSnap("OKX:SPIKE-USDT-PERP", "okx", "12000000", "2.0", {
      openInterestValue: assertDecimalStr("110000000"),
    });
    baseline.set(
      "OKX:SPIKE-USDT-PERP",
      makeSnap("OKX:SPIKE-USDT-PERP", "okx", "10000000", "1.0", {
        openInterestValue: assertDecimalStr("100000000"),
      }),
    );

    const second = evaluateDynamicCandidatePool({
      snapshots: [...snapshots, spikeSnap],
      config: { ...DEFAULT_SCANNER_CONFIG, topVolumeCount: 2, anomalyCount: 2, maxPoolSize: 4 },
      previousPool: first,
      previousBaseline: baseline,
      nowTs: 1_700_000_300_000,
    });

    expect(second.entries).toHaveLength(4);
    const spikeEntry = second.entries.find((e) => e.instrumentId === "OKX:SPIKE-USDT-PERP");
    expect(spikeEntry?.reasons).toContain("volume_spike");
    expect(spikeEntry?.reasons).toContain("oi_mover");
    expect(second.entries[0]!.enteredPoolTs).toBe(1_700_000_000_000);
    expect(second.removedInstrumentIds.length).toBeGreaterThan(0);
  });

  it("excludes stale tsEvent snapshots, keeps real lastSeenTs, and rejects unsupported venues", () => {
    const nowTs = 1_700_000_900_000;
    const pool = evaluateDynamicCandidatePool({
      snapshots: [
        makeSnap("BINANCE:FRESH-USDT-PERP", "binance", "100000000", "8.0", {
          tsEvent: nowTs - 15_000,
          tsAvailable: nowTs - 15_000,
        }),
        makeSnap("OKX:STALE-USDT-PERP", "okx", "900000000", "25.0", {
          tsEvent: nowTs - 700_000,
          tsAvailable: nowTs - 700_000,
        }),
      ],
      config: DEFAULT_SCANNER_CONFIG,
      previousPool: null,
      previousBaseline: new Map(),
      nowTs,
    });
    expect(pool.totalUniverseCount).toBe(1);
    expect(pool.entries.map((e) => e.instrumentId)).toEqual(["BINANCE:FRESH-USDT-PERP"]);
    expect(pool.entries[0]!.lastSeenTs).toBe(nowTs - 15_000);

    expect(() =>
      ScannerConfigSchema.parse({ ...DEFAULT_SCANNER_CONFIG, venues: ["bybit"] }),
    ).toThrow();
  });
});

describe("DeterministicCore Market Scanner integration", () => {
  it("silently refreshes pool, persists config updates, and emits no alert/wakeup or archive promotion", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "core_state.sqlite");
    const tickerBatch: readonly MarketTickerSnapshot[] = [
      makeSnap("BINANCE:SOL-USDT-PERP", "binance", "500000000", "7.5", {
        fundingRate: assertDecimalStr("0.0009"),
      }),
      makeSnap("OKX:SUI-USDT-PERP", "okx", "90000000", "2.1"),
    ];
    let promotedCount = 0;
    const df: DataFoundationPort = {
      instruments: {
        get: () => null,
        list: () => [],
        findBySymbol: () => null,
      },
      async *subscribeRealtime() {},
      getLatestMarketTickers: (venue) =>
        venue ? tickerBatch.filter((t) => t.venue === venue) : tickerBatch,
      async *subscribeMarketTickers(venues, signal) {
        const want = new Set(venues ?? ["binance", "okx"]);
        if (!signal?.aborted) {
          yield tickerBatch.filter((t) => want.has(t.venue));
        }
      },
      isArchivedInstrument: () => false,
      promoteToArchivedDataset: async () => {
        promotedCount += 1;
        return true;
      },
      queryPit: async () => {
        throw new Error("Market scanner must never query PIT bars");
      },
      freezeEvidenceSnapshot: async () => {
        throw new Error("Market scanner must never freeze evidence snapshots");
      },
      getEvidenceSnapshot: async () => null,
    };

    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath,
      includeClassicIndicators: false,
      enableMarketScanner: true,
      now: () => 1_700_000_000_000,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    const events: CoreEvent[] = [];
    core.eventStream.subscribe((event) => events.push(event));

    // Wait briefly for initial ticker batch delivery
    await new Promise((r) => setTimeout(r, 30));

    const updated = core.updateScannerConfig(
      { maxPoolSize: 1, topVolumeCount: 1, anomalyCount: 0, venues: ["binance", "okx"] },
      "tester",
    );
    expect(updated.config.maxPoolSize).toBe(1);
    expect(updated.pool.entries).toHaveLength(1);
    expect(updated.pool.entries[0]!.instrumentId).toBe("BINANCE:SOL-USDT-PERP");

    expect(events.some((e) => e.type === "scanner.config_updated")).toBe(true);
    expect(events.some((e) => e.type === "scanner.pool_updated")).toBe(true);
    expect(events.some((e) => e.type === "alert.triggered")).toBe(false);
    expect(events.some((e) => e.type === "wakeup.created")).toBe(false);
    expect(promotedCount).toBe(0);

    core.close();

    // Reopen core and verify config persisted
    const core2 = new DeterministicCore({
      dataFoundation: df,
      dbPath,
      includeClassicIndicators: false,
      enableMarketScanner: false,
      now: () => 1_700_000_100_000,
    });
    await core2.initialize();
    cleanups.push(() => core2.close());
    expect(core2.getScannerConfig().maxPoolSize).toBe(1);
    expect(core2.getScannerConfig().updatedBy).toBe("tester");
  });

  it("evicts dropped/stale symbols from previousTickerBaseline so re-entry does not compare against stale OI/volume", async () => {
    const dir = makeTempDir();
    let nowTs = 1_700_000_000_000;
    let currentTickers: MarketTickerSnapshot[] = [
      makeSnap("BINANCE:OLD-USDT-PERP", "binance", "10000000", "1.0", {
        openInterestValue: assertDecimalStr("10000000"),
        tsEvent: nowTs,
        tsAvailable: nowTs,
      }),
    ];
    const df: DataFoundationPort = {
      instruments: { get: () => null, list: () => [], findBySymbol: () => null },
      async *subscribeRealtime() {},
      getLatestMarketTickers: () => currentTickers,
      isArchivedInstrument: () => false,
      queryPit: async () => {
        throw new Error("no pit");
      },
      freezeEvidenceSnapshot: async () => {
        throw new Error("no snap");
      },
      getEvidenceSnapshot: async () => null,
    };
    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      enableMarketScanner: false,
      now: () => nowTs,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    core.refreshMarketScannerNow();
    // Symbol drops out for one refresh -> evicted from baseline
    nowTs += 300_000;
    currentTickers = [];
    core.refreshMarketScannerNow();

    // Symbol re-enters with larger volume/OI -> must NOT flag volume_spike/oi_mover vs dropped baseline
    nowTs += 300_000;
    currentTickers = [
      makeSnap("BINANCE:OLD-USDT-PERP", "binance", "15000000", "1.0", {
        openInterestValue: assertDecimalStr("20000000"),
        tsEvent: nowTs,
        tsAvailable: nowTs,
      }),
    ];
    const pool = core.refreshMarketScannerNow();
    const entry = pool.entries.find((e) => e.instrumentId === "BINANCE:OLD-USDT-PERP");
    expect(entry?.reasons).not.toContain("volume_spike");
    expect(entry?.reasons).not.toContain("oi_mover");
  });

  it("ignores stale baseline snapshots after sleeping across multiple refresh intervals", async () => {
    const dir = makeTempDir();
    let nowTs = 1_700_000_000_000;
    let currentTickers: MarketTickerSnapshot[] = [
      makeSnap("BINANCE:SLEEP-USDT-PERP", "binance", "10000000", "1.0", {
        openInterestValue: assertDecimalStr("10000000"),
        tsEvent: nowTs,
        tsAvailable: nowTs,
      }),
    ];
    const df: DataFoundationPort = {
      instruments: { get: () => null, list: () => [], findBySymbol: () => null },
      async *subscribeRealtime() {},
      getLatestMarketTickers: () => currentTickers,
      isArchivedInstrument: () => false,
      queryPit: async () => {
        throw new Error("no pit");
      },
      freezeEvidenceSnapshot: async () => {
        throw new Error("no snap");
      },
      getEvidenceSnapshot: async () => null,
    };
    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      enableMarketScanner: false,
      now: () => nowTs,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    core.refreshMarketScannerNow();
    // Simulate sleeping across multiple intervals (> maxAgeMs=600_000) without an empty intermediate refresh
    nowTs += 700_000;
    currentTickers = [
      makeSnap("BINANCE:SLEEP-USDT-PERP", "binance", "18000000", "1.0", {
        openInterestValue: assertDecimalStr("20000000"),
        tsEvent: nowTs,
        tsAvailable: nowTs,
      }),
    ];
    const pool = core.refreshMarketScannerNow();
    const entry = pool.entries.find((e) => e.instrumentId === "BINANCE:SLEEP-USDT-PERP");
    expect(entry?.reasons).not.toContain("volume_spike");
    expect(entry?.reasons).not.toContain("oi_mover");

    // Same-millisecond repeated config updates must bump updatedTs and pool.refreshedTs monotonically
    const firstCfg = core.updateScannerConfig({ maxPoolSize: 20 }, "tester");
    const secondCfg = core.updateScannerConfig({ maxPoolSize: 25 }, "tester");
    expect(secondCfg.config.updatedTs).toBeGreaterThan(firstCfg.config.updatedTs);
    expect(secondCfg.pool.refreshedTs).toBeGreaterThan(firstCfg.pool.refreshedTs);
  });
});
