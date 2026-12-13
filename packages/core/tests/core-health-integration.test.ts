/**
 * Contract tests for DeterministicCore System Health Monitor integration (Ticket 04):
 * - Optional HealthReporter/HealthReader injection & NOOP defaults (zero @talaria/health dep)
 * - Single-plugin error isolation in computeChartState and computeSnapshotReplay
 * - Alert auto-pause protection on severe anomalies & non-pausing warn notices
 * - CoreEventStream health event forwarding across start()/stop()/initialize()/close()
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  NOOP_HEALTH_READER,
  type AnomalyListFilter,
  type AnomalyReportInput,
  type AnomalyResolveInput,
  type BarRecord,
  type ComponentHealthCheckInput,
  type CoreEvent,
  type DataFoundationPort,
  type EvidenceSnapshot,
  type FreezeEvidenceSnapshotOptions,
  type HealthReader,
  type HealthReporter,
  type Instrument,
  type InstrumentHealthStatus,
  type PitQueryOptions,
  type PointInTimeView,
  type SnapshotReason,
  type SystemAnomalyRecord,
  type SystemHealthEvent,
  type SystemHealthSummary,
  type Timeframe,
} from "@talaria/types";
import { DeterministicCore } from "../src/deterministic-core.js";
import { PluginRegistry } from "../src/plugin-registry.js";

function makeInstrument(instrumentId = "binance_usdm:BTC/USDT:USDT"): Instrument {
  const isEth = instrumentId.includes("ETH");
  return {
    instrumentId,
    venue: "binance_usdm",
    symbol: isEth ? "ETH/USDT:USDT" : "BTC/USDT:USDT",
    baseAsset: isEth ? "ETH" : "BTC",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 1,
    qtyScale: 3,
    active: true,
  };
}

function makeBar(
  idx: number,
  open: string,
  high: string,
  low: string,
  close: string,
  instrumentId = "binance_usdm:BTC/USDT:USDT",
  isClosed = true,
): BarRecord {
  return {
    instrumentId,
    timeframe: "15m",
    tsEvent: 1_700_000_000_000 + idx * 900_000,
    tsAvailable: 1_700_000_900_000 + idx * 900_000,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed,
  };
}

class FakeDataFoundation implements DataFoundationPort {
  private readonly instMap = new Map<string, Instrument>();
  readonly bars: BarRecord[];
  readonly frozenRequests: Array<{
    options: PitQueryOptions;
    reason: SnapshotReason;
    freezeOptions?: FreezeEvidenceSnapshotOptions;
  }> = [];

  readonly instruments = {
    get: (id: string) => this.instMap.get(id) ?? null,
    list: () => Array.from(this.instMap.values()),
    findBySymbol: (venue: string, symbol: string) =>
      Array.from(this.instMap.values()).find((i) => i.venue === venue && i.symbol === symbol) ??
      null,
  };

  constructor(initialBars: BarRecord[], instruments?: Instrument[]) {
    this.bars = [...initialBars];
    for (const inst of instruments ?? [makeInstrument()]) {
      this.instMap.set(inst.instrumentId, inst);
    }
  }

  async *subscribeRealtime() {
    // Not used in direct tick tests.
  }

  async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
    const inst = this.instMap.get(options.instrumentId);
    if (!inst) {
      throw new Error(`Unknown instrument ${options.instrumentId}`);
    }
    const visible = this.bars
      .filter(
        (b) =>
          b.instrumentId === options.instrumentId &&
          b.timeframe === options.timeframe &&
          b.tsAvailable <= options.cutoffTs,
      )
      .slice(-options.limitBars);
    return {
      instrument: inst,
      timeframe: options.timeframe,
      cutoffTs: options.cutoffTs,
      bars: visible,
      derivatives: [],
      liquidations: [],
      orderBookSummaries: [],
    };
  }

  async freezeEvidenceSnapshot(
    options: PitQueryOptions,
    reason: SnapshotReason,
    freezeOptions?: FreezeEvidenceSnapshotOptions,
  ): Promise<EvidenceSnapshot> {
    this.frozenRequests.push({ options, reason, freezeOptions });
    const view = await this.queryPit(options);
    return {
      snapshotId: `snap-${this.frozenRequests.length}`,
      instrumentId: options.instrumentId,
      timeframe: options.timeframe,
      cutoffTs: options.cutoffTs,
      reason,
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      createdTs: options.cutoffTs,
      barCount: view.bars.length,
      derivativeCount: 0,
      ...(freezeOptions?.pluginContext ? { pluginContext: freezeOptions.pluginContext } : {}),
      view,
    };
  }

  async getEvidenceSnapshot(): Promise<EvidenceSnapshot | null> {
    return null;
  }
}

class FakeHealthMonitor implements HealthReporter, HealthReader {
  readonly reported: AnomalyReportInput[] = [];
  readonly resolved: AnomalyResolveInput[] = [];
  readonly checks: ComponentHealthCheckInput[] = [];
  readonly instrumentHealthMap = new Map<string, InstrumentHealthStatus>();
  readonly activeAnomalies: SystemAnomalyRecord[] = [];
  readonly listeners = new Set<(event: SystemHealthEvent) => void>();
  subscribeCalls = 0;
  unsubscribeCalls = 0;

  reportAnomaly(input: AnomalyReportInput): void {
    this.reported.push(input);
  }

  resolveAnomaly(input: AnomalyResolveInput): void {
    this.resolved.push(input);
  }

  recordComponentCheck(check: ComponentHealthCheckInput): void {
    this.checks.push(check);
  }

  getSummary(): SystemHealthSummary {
    return NOOP_HEALTH_READER.getSummary();
  }

  listAnomalies(filter?: AnomalyListFilter): readonly SystemAnomalyRecord[] {
    if (filter?.status === "resolved") {
      return [];
    }
    return this.activeAnomalies.filter((record) => {
      if (filter?.code !== undefined && record.code !== filter.code) return false;
      if (filter?.instrumentId !== undefined && record.instrumentId !== filter.instrumentId) return false;
      if (filter?.venue !== undefined && record.venue !== filter.venue) return false;
      return true;
    });
  }

  getInstrumentHealth(instrumentId: string): InstrumentHealthStatus {
    return (
      this.instrumentHealthMap.get(instrumentId) ??
      NOOP_HEALTH_READER.getInstrumentHealth(instrumentId)
    );
  }

  subscribe(listener: (event: SystemHealthEvent) => void): () => void {
    this.subscribeCalls += 1;
    this.listeners.add(listener);
    return () => {
      if (this.listeners.delete(listener)) {
        this.unsubscribeCalls += 1;
      }
    };
  }

  emit(event: SystemHealthEvent): void {
    for (const listener of Array.from(this.listeners)) {
      listener(event);
    }
  }
}

const tempDirs: string[] = [];
const cores: DeterministicCore[] = [];

afterEach(() => {
  while (cores.length > 0) {
    cores.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("DeterministicCore System Health integration (Ticket 04)", () => {
  it("isolates single-plugin errors in computeChartState without aborting sibling plugins and resolves on clean recovery", async () => {
    const b0 = makeBar(0, "100", "105", "99", "102");
    const b1 = makeBar(1, "102", "108", "101", "106");
    const df = new FakeDataFoundation([b0, b1]);
    const health = new FakeHealthMonitor();

    let shouldThrowInCompute = true;
    let shouldThrowInOverlay = false;

    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "indicator.broken",
        version: "1.0.0",
        kind: "indicator",
        displayName: "Broken Plugin",
        paramsSchema: {},
        seriesSchema: { broken: { label: "Broken", pane: "subpane" } },
      },
      compute: (ctx) => {
        if (shouldThrowInCompute) {
          throw new Error("division by zero in plugin");
        }
        return {
          series: {
            broken: ctx.bars.map((bar) => ({ tsEvent: bar.tsEvent, value: bar.close })),
          },
        };
      },
      describeChartOverlays: () => {
        if (shouldThrowInOverlay) {
          throw new Error("bad overlay projection");
        }
        return [];
      },
    });
    registry.registerPlugin({
      manifest: {
        id: "signal.healthy-sibling",
        version: "1.0.0",
        kind: "signal",
        displayName: "Healthy Sibling",
        paramsSchema: {},
        seriesSchema: { level: { label: "Level", pane: "price" } },
        signalsSchema: {
          bullish_break: { label: "Bullish Break", direction: "bullish", description: "Bullish break" },
        },
      },
      compute: (ctx) => {
        const last = ctx.bars[ctx.bars.length - 1]!;
        return {
          series: {
            level: ctx.bars.map((bar) => ({ tsEvent: bar.tsEvent, value: bar.close })),
          },
          overlays: [
            {
              key: "hl-1",
              kind: "key_level",
              title: "Sibling Key Level",
              geometry: {
                kind: "key_level",
                price: last.close,
                startTs: last.tsEvent,
              },
            },
          ],
          signals: [
            {
              tsEvent: last.tsEvent,
              signalName: "bullish_break",
              direction: "bullish",
              price: last.close,
              strength: assertDecimalStr("1"),
              reason: "sibling ok",
            },
          ],
        };
      },
    });

    let clock = b1.tsAvailable;
    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      health,
      now: () => clock,
    });
    cores.push(core);

    const evaluatedEvents: string[] = [];
    core.eventStream.subscribe((ev) => {
      if (ev.type === "plugin.evaluated") {
        evaluatedEvents.push(ev.pluginId);
      }
    });

    const triggers = await core.processMarketTick({
      instrumentId: b1.instrumentId,
      timeframe: b1.timeframe,
      tsEvent: b1.tsEvent,
      tsAvailable: b1.tsAvailable,
      bar: b1,
      isBarClosed: true,
    });
    expect(triggers).toEqual([]);
    expect(evaluatedEvents).toEqual(["signal.healthy-sibling"]);

    const persistedOverlays = await core.listOverlays(b1.instrumentId, b1.timeframe);
    expect(persistedOverlays).toHaveLength(1);
    expect(persistedOverlays[0]?.pluginId).toBe("signal.healthy-sibling");

    expect(health.reported).toHaveLength(1);
    expect(health.reported[0]).toMatchObject({
      code: "PLUGIN_COMPUTE_ERROR",
      category: "plugin",
      severity: "error",
      sourceLayer: "core",
      pluginId: "indicator.broken",
      instrumentId: b1.instrumentId,
    });
    expect(health.reported[0]?.message).toContain("division by zero in plugin");
    expect(health.resolved).toHaveLength(0);

    // Failure in overlay projection also isolates without affecting sibling
    shouldThrowInCompute = false;
    shouldThrowInOverlay = true;
    clock += 1_000;
    const projectionDuringOverlayErr = await core.computeChartState(
      b1.instrumentId,
      b1.timeframe,
      b1.tsAvailable,
    );
    expect(projectionDuringOverlayErr.seriesByPlugin["signal.healthy-sibling"]).toHaveLength(2);
    expect(projectionDuringOverlayErr.seriesByPlugin["indicator.broken"]).toBeUndefined();
    expect(health.reported).toHaveLength(2);
    expect(health.reported[1]?.message).toContain("bad overlay projection");
    expect(health.resolved).toHaveLength(0);

    // Recovery: plugin succeeds cleanly -> resolves PLUGIN_COMPUTE_ERROR once
    shouldThrowInOverlay = false;
    clock += 1_000;
    const recovered = await core.computeChartState(b1.instrumentId, b1.timeframe, b1.tsAvailable);
    expect(recovered.seriesByPlugin["indicator.broken"]).toHaveLength(2);
    expect(recovered.seriesByPlugin["signal.healthy-sibling"]).toHaveLength(2);
    expect(health.resolved).toHaveLength(1);
    expect(health.resolved[0]).toMatchObject({
      code: "PLUGIN_COMPUTE_ERROR",
      pluginId: "indicator.broken",
      instrumentId: b1.instrumentId,
      immediate: true,
    });

    // Subsequent clean runs do not spam resolveAnomaly
    clock += 1_000;
    await core.computeChartState(b1.instrumentId, b1.timeframe, b1.tsAvailable);
    expect(health.resolved).toHaveLength(1);
  });

  it("isolates plugin errors during computeSnapshotReplay deterministically without mutating health", async () => {
    const b0 = makeBar(0, "100", "105", "99", "102");
    const df = new FakeDataFoundation([b0]);
    const health = new FakeHealthMonitor();

    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "indicator.replay-throws",
        version: "1.0.0",
        kind: "indicator",
        displayName: "Replay Throws",
        paramsSchema: {},
      },
      compute: () => {
        throw new Error("replay boom");
      },
    });
    registry.registerPlugin({
      manifest: {
        id: "indicator.replay-ok",
        version: "1.0.0",
        kind: "indicator",
        displayName: "Replay OK",
        paramsSchema: {},
        seriesSchema: { val: { label: "Val", pane: "price" } },
      },
      compute: (ctx) => ({
        series: {
          val: ctx.bars.map((bar) => ({ tsEvent: bar.tsEvent, value: bar.close })),
        },
      }),
    });

    const core = new DeterministicCore({ dataFoundation: df, registry, health });
    cores.push(core);

    const view = await df.queryPit({
      instrumentId: b0.instrumentId,
      timeframe: b0.timeframe,
      cutoffTs: b0.tsAvailable,
      limitBars: 10,
      includeDerivatives: false,
    });

    const snapshot: EvidenceSnapshot = {
      snapshotId: "snap-replay-iso",
      instrumentId: b0.instrumentId,
      timeframe: b0.timeframe,
      cutoffTs: b0.tsAvailable,
      reason: "MANUAL_VIEW",
      sha256: "c".repeat(64),
      createdTs: b0.tsAvailable,
      barCount: 1,
      derivativeCount: 0,
      pluginContext: [
        { pluginId: "indicator.replay-throws", version: "1.0.0", enabled: true, params: {} },
        { pluginId: "indicator.replay-ok", version: "1.0.0", enabled: true, params: {} },
      ],
      view,
    };

    const replay = await core.computeSnapshotReplay(snapshot);
    expect(replay.seriesByPlugin["indicator.replay-ok"]?.[0]?.values.val).toBe("102");
    expect(replay.seriesByPlugin["indicator.replay-throws"]).toBeUndefined();
    expect(replay.pluginWarnings).toEqual([
      "Plugin 'indicator.replay-throws' failed during snapshot replay: replay boom",
    ]);
    // Read-only replay must not report or resolve live health anomalies
    expect(health.reported).toHaveLength(0);
    expect(health.resolved).toHaveLength(0);
  });

  it("pauses Alert evaluation on severe anomalies (pauseAlerts=true), resumes on recovery, and does not pause on warn notices", async () => {
    const btcId = "binance_usdm:BTC/USDT:USDT";
    const ethId = "binance_usdm:ETH/USDT:USDT";
    const btcInst = makeInstrument(btcId);
    const ethInst = makeInstrument(ethId);

    const b0 = makeBar(0, "100", "101", "98", "99", btcId);
    const eth0 = makeBar(0, "200", "202", "198", "199", ethId);
    const df = new FakeDataFoundation([b0, eth0], [btcInst, ethInst]);
    const health = new FakeHealthMonitor();

    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "signal.test",
        version: "1.0.0",
        kind: "signal",
        displayName: "Test Signal",
        paramsSchema: {},
        signalsSchema: {
          breakout: { label: "Breakout", direction: "bullish", description: "Breakout" },
        },
      },
      compute: (ctx) => {
        const last = ctx.bars[ctx.bars.length - 1];
        if (!last) return { series: {} };
        return {
          series: {},
          signals: [
            {
              tsEvent: last.tsEvent,
              signalName: "breakout",
              direction: "bullish",
              price: last.close,
              strength: assertDecimalStr("1"),
              reason: "breakout",
            },
          ],
        };
      },
    });

    let clock = b0.tsAvailable;
    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      healthReporter: health,
      healthReader: health,
      now: () => clock,
    });
    cores.push(core);

    await core.upsertAlertRule({
      alertId: "alert-btc-price",
      instrumentId: btcId,
      timeframe: "15m",
      source: "HUMAN",
      name: "BTC > 105",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("105") },
      enabled: true,
      cooldownMs: 0,
      createdTs: clock,
      updatedTs: clock,
    });
    await core.upsertAlertRule({
      alertId: "alert-btc-signal",
      instrumentId: btcId,
      timeframe: "15m",
      source: "SCRIPT",
      name: "BTC signal",
      condition: { kind: "plugin_signal", pluginId: "signal.test", signalName: "breakout" },
      enabled: true,
      cooldownMs: 0,
      createdTs: clock,
      updatedTs: clock,
    });
    await core.upsertAlertRule({
      alertId: "alert-eth-price",
      instrumentId: ethId,
      timeframe: "15m",
      source: "HUMAN",
      name: "ETH > 205",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("205") },
      enabled: true,
      cooldownMs: 0,
      createdTs: clock,
      updatedTs: clock,
    });

    // Seed initial closes
    await core.processMarketTick({
      instrumentId: btcId,
      timeframe: "15m",
      tsEvent: b0.tsEvent,
      tsAvailable: b0.tsAvailable,
      bar: b0,
      isBarClosed: false,
    });
    await core.processMarketTick({
      instrumentId: ethId,
      timeframe: "15m",
      tsEvent: eth0.tsEvent,
      tsAvailable: eth0.tsAvailable,
      bar: eth0,
      isBarClosed: false,
    });

    // Mark BTC as unhealthy with pauseAlerts: true (e.g. STREAM_STALE error)
    health.instrumentHealthMap.set(btcId, {
      instrumentId: btcId,
      status: "unhealthy",
      pauseAlerts: true,
      degradedNotice: "[ERROR] STREAM_STALE: stream stale",
      activeAnomalyCount: 1,
      activeAnomalies: [],
    });

    // 1) Realtime crossing tick on BTC must be paused (0 triggers, 0 snapshots)
    clock += 10_000;
    const rtPausedTriggers = await core.processMarketTick({
      instrumentId: btcId,
      timeframe: "15m",
      tsEvent: b0.tsEvent,
      tsAvailable: clock,
      bar: {
        ...b0,
        high: assertDecimalStr("108"),
        close: assertDecimalStr("106"),
        tsAvailable: clock,
        isClosed: false,
      },
      isBarClosed: false,
    });
    expect(rtPausedTriggers).toHaveLength(0);
    expect(df.frozenRequests).toHaveLength(0);
    expect(health.checks).toHaveLength(1);
    expect(health.checks[0]).toMatchObject({
      componentId: `core:alerts:${btcId}`,
      sourceLayer: "core",
      status: "warn",
    });
    // Ensure top-level instrumentId is not set so monitor auto-resolve timers are never disturbed
    expect(health.checks[0]?.instrumentId).toBeUndefined();

    // 2) Closed-bar signal tick on BTC must also be paused
    const b1 = makeBar(1, "99", "110", "98", "108", btcId, true);
    df.bars.push(b1);
    clock = b1.tsAvailable;
    const closedPausedTriggers = await core.processMarketTick({
      instrumentId: btcId,
      timeframe: "15m",
      tsEvent: b1.tsEvent,
      tsAvailable: b1.tsAvailable,
      bar: b1,
      isBarClosed: true,
    });
    expect(closedPausedTriggers).toHaveLength(0);
    expect(df.frozenRequests).toHaveLength(0);

    // 3) Unrelated healthy instrument (ETH) still fires alerts normally
    const eth1 = makeBar(1, "199", "210", "198", "208", ethId, false);
    const ethTriggers = await core.processMarketTick({
      instrumentId: ethId,
      timeframe: "15m",
      tsEvent: eth1.tsEvent,
      tsAvailable: eth1.tsAvailable,
      bar: eth1,
      isBarClosed: false,
    });
    expect(ethTriggers).toHaveLength(1);
    expect(ethTriggers[0]?.alertId).toBe("alert-eth-price");

    // 4) BTC transitions to a non-severe warn-level notice (pauseAlerts: false, status: degraded)
    health.instrumentHealthMap.set(btcId, {
      instrumentId: btcId,
      status: "degraded",
      pauseAlerts: false,
      degradedNotice: "[WARN] RATE_LIMIT_APPROACHING: weight 82%",
      activeAnomalyCount: 1,
      activeAnomalies: [],
    });

    // Drop below 105 first, then cross above 105 on closed bar under warn notice -> resumes & fires!
    const b2 = makeBar(2, "108", "108", "100", "101", btcId, true);
    df.bars.push(b2);
    clock = b2.tsAvailable;
    const warnTriggersBeforeCross = await core.processMarketTick({
      instrumentId: btcId,
      timeframe: "15m",
      tsEvent: b2.tsEvent,
      tsAvailable: b2.tsAvailable,
      bar: b2,
      isBarClosed: true,
    });
    // plugin_signal rule fires on closed bar even under warn notice, and check transitions to pass
    expect(warnTriggersBeforeCross.map((t) => t.alertId)).toEqual(["alert-btc-signal"]);
    expect(health.checks[health.checks.length - 1]).toMatchObject({
      componentId: `core:alerts:${btcId}`,
      sourceLayer: "core",
      status: "pass",
    });

    const b3 = makeBar(3, "101", "112", "100", "110", btcId, true);
    df.bars.push(b3);
    clock = b3.tsAvailable;
    const resumedTriggers = await core.processMarketTick({
      instrumentId: btcId,
      timeframe: "15m",
      tsEvent: b3.tsEvent,
      tsAvailable: b3.tsAvailable,
      bar: b3,
      isBarClosed: true,
    });
    expect(resumedTriggers.map((t) => t.alertId).sort()).toEqual([
      "alert-btc-price",
      "alert-btc-signal",
    ]);
  });

  it("forwards system.anomaly and system.health events onto CoreEventStream in start() and unsubscribes cleanly in stop()", async () => {
    const b0 = makeBar(0, "100", "105", "99", "102");
    const df = new FakeDataFoundation([b0]);
    const health = new FakeHealthMonitor();

    const core = new DeterministicCore({
      dataFoundation: df,
      health,
      now: () => 1_700_000_000_000,
    });
    cores.push(core);

    const received: CoreEvent[] = [];
    // Include a broken subscriber on CoreEventStream to confirm it cannot block forwarding
    core.eventStream.subscribe(() => {
      throw new Error("broken stream consumer");
    });
    core.eventStream.subscribe((ev) => {
      received.push(ev);
    });

    // Not subscribed yet until start() or initialize()
    expect(health.subscribeCalls).toBe(0);

    const seamHookSpy = vi.spyOn(core.executionSeam, "onCriticalHealthAnomaly");

    core.start();
    core.start(); // idempotent
    expect(health.subscribeCalls).toBe(1);

    const anomaly: SystemAnomalyRecord = {
      anomalyId: "anom-crit-1",
      fingerprint: "RATE_LIMIT_IP_BANNED|binance|||",
      code: "RATE_LIMIT_IP_BANNED",
      category: "rate_limit",
      severity: "critical",
      status: "active",
      sourceLayer: "data-foundation",
      message: "HTTP 418 IP banned",
      venue: "binance",
      occurrenceCount: 1,
      firstSeenTs: 1_700_000_001_000,
      lastSeenTs: 1_700_000_001_000,
    };

    health.emit({
      type: "system.anomaly",
      tsUtc: 1_700_000_001_000,
      action: "opened",
      anomaly,
    });
    health.emit({
      type: "system.health",
      tsUtc: 1_700_000_001_100,
      summary: {
        ...NOOP_HEALTH_READER.getSummary(),
        status: "unhealthy",
        updatedTs: 1_700_000_001_100,
      },
    });

    expect(received).toHaveLength(2);
    expect(received[0]).toEqual({
      type: "system.anomaly",
      tsUtc: 1_700_000_001_000,
      action: "opened",
      anomaly,
    });
    expect(received[1]?.type).toBe("system.health");
    expect(seamHookSpy).toHaveBeenCalledTimes(1);
    expect(seamHookSpy).toHaveBeenCalledWith(anomaly);
    expect(core.executionSeam.mode).toBe("ANALYSIS_ONLY");

    core.stop();
    expect(health.unsubscribeCalls).toBe(1);
    expect(health.listeners.size).toBe(0);

    health.emit({
      type: "system.health",
      tsUtc: 1_700_000_002_000,
      summary: NOOP_HEALTH_READER.getSummary(),
    });
    expect(received).toHaveLength(2);

    // initialize() also starts forwarding cleanly and close() stops it
    await core.initialize();
    expect(health.subscribeCalls).toBe(2);
    health.emit({
      type: "system.health",
      tsUtc: 1_700_000_003_000,
      summary: NOOP_HEALTH_READER.getSummary(),
    });
    expect(received).toHaveLength(3);

    core.close();
    expect(health.unsubscribeCalls).toBe(2);
  });

  it("resolves PLUGIN_COMPUTE_ERROR when a failing user plugin is removed via reloadPlugins()", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "talaria-core-health-plugin-"));
    tempDirs.push(dir);
    const userPluginDir = path.join(dir, "broken-user");
    mkdirSync(userPluginDir, { recursive: true });
    writeFileSync(
      path.join(userPluginDir, "index.mjs"),
      `export default {
        manifest: {
          id: "indicator.user-broken",
          version: "1.0.0",
          kind: "indicator",
          displayName: "User Broken",
          paramsSchema: {}
        },
        compute() {
          throw new Error("user plugin crash");
        }
      };\n`,
      "utf8",
    );

    const b0 = makeBar(0, "100", "105", "99", "102");
    const df = new FakeDataFoundation([b0]);
    const health = new FakeHealthMonitor();

    const core = new DeterministicCore({
      dataFoundation: df,
      userPluginsDir: dir,
      health,
      now: () => b0.tsAvailable,
    });
    cores.push(core);
    await core.initialize();

    await core.computeChartState(b0.instrumentId, b0.timeframe, b0.tsAvailable);
    expect(health.reported).toHaveLength(1);
    expect(health.reported[0]?.pluginId).toBe("indicator.user-broken");

    rmSync(userPluginDir, { recursive: true, force: true });
    await core.reloadPlugins();

    expect(health.resolved).toHaveLength(1);
    expect(health.resolved[0]).toMatchObject({
      code: "PLUGIN_COMPUTE_ERROR",
      pluginId: "indicator.user-broken",
      instrumentId: b0.instrumentId,
      immediate: true,
      reason: "plugin_removed",
    });
  });

  it("hydrates restored active PLUGIN_COMPUTE_ERROR anomalies on startup and resolves on clean compute", async () => {
    const b0 = makeBar(0, "100", "105", "99", "102");
    const df = new FakeDataFoundation([b0]);
    const health = new FakeHealthMonitor();
    health.activeAnomalies.push({
      anomalyId: "anom-restored-plugin-1",
      fingerprint: `PLUGIN_COMPUTE_ERROR||${b0.instrumentId}||indicator.restored-ok`,
      code: "PLUGIN_COMPUTE_ERROR",
      category: "plugin",
      severity: "error",
      status: "active",
      sourceLayer: "core",
      message: "Previous run crashed",
      instrumentId: b0.instrumentId,
      pluginId: "indicator.restored-ok",
      occurrenceCount: 1,
      firstSeenTs: b0.tsAvailable - 60_000,
      lastSeenTs: b0.tsAvailable - 60_000,
    });

    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "indicator.restored-ok",
        version: "1.0.0",
        kind: "indicator",
        displayName: "Restored OK",
        paramsSchema: {},
        seriesSchema: { ok: { label: "OK", pane: "price" } },
      },
      compute: (ctx) => ({
        series: {
          ok: ctx.bars.map((bar) => ({ tsEvent: bar.tsEvent, value: bar.close })),
        },
      }),
    });

    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      health,
      now: () => b0.tsAvailable,
    });
    cores.push(core);

    const chart = await core.computeChartState(b0.instrumentId, b0.timeframe, b0.tsAvailable);
    expect(chart.seriesByPlugin["indicator.restored-ok"]).toHaveLength(1);
    expect(health.resolved).toHaveLength(1);
    expect(health.resolved[0]).toMatchObject({
      code: "PLUGIN_COMPUTE_ERROR",
      pluginId: "indicator.restored-ok",
      instrumentId: b0.instrumentId,
      immediate: true,
      reason: "plugin_compute_succeeded",
    });
  });
});
