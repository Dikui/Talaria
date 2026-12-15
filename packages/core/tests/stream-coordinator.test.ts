/**
 * Tests for DeterministicCore dynamic StreamCoordinator (focused ∪ active alerts)
 * and event forwarding (market.derivative, feed.status, download.updated, seriesMeta).
 * Provenance: Ticket 04, spec.md, docs/architecture.md §4.2.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type ArchivePromotionReason,
  type CoreEvent,
  type DataFoundationPort,
  type DerivativeRecord,
  type FeedStreamStatus,
  type Instrument,
  type LiquidationRecord,
  type MarketTickEvent,
  type OrderBookSummaryRecord,
  type Timeframe,
} from "@talaria/types";
import { DeterministicCore, MAX_PINNED_COLLECTORS, PluginRegistry } from "../src/index.js";

function makeInstrument(
  instrumentId: string,
  contractType: Instrument["contractType"] = "perpetual",
): Instrument {
  const base = instrumentId.includes("ETH")
    ? "ETH"
    : instrumentId.includes("SOL")
      ? "SOL"
      : instrumentId.includes("XRP")
        ? "XRP"
        : "BTC";
  return {
    instrumentId,
    venue: "okx",
    symbol: contractType === "spot" ? `${base}/USDT` : `${base}/USDT:USDT`,
    baseAsset: base,
    quoteAsset: "USDT",
    contractType,
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.01"),
    priceScale: 1,
    qtyScale: 2,
    active: true,
  };
}

function createStubDataFoundation(t0: number): {
  port: DataFoundationPort;
  activeLiqStreams: Set<string>;
  activeObStreams: Set<string>;
  activeDerivStreams: Set<string>;
  promotions: Array<{ readonly instrumentId: string; readonly reason: ArchivePromotionReason }>;
  emitDerivative: (rec: DerivativeRecord) => void;
  emitLiquidation: (rec: LiquidationRecord) => void;
  emitOrderBookSummary: (rec: OrderBookSummaryRecord) => void;
  emitFeedStatus: (st: FeedStreamStatus) => void;
  cleanup: () => void;
} {
  const instruments = new Map<string, Instrument>([
    ["OKX:BTC-USDT-PERP", makeInstrument("OKX:BTC-USDT-PERP")],
    ["OKX:ETH-USDT-PERP", makeInstrument("OKX:ETH-USDT-PERP")],
    ["OKX:SOL-USDT-PERP", makeInstrument("OKX:SOL-USDT-PERP")],
    ["OKX:BTC-USDT-SPOT", makeInstrument("OKX:BTC-USDT-SPOT", "spot")],
  ]);
  for (let i = 1; i <= 12; i += 1) {
    const id = `OKX:EXTRA${i}-USDT-PERP`;
    instruments.set(id, makeInstrument(id));
  }
  const derivListeners = new Set<(rec: DerivativeRecord) => void>();
  const liqListeners = new Set<(rec: LiquidationRecord) => void>();
  const obListeners = new Set<(rec: OrderBookSummaryRecord) => void>();
  const statusListeners = new Set<(st: FeedStreamStatus) => void>();
  const activeDerivStreams = new Set<string>();
  const activeLiqStreams = new Set<string>();
  const activeObStreams = new Set<string>();
  const promotions: Array<{ readonly instrumentId: string; readonly reason: ArchivePromotionReason }> =
    [];
  const aborts: Array<() => void> = [];

  const port: DataFoundationPort = {
    instruments: {
      get: (id) => instruments.get(id) ?? null,
      list: () => Array.from(instruments.values()),
      findBySymbol: () => null,
    },
    subscribeRealtime(instrumentId, timeframe) {
      return {
        async *[Symbol.asyncIterator](): AsyncIterator<MarketTickEvent> {
          let stopped = false;
          let wake: (() => void) | null = null;
          aborts.push(() => {
            stopped = true;
            wake?.();
          });
          emitStatus(statusListeners, {
            streamKey: `${instrumentId}:${timeframe}`,
            instrumentId,
            timeframe,
            kind: "bars",
            mode: "LIVE",
            reconnectAttempt: 0,
            gapCount: 0,
            updatedTs: t0,
          });
          while (!stopped) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        },
      };
    },
    subscribeDerivatives(instrumentId, _kinds, signal) {
      return {
        async *[Symbol.asyncIterator](): AsyncIterator<DerivativeRecord> {
          activeDerivStreams.add(instrumentId);
          try {
            while (!signal?.aborted) {
              await new Promise((r) => setTimeout(r, 20));
            }
          } finally {
            activeDerivStreams.delete(instrumentId);
          }
        },
      };
    },
    subscribeLiquidations(instrumentId, signal) {
      return {
        async *[Symbol.asyncIterator](): AsyncIterator<LiquidationRecord> {
          activeLiqStreams.add(instrumentId);
          try {
            while (!signal?.aborted) {
              await new Promise((r) => setTimeout(r, 20));
            }
          } finally {
            activeLiqStreams.delete(instrumentId);
          }
        },
      };
    },
    subscribeOrderBookSummaries(instrumentId, signal) {
      return {
        async *[Symbol.asyncIterator](): AsyncIterator<OrderBookSummaryRecord> {
          activeObStreams.add(instrumentId);
          try {
            while (!signal?.aborted) {
              await new Promise((r) => setTimeout(r, 20));
            }
          } finally {
            activeObStreams.delete(instrumentId);
          }
        },
      };
    },
    onDerivativeTick(listener) {
      derivListeners.add(listener);
      return () => derivListeners.delete(listener);
    },
    onLiquidationTick(listener) {
      liqListeners.add(listener);
      return () => liqListeners.delete(listener);
    },
    onOrderBookSummaryTick(listener) {
      obListeners.add(listener);
      return () => obListeners.delete(listener);
    },
    onFeedStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    async queryPit(opts) {
      const inst = instruments.get(opts.instrumentId)!;
      return {
        instrument: inst,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        bars: [
          {
            instrumentId: inst.instrumentId,
            timeframe: opts.timeframe,
            tsEvent: t0,
            tsAvailable: t0 + 60_000,
            open: assertDecimalStr("90000"),
            high: assertDecimalStr("90100"),
            low: assertDecimalStr("89900"),
            close: assertDecimalStr("90050"),
            volume: assertDecimalStr("5"),
            takerBuyVolume: assertDecimalStr("3"),
            isClosed: true,
          },
        ],
        derivatives: [],
      };
    },
    async freezeEvidenceSnapshot(opts, reason) {
      return {
        snapshotId: "snap-stub",
        instrumentId: opts.instrumentId,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        reason,
        sha256: "a".repeat(64),
        createdTs: t0,
        barCount: 1,
        derivativeCount: 0,
      };
    },
    async getEvidenceSnapshot() {
      return null;
    },
    async promoteToArchivedDataset(instrumentId, reason) {
      promotions.push({ instrumentId, reason });
      return true;
    },
  };

  return {
    port,
    activeLiqStreams,
    activeObStreams,
    activeDerivStreams,
    promotions,
    emitDerivative: (rec) => {
      for (const l of derivListeners) l(rec);
    },
    emitLiquidation: (rec) => {
      for (const l of liqListeners) l(rec);
    },
    emitOrderBookSummary: (rec) => {
      for (const l of obListeners) l(rec);
    },
    emitFeedStatus: (st) => emitStatus(statusListeners, st),
    cleanup: () => {
      for (const stop of aborts) stop();
    },
  };
}

function emitStatus(listeners: Set<(st: FeedStreamStatus) => void>, st: FeedStreamStatus): void {
  for (const l of listeners) l(st);
}

describe("DeterministicCore StreamCoordinator & Events (Ticket 04)", () => {
  it("manages the union of focused chart views and enabled alert rule streams", async () => {
    const t0 = 1_760_000_000_000;
    const stub = createStubDataFoundation(t0);
    const registry = new PluginRegistry({
      pluginsDir: path.resolve(import.meta.dirname, "../../../plugins"),
    });
    const core = new DeterministicCore({
      dataFoundation: stub.port,
      registry,
      dbPath: ":memory:",
      now: () => t0 + 120_000,
    });
    await core.initialize();

    const events: CoreEvent[] = [];
    core.eventStream.subscribe((evt) => events.push(evt));

    await core.setFocusedStreams([{ instrumentId: "OKX:BTC-USDT-PERP", timeframe: "1m" }]);
    expect(core.getManagedStreamKeys()).toEqual(["OKX:BTC-USDT-PERP:1m"]);
    expect(stub.promotions).toEqual([]);

    // Creating/editing overlays must NOT promote to archived dataset
    await core.upsertOverlay({
      overlayId: "ov-drawing-only-1",
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      source: "HUMAN",
      title: "Drawing Only",
      geometry: { kind: "key_level", price: assertDecimalStr("90000"), startTs: t0 },
      lineage: [],
      createdTs: t0,
      updatedTs: t0,
      active: true,
    });
    expect(stub.promotions).toEqual([]);

    // Disabled alert rule does NOT promote; enabled alert rule promotes
    await core.upsertAlertRule({
      alertId: "alert-disabled",
      instrumentId: "OKX:SOL-USDT-PERP",
      timeframe: "1m" as Timeframe,
      name: "Disabled alert",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("200") },
      enabled: false,
      cooldownMs: 60_000,
      createdTs: t0,
      updatedTs: t0,
    });
    expect(stub.promotions).toEqual([]);

    await core.upsertAlertRule({
      alertId: "alert-eth-15m",
      instrumentId: "OKX:ETH-USDT-PERP",
      timeframe: "15m" as Timeframe,
      name: "ETH breakout",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("3500") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: t0,
      updatedTs: t0,
    });
    expect(stub.promotions).toEqual([
      { instrumentId: "OKX:ETH-USDT-PERP", reason: "alert_rule" },
    ]);
    await core.setFocusedStreams([{ instrumentId: "OKX:SOL-USDT-PERP", timeframe: "1m" }]);

    expect(core.getManagedStreamKeys()).toEqual([
      "OKX:ETH-USDT-PERP:15m",
      "OKX:SOL-USDT-PERP:1m",
    ]);

    stub.emitDerivative({
      instrumentId: "OKX:SOL-USDT-PERP",
      kind: "mark_price",
      tsEvent: t0 + 60_000,
      tsAvailable: t0 + 61_000,
      value: assertDecimalStr("148.5"),
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(
      events.some((e) => e.type === "market.derivative" && e.record.instrumentId === "OKX:SOL-USDT-PERP"),
    ).toBe(true);
    expect(events.some((e) => e.type === "feed.status")).toBe(true);

    const state = await core.computeChartState("OKX:BTC-USDT-PERP", "1m", t0 + 120_000);
    expect(state.seriesMetaByPlugin?.["indicator.orderflow-cvd"]?.cvd?.pane).toBe("subpane");
    expect(state.seriesMetaByPlugin?.["indicator.perp-derivatives"]?.basisBps?.pane).toBe("subpane");

    stub.cleanup();
    core.close();
  });

  it("validates, persists, restores pinned perpetual collectors, keeps microstructure streams alive across focus switches, and emits liquidation/orderbook events", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "talaria-pinned-core-"));
    const dbPath = path.join(tempDir, "core_state.sqlite");
    const t0 = 1_760_000_000_000;
    const stub = createStubDataFoundation(t0);

    try {
      const core1 = new DeterministicCore({
        dataFoundation: stub.port,
        dbPath,
        now: () => t0 + 120_000,
      });
      await core1.initialize();

      await expect(core1.setPinnedCollectors(["OKX:UNKNOWN-PERP"])).rejects.toThrow();
      await expect(core1.setPinnedCollectors(["OKX:BTC-USDT-SPOT"])).rejects.toThrow();

      const tooMany = Array.from(
        { length: MAX_PINNED_COLLECTORS + 1 },
        (_, i) => `OKX:EXTRA${i + 1}-USDT-PERP`,
      );
      await expect(core1.setPinnedCollectors(tooMany)).rejects.toThrow();

      const events: CoreEvent[] = [];
      core1.eventStream.subscribe((evt) => events.push(evt));

      const saved = await core1.setPinnedCollectors([
        "OKX:BTC-USDT-PERP",
        "OKX:BTC-USDT-PERP",
        "OKX:ETH-USDT-PERP",
      ]);
      expect(saved).toEqual(["OKX:BTC-USDT-PERP", "OKX:ETH-USDT-PERP"]);
      expect(stub.promotions).toEqual([
        { instrumentId: "OKX:BTC-USDT-PERP", reason: "pinned_collector" },
        { instrumentId: "OKX:ETH-USDT-PERP", reason: "pinned_collector" },
      ]);
      expect(await core1.listPinnedCollectors()).toEqual([
        "OKX:BTC-USDT-PERP",
        "OKX:ETH-USDT-PERP",
      ]);
      expect(
        events.some(
          (e) =>
            e.type === "streams.pinned_updated" &&
            e.instrumentIds.length === 2 &&
            e.instrumentIds[0] === "OKX:BTC-USDT-PERP",
        ),
      ).toBe(true);

      await core1.setFocusedStreams([{ instrumentId: "OKX:SOL-USDT-PERP", timeframe: "15m" }]);
      await core1.setFocusedStreams([{ instrumentId: "OKX:BTC-USDT-SPOT", timeframe: "1m" }]);
      await new Promise((r) => setTimeout(r, 30));

      expect(core1.getManagedStreamKeys()).toEqual([
        "OKX:BTC-USDT-PERP:1m",
        "OKX:BTC-USDT-SPOT:1m",
        "OKX:ETH-USDT-PERP:1m",
      ]);
      expect(Array.from(stub.activeLiqStreams).sort()).toEqual([
        "OKX:BTC-USDT-PERP",
        "OKX:ETH-USDT-PERP",
      ]);
      expect(Array.from(stub.activeObStreams).sort()).toEqual([
        "OKX:BTC-USDT-PERP",
        "OKX:BTC-USDT-SPOT",
        "OKX:ETH-USDT-PERP",
      ]);
      expect(Array.from(stub.activeDerivStreams).sort()).toEqual([
        "OKX:BTC-USDT-PERP",
        "OKX:ETH-USDT-PERP",
      ]);

      stub.emitLiquidation({
        instrumentId: "OKX:BTC-USDT-PERP",
        tsEvent: t0 + 10_000,
        tsAvailable: t0 + 10_100,
        side: "long",
        price: assertDecimalStr("90000"),
        qty: assertDecimalStr("2"),
        notional: assertDecimalStr("180000"),
        source: "ws",
      });
      stub.emitOrderBookSummary({
        instrumentId: "OKX:BTC-USDT-PERP",
        tsEvent: t0 + 10_000,
        tsAvailable: t0 + 10_100,
        bestBid: assertDecimalStr("89999.9"),
        bestAsk: assertDecimalStr("90000.1"),
        spreadBps: assertDecimalStr("0.0222"),
        bidDepth05Pct: assertDecimalStr("500000"),
        askDepth05Pct: assertDecimalStr("450000"),
        obi05Pct: assertDecimalStr("0.0526"),
        bidDepth20Pct: assertDecimalStr("1500000"),
        askDepth20Pct: assertDecimalStr("1400000"),
        obi20Pct: assertDecimalStr("0.0345"),
        wallBandPct: assertDecimalStr("0.05"),
        bidWallPrice: assertDecimalStr("89800"),
        bidWallNotional: assertDecimalStr("350000"),
        askWallPrice: assertDecimalStr("90200"),
        askWallNotional: assertDecimalStr("300000"),
      });
      stub.emitOrderBookSummary({
        instrumentId: "OKX:BTC-USDT-SPOT",
        tsEvent: t0 + 10_500,
        tsAvailable: t0 + 10_600,
        bestBid: assertDecimalStr("89995.0"),
        bestAsk: assertDecimalStr("89996.0"),
        spreadBps: assertDecimalStr("0.1111"),
        bidDepth05Pct: assertDecimalStr("300000"),
        askDepth05Pct: assertDecimalStr("280000"),
        obi05Pct: assertDecimalStr("0.0345"),
        bidDepth20Pct: assertDecimalStr("900000"),
        askDepth20Pct: assertDecimalStr("850000"),
        obi20Pct: assertDecimalStr("0.0286"),
        wallBandPct: assertDecimalStr("0.05"),
        bidWallPrice: assertDecimalStr("89750"),
        bidWallNotional: assertDecimalStr("210000"),
        askWallPrice: assertDecimalStr("90150"),
        askWallNotional: assertDecimalStr("190000"),
      });

      expect(
        events.some(
          (e) => e.type === "market.liquidation" && e.record.instrumentId === "OKX:BTC-USDT-PERP",
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === "market.orderbook_summary" &&
            e.record.instrumentId === "OKX:BTC-USDT-PERP",
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === "market.orderbook_summary" &&
            e.record.instrumentId === "OKX:BTC-USDT-SPOT",
        ),
      ).toBe(true);

      core1.close();
      await new Promise((r) => setTimeout(r, 40));
      expect(stub.activeLiqStreams.size).toBe(0);
      expect(stub.activeObStreams.size).toBe(0);
      expect(stub.activeDerivStreams.size).toBe(0);

      // Restart from persisted SQLite: pinned collectors auto-start
      const core2 = new DeterministicCore({
        dataFoundation: stub.port,
        dbPath,
        now: () => t0 + 180_000,
      });
      await core2.initialize();
      await new Promise((r) => setTimeout(r, 30));

      expect(await core2.listPinnedCollectors()).toEqual([
        "OKX:BTC-USDT-PERP",
        "OKX:ETH-USDT-PERP",
      ]);
      expect(core2.getManagedStreamKeys()).toEqual([
        "OKX:BTC-USDT-PERP:1m",
        "OKX:ETH-USDT-PERP:1m",
      ]);
      expect(Array.from(stub.activeLiqStreams).sort()).toEqual([
        "OKX:BTC-USDT-PERP",
        "OKX:ETH-USDT-PERP",
      ]);
      expect(Array.from(stub.activeObStreams).sort()).toEqual([
        "OKX:BTC-USDT-PERP",
        "OKX:ETH-USDT-PERP",
      ]);

      core2.close();
    } finally {
      stub.cleanup();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps 1m, derivative, and orderbook streams active for open PositionRound instruments, restores on initialize(), and releases on close", async () => {
    const t0 = 1_760_000_000_000;
    const stub = createStubDataFoundation(t0);
    const tempDir = mkdtempSync(path.join(tmpdir(), "talaria-round-streams-"));
    const dbPath = path.join(tempDir, "core_state.sqlite");
    const ledgerDbPath = path.join(tempDir, "execution_ledger.sqlite");

    try {
      const core1 = new DeterministicCore({
        dataFoundation: stub.port,
        dbPath,
        includeClassicIndicators: false,
        execution: { enabled: true, ledgerDbPath },
        now: () => t0 + 120_000,
      });
      await core1.initialize();
      await core1.setFocusedStreams([{ instrumentId: "OKX:BTC-USDT-PERP", timeframe: "1m" }]);
      await core1.executionSeam.setMode?.("ACTIVE", "human-1", "Start paper", "HUMAN");

      // Open round on OKX:ETH-USDT-PERP which is NOT focused and NOT pinned
      const verdict = await core1.executionSeam.evaluateRisk({
        plan: {
          subAccountId: "paper-default",
          instrumentId: "OKX:ETH-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: assertDecimalStr("3000"),
          stopLossPrice: assertDecimalStr("2900"),
          takeProfitTargets: [{ price: assertDecimalStr("3300"), ratioPct: assertDecimalStr("100") }],
          sizingMode: "r_unit",
          rUnitPct: assertDecimalStr("1"),
          leverage: 5,
          validUntilTs: t0 + 600_000,
        },
        principal: "HUMAN",
        marketPrice: assertDecimalStr("3000"),
      });
      expect(verdict.status).toBe("ALLOW");
      if (verdict.status !== "ALLOW" || !verdict.approvedPlan) {
        throw new Error("Expected ALLOW");
      }
      const opened = (await core1.executionSeam.submitApprovedPlan(verdict.approvedPlan)) as {
        readonly round: { readonly roundId: string; readonly ledgerSeq: number };
      };
      await new Promise((r) => setTimeout(r, 30));

      expect(core1.getManagedStreamKeys()).toContain("OKX:ETH-USDT-PERP:1m");
      expect(stub.activeDerivStreams.has("OKX:ETH-USDT-PERP")).toBe(true);
      expect(stub.activeObStreams.has("OKX:ETH-USDT-PERP")).toBe(true);

      // Focus moves to SOL -> ETH stays subscribed because of active round
      await core1.setFocusedStreams([{ instrumentId: "OKX:SOL-USDT-PERP", timeframe: "15m" }]);
      expect(core1.getManagedStreamKeys()).toContain("OKX:ETH-USDT-PERP:1m");
      expect(core1.getManagedStreamKeys()).toContain("OKX:SOL-USDT-PERP:15m");
      core1.close();
      await new Promise((r) => setTimeout(r, 40));

      // Restart restores ETH:1m stream automatically via initialize()
      const core2 = new DeterministicCore({
        dataFoundation: stub.port,
        dbPath,
        includeClassicIndicators: false,
        execution: { enabled: true, ledgerDbPath },
        now: () => t0 + 180_000,
      });
      await core2.initialize();
      await new Promise((r) => setTimeout(r, 30));
      expect(core2.getManagedStreamKeys()).toContain("OKX:ETH-USDT-PERP:1m");
      expect(stub.activeDerivStreams.has("OKX:ETH-USDT-PERP")).toBe(true);

      // Closing the round releases ETH:1m stream
      const receipt = await core2.executionSeam.intervene?.({
        commandId: "cmd-close-stream",
        subAccountId: "paper-default",
        roundId: opened.round.roundId,
        kind: "CLOSE_ALL",
        basedOnLedgerSeq: opened.round.ledgerSeq,
        actorId: "human-1",
        tsUtc: t0 + 185_000,
      });
      expect(receipt?.status).toBe("APPLIED");
      await new Promise((r) => setTimeout(r, 40));

      expect(core2.getManagedStreamKeys()).not.toContain("OKX:ETH-USDT-PERP:1m");
      expect(stub.activeDerivStreams.has("OKX:ETH-USDT-PERP")).toBe(false);
      core2.close();
    } finally {
      stub.cleanup();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
