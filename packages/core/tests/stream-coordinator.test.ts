/**
 * Tests for DeterministicCore dynamic StreamCoordinator (focused ∪ active alerts)
 * and event forwarding (market.derivative, feed.status, download.updated, seriesMeta).
 * Provenance: Ticket 04, spec.md, docs/architecture.md §4.2.
 * Scale: medium | Kind: spec
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type CoreEvent,
  type DataFoundationPort,
  type DerivativeRecord,
  type FeedStreamStatus,
  type Instrument,
  type MarketTickEvent,
  type Timeframe,
} from "@talaria/types";
import { DeterministicCore, PluginRegistry } from "../src/index.js";

function makeInstrument(instrumentId: string): Instrument {
  const base = instrumentId.includes("ETH") ? "ETH" : instrumentId.includes("SOL") ? "SOL" : "BTC";
  return {
    instrumentId,
    venue: "okx",
    symbol: `${base}/USDT:USDT`,
    baseAsset: base,
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.01"),
    priceScale: 1,
    qtyScale: 2,
    active: true,
  };
}

function createStubDataFoundation(t0: number): {
  port: DataFoundationPort;
  emitDerivative: (rec: DerivativeRecord) => void;
  emitFeedStatus: (st: FeedStreamStatus) => void;
  cleanup: () => void;
} {
  const instruments = new Map<string, Instrument>([
    ["OKX:BTC-USDT-PERP", makeInstrument("OKX:BTC-USDT-PERP")],
    ["OKX:ETH-USDT-PERP", makeInstrument("OKX:ETH-USDT-PERP")],
    ["OKX:SOL-USDT-PERP", makeInstrument("OKX:SOL-USDT-PERP")],
  ]);
  const derivListeners = new Set<(rec: DerivativeRecord) => void>();
  const statusListeners = new Set<(st: FeedStreamStatus) => void>();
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
    subscribeDerivatives(_instrumentId, _kinds, signal) {
      return {
        async *[Symbol.asyncIterator](): AsyncIterator<DerivativeRecord> {
          while (!signal?.aborted) {
            await new Promise((r) => setTimeout(r, 50));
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
  };

  return {
    port,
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
});
