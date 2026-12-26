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
  type BarRecord,
  type CoreEvent,
  type DataFoundationPort,
  type DerivativeRecord,
  type FeedStreamStatus,
  type Instrument,
  type MarketTickEvent,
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
  activeDerivStreams: Set<string>;
  promotions: Array<{ readonly instrumentId: string; readonly reason: ArchivePromotionReason }>;
  emitDerivative: (rec: DerivativeRecord) => void;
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
  const statusListeners = new Set<(st: FeedStreamStatus) => void>();
  const activeDerivStreams = new Set<string>();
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
    onDerivativeTick(listener) {
      derivListeners.add(listener);
      return () => derivListeners.delete(listener);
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
    activeDerivStreams,
    promotions,
    emitDerivative: (rec) => {
      for (const l of derivListeners) l(rec);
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
    expect(stub.promotions).toEqual([]);
    await core.setFocusedStreams([{ instrumentId: "OKX:SOL-USDT-PERP", timeframe: "1m" }]);

    expect(core.getManagedStreamKeys()).toEqual([
      "OKX:ETH-USDT-PERP:1m",
      "OKX:SOL-USDT-PERP:1m",
    ]);
    expect(core.getBarConsolidator().getTargetTimeframes("OKX:ETH-USDT-PERP")).toEqual(["15m"]);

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

    await core.setPluginConfig({
      pluginId: "indicator.orderflow-cvd",
      enabled: true,
      params: {},
      updatedTs: t0 + 120_000,
    });
    await core.setPluginConfig({
      pluginId: "indicator.perp-derivatives",
      enabled: true,
      params: {},
      updatedTs: t0 + 120_000,
    });

    const state = await core.computeChartState("OKX:BTC-USDT-PERP", "1m", t0 + 120_000);
    expect(state.seriesMetaByPlugin?.["indicator.orderflow-cvd"]?.cvd?.pane).toBe("subpane");
    expect(state.seriesMetaByPlugin?.["indicator.perp-derivatives"]?.basisBps?.pane).toBe("subpane");

    stub.cleanup();
    core.close();
  });

  it("validates, persists, restores pinned perpetual collectors and keeps 1m/derivative streams alive across focus switches", async () => {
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
      expect(Array.from(stub.activeDerivStreams).sort()).toEqual([
        "OKX:BTC-USDT-PERP",
        "OKX:ETH-USDT-PERP",
      ]);

      stub.emitDerivative({
        instrumentId: "OKX:BTC-USDT-PERP",
        kind: "mark_price",
        tsEvent: t0 + 10_000,
        tsAvailable: t0 + 10_100,
        value: assertDecimalStr("90000"),
      });

      expect(
        events.some(
          (e) =>
            e.type === "market.derivative" &&
            e.record.instrumentId === "OKX:BTC-USDT-PERP" &&
            e.record.kind === "mark_price",
        ),
      ).toBe(true);

      core1.close();
      await new Promise((r) => setTimeout(r, 40));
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
      expect(Array.from(stub.activeDerivStreams).sort()).toEqual([
        "OKX:BTC-USDT-PERP",
        "OKX:ETH-USDT-PERP",
      ]);

      core2.close();
    } finally {
      stub.cleanup();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps 1m and derivative streams active for open PositionRound instruments, restores on initialize(), and releases on close", async () => {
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

      // Focus moves to SOL -> ETH stays subscribed because of active round
      await core1.setFocusedStreams([{ instrumentId: "OKX:SOL-USDT-PERP", timeframe: "15m" }]);
      expect(core1.getManagedStreamKeys()).toContain("OKX:ETH-USDT-PERP:1m");
      expect(core1.getManagedStreamKeys()).toContain("OKX:SOL-USDT-PERP:1m");
      expect(core1.getManagedStreamKeys()).not.toContain("OKX:SOL-USDT-PERP:15m");
      expect(core1.getBarConsolidator().getTargetTimeframes("OKX:SOL-USDT-PERP")).toEqual(["15m"]);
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

  it("consolidates focused and single-symbol alert intraday timeframes from 1m, keeps 1d/1w/1M direct, and blocks finalization across 1m gaps", async () => {
    const t0 = 1_760_000_040_000 - (1_760_000_040_000 % 180_000);
    const stub = createStubDataFoundation(t0);
    const formingTicks: MarketTickEvent[] = [];
    const synthClosed: BarRecord[] = [];
    let emitBackfilled!: (payload: {
      instrumentId: string;
      timeframe: Timeframe;
      bars: readonly BarRecord[];
      reason: "gap_heal" | "catchup" | "warmup";
    }) => void;
    const backfillListeners = new Set<typeof emitBackfilled>();
    const port = {
      ...stub.port,
      onBarsBackfilled(listener: typeof emitBackfilled) {
        backfillListeners.add(listener);
        emitBackfilled = (p) => {
          for (const fn of backfillListeners) fn(p);
        };
        return () => {
          backfillListeners.delete(listener);
        };
      },
      recordSynthesizedFormingTick(tick: MarketTickEvent) {
        formingTicks.push(tick);
      },
      ingestSynthesizedClosedBar(bar: BarRecord) {
        synthClosed.push(bar);
      },
    };
    const core = new DeterministicCore({
      dataFoundation: port,
      dbPath: ":memory:",
      includeClassicIndicators: false,
      now: () => t0 + 180_000,
    });
    await core.initialize();
    const events: CoreEvent[] = [];
    core.eventStream.subscribe((evt) => events.push(evt));

    await core.setFocusedStreams([
      { instrumentId: "OKX:BTC-USDT-PERP", timeframe: "3m" },
      { instrumentId: "OKX:BTC-USDT-PERP", timeframe: "1d" },
      { instrumentId: "OKX:BTC-USDT-PERP", timeframe: "1w" },
      { instrumentId: "OKX:BTC-USDT-PERP", timeframe: "1M" },
    ]);
    await core.upsertAlertRule({
      alertId: "alert-btc-15m",
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "15m",
      name: "BTC 15m alert",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("99999") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: t0,
      updatedTs: t0,
    });

    expect(core.getManagedStreamKeys()).toEqual([
      "OKX:BTC-USDT-PERP:1M",
      "OKX:BTC-USDT-PERP:1d",
      "OKX:BTC-USDT-PERP:1m",
      "OKX:BTC-USDT-PERP:1w",
    ]);
    expect([...core.getBarConsolidator().getTargetTimeframes("OKX:BTC-USDT-PERP")].sort()).toEqual([
      "15m",
      "3m",
    ]);

    const make1m = (offsetMin: number, open: string, high: string, low: string, close: string, vol: string, isClosed: boolean): MarketTickEvent => {
      const ts = t0 + offsetMin * 60_000;
      const bar: BarRecord = {
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: ts,
        tsAvailable: ts + (isClosed ? 60_000 : 1_000),
        open: assertDecimalStr(open),
        high: assertDecimalStr(high),
        low: assertDecimalStr(low),
        close: assertDecimalStr(close),
        volume: assertDecimalStr(vol),
        quoteVolume: assertDecimalStr("1000"),
        takerBuyVolume: assertDecimalStr("0.5"),
        isClosed,
      };
      return {
        instrumentId: bar.instrumentId,
        timeframe: "1m",
        tsEvent: ts,
        tsAvailable: bar.tsAvailable,
        bar,
        isBarClosed: isClosed,
      };
    };

    // Unclosed 1m forming tick pushes live synthesized 3m/15m previews
    await core.processMarketTick(make1m(0, "90000", "90100", "89900", "90050", "1", false));
    expect(formingTicks.some((t) => t.timeframe === "3m" && !t.isBarClosed && t.bar.close === "90050")).toBe(true);
    expect(formingTicks.some((t) => t.timeframe === "15m" && !t.isBarClosed && t.bar.close === "90050")).toBe(true);
    expect(events.some((e) => e.type === "market.tick" && e.tick.timeframe === "3m" && !e.tick.isBarClosed)).toBe(true);

    // Closed min 0 + closed min 2 (missing min 1!) MUST block 3m finalization
    await core.processMarketTick(make1m(0, "90000", "90120", "89900", "90100", "2", true));
    await core.processMarketTick(make1m(2, "90150", "90300", "90140", "90280", "3", true));
    expect(synthClosed.filter((b) => b.timeframe === "3m")).toHaveLength(0);

    // Backfilled min 1 heals gap -> 3m bar finalizes immediately with exact DecimalStr sums
    emitBackfilled({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      reason: "gap_heal",
      bars: [make1m(1, "90100", "90200", "90050", "90150", "4", true).bar],
    });
    await new Promise((r) => setTimeout(r, 30));
    const finalized3m = synthClosed.filter((b) => b.timeframe === "3m");
    expect(finalized3m).toHaveLength(1);
    expect(finalized3m[0]).toMatchObject({
      tsEvent: t0,
      open: "90000",
      high: "90300",
      low: "89900",
      close: "90280",
      volume: "9",
      quoteVolume: "3000",
      takerBuyVolume: "1.5",
      isClosed: true,
    });

    core.close();
    stub.cleanup();
  });

  it("does not force localOnly:true for a single-symbol plugin_signal alert on a synthesized 15m timeframe and triggers lazy warmup", async () => {
    const t0 = 1_760_000_040_000 - (1_760_000_040_000 % 900_000);
    const stub = createStubDataFoundation(t0);
    const queryCalls: Array<{
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly localOnly?: boolean;
    }> = [];
    const warmupCalls: Array<{
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly limitBars?: number;
    }> = [];
    const baseQueryPit = stub.port.queryPit.bind(stub.port);
    const port: DataFoundationPort = {
      ...stub.port,
      async queryPit(opts) {
        queryCalls.push({
          instrumentId: opts.instrumentId,
          timeframe: opts.timeframe,
          localOnly: opts.localOnly,
        });
        return baseQueryPit(opts);
      },
      async warmupViewingHistory(instrumentId, timeframe, limitBars) {
        warmupCalls.push({ instrumentId, timeframe, limitBars });
        return 0;
      },
    };

    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "signal.test",
        version: "0.1.0",
        kind: "signal",
        displayName: "Test Breakout Signal",
        paramsSchema: {},
        signalsSchema: {
          breakout: {
            label: "Breakout",
            direction: "bullish",
            description: "Fires on bar close",
          },
        },
      },
      compute() {
        return { overlays: [], signals: [] };
      },
    });

    const core = new DeterministicCore({
      dataFoundation: port,
      registry,
      dbPath: ":memory:",
      includeClassicIndicators: false,
      now: () => t0 + 900_000,
    });
    await core.initialize();

    await core.upsertAlertRule({
      alertId: "alert-btc-15m-plugin",
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "15m",
      name: "BTC 15m plugin signal",
      condition: {
        kind: "plugin_signal",
        pluginId: "signal.test",
        signalName: "breakout",
      },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: t0,
      updatedTs: t0,
    });

    // Also add a watchlist-only 15m plugin_signal alert on ETH to verify it stays localOnly:true
    await core.upsertWatchlist({
      watchlistId: "wl-eth-only",
      name: "ETH only",
      instrumentIds: ["OKX:ETH-USDT-PERP"],
      source: "HUMAN",
      active: true,
      createdTs: t0,
      updatedTs: t0,
    });
    await core.upsertWatchlistAlertRule({
      watchlistAlertId: "wla-eth-15m-plugin",
      name: "ETH 15m plugin signal",
      target: { kind: "watchlist", watchlistId: "wl-eth-only" },
      timeframe: "15m",
      condition: {
        kind: "plugin_signal",
        pluginId: "signal.test",
        signalName: "breakout",
      },
      source: "HUMAN",
      status: "active",
      enabled: true,
      perInstrumentCooldownMs: 60_000,
      batchWindowMs: 10_000,
      rateLimitWindowMs: 180_000,
      maxTriggersPerWindow: 30,
      createdTs: t0,
      updatedTs: t0,
    });

    // Wait for non-blocking lazy warmup dispatch
    await new Promise((r) => setTimeout(r, 10));
    expect(warmupCalls).toEqual(
      expect.arrayContaining([
        { instrumentId: "OKX:BTC-USDT-PERP", timeframe: "15m", limitBars: 250 },
        { instrumentId: "OKX:ETH-USDT-PERP", timeframe: "15m", limitBars: 250 },
      ]),
    );

    // Feed 15 consecutive closed 1m bars for BTC and ETH to emit synthesized closed 15m bars
    for (const instrumentId of ["OKX:BTC-USDT-PERP", "OKX:ETH-USDT-PERP"]) {
      for (let i = 0; i < 15; i += 1) {
        const ts = t0 + i * 60_000;
        const bar: BarRecord = {
          instrumentId,
          timeframe: "1m",
          tsEvent: ts,
          tsAvailable: ts + 60_000,
          open: assertDecimalStr("90000"),
          high: assertDecimalStr("90100"),
          low: assertDecimalStr("89900"),
          close: assertDecimalStr("90050"),
          volume: assertDecimalStr("1"),
          isClosed: true,
        };
        await core.processMarketTick({
          instrumentId: bar.instrumentId,
          timeframe: "1m",
          tsEvent: ts,
          tsAvailable: bar.tsAvailable,
          bar,
          isBarClosed: true,
        });
      }
    }

    const btc15mCalls = queryCalls.filter(
      (c) => c.instrumentId === "OKX:BTC-USDT-PERP" && c.timeframe === "15m",
    );
    const eth15mCalls = queryCalls.filter(
      (c) => c.instrumentId === "OKX:ETH-USDT-PERP" && c.timeframe === "15m",
    );
    expect(btc15mCalls.length).toBeGreaterThanOrEqual(1);
    expect(btc15mCalls.every((c) => c.localOnly !== true)).toBe(true);
    expect(eth15mCalls.length).toBeGreaterThanOrEqual(1);
    expect(eth15mCalls.every((c) => c.localOnly === true)).toBe(true);

    core.close();
    stub.cleanup();
  });
});
