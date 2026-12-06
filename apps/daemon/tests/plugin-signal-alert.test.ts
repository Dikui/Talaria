/**
 * End-to-end test for `plugin_signal` alert rule creation, virtual market feed bar-close triggering,
 * and automatic `ALERT_TRIGGER` EvidenceSnapshot freezing with `pluginContext` verification.
 * Provenance: Task 05 (05-plugin-signal-alerts), spec.md §3.1, §3.3, §8.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type AlertTriggerEvent,
  type BarRecord,
  type CoreEvent,
  type MarketTickEvent,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore, PluginRegistry } from "@talaria/core";
import { PermissionGateway, type GatewayCallerContext } from "@talaria/gateway";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-plugin-signal-alert-"));
  tempDirs.push(dir);
  return dir;
}

const WORKSPACE_PLUGINS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../plugins",
);

const HUMAN_CTX: GatewayCallerContext = {
  principal: "HUMAN",
  actorId: "human-e2e-test",
};

const INSTRUMENT_ID = "BINANCE:BTC-USDT-PERP";
const TIMEFRAME = "1m" as const;
const ONE_MIN_MS = 60_000;
const BASE_TS = 1_700_000_000_000;

function makeBar(
  index: number,
  open: string,
  high: string,
  low: string,
  close: string,
  isClosed = true,
): BarRecord {
  const tsEvent = BASE_TS + index * ONE_MIN_MS;
  return {
    instrumentId: INSTRUMENT_ID,
    timeframe: TIMEFRAME,
    tsEvent,
    tsAvailable: tsEvent + ONE_MIN_MS,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("42.0"),
    isClosed,
  };
}

async function waitFor<T>(
  predicate: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs = 5_000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value !== null && value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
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

describe("Plugin Signal Alerts E2E (virtual market feed)", () => {
  it("creates plugin_signal rule via PermissionGateway, triggers on closed bar from virtual feed, and freezes verified ALERT_TRIGGER EvidenceSnapshot with pluginContext", async () => {
    const dir = makeTempDir();
    // 7 closed bars forming a confirmed swing high at index 3 (high = 50300.0) with confirmBars = 3
    const initialBars: BarRecord[] = [
      makeBar(0, "49980.0", "50050.0", "49900.0", "50000.0"),
      makeBar(1, "50000.0", "50080.0", "49920.0", "50040.0"),
      makeBar(2, "50040.0", "50100.0", "49950.0", "50060.0"),
      makeBar(3, "50060.0", "50300.0", "50000.0", "50150.0"),
      makeBar(4, "50150.0", "50120.0", "49980.0", "50050.0"),
      makeBar(5, "50050.0", "50100.0", "49970.0", "50030.0"),
      makeBar(6, "50030.0", "50090.0", "49960.0", "50040.0"),
    ];

    const feed = new FixtureMarketFeed({ bars: initialBars });
    const dataFoundation = new TalariaDataFoundation({
      dataDir: dir,
      feed,
    });
    await dataFoundation.backfill({
      instrumentId: INSTRUMENT_ID,
      timeframe: TIMEFRAME,
    });

    const registry = new PluginRegistry({ pluginsDir: WORKSPACE_PLUGINS_DIR });
    const core = new DeterministicCore({
      dataFoundation,
      registry,
      dbPath: path.join(dir, "core_state.sqlite"),
    });
    await core.initialize();

    const gateway = new PermissionGateway({
      dataFoundation,
      core,
      dbPath: path.join(dir, "gateway.sqlite"),
    });

    cleanups.push(async () => {
      feed.complete();
      await gateway.dispose();
      core.close();
      await dataFoundation.close();
    });

    // Enable only signal.structure-touch so test stays focused & fast while verifying pluginContext
    const plugins = await gateway.listPlugins(HUMAN_CTX);
    const structureTouch = plugins.find((p) => p.manifest.id === "signal.structure-touch");
    expect(structureTouch?.manifest.signalsSchema?.structure_break_up).toEqual({
      label: "Structure Break Up",
      direction: "bullish",
      description: expect.any(String),
    });

    for (const plugin of plugins) {
      await gateway.setPluginConfig(HUMAN_CTX, {
        pluginId: plugin.manifest.id,
        enabled: plugin.manifest.id === "signal.structure-touch",
        params: plugin.config?.params ?? {},
        updatedTs: BASE_TS + 7 * ONE_MIN_MS,
      });
    }

    const emittedEvents: CoreEvent[] = [];
    const unsubscribe = core.eventStream.subscribe((evt) => {
      emittedEvents.push(evt);
    });
    cleanups.push(unsubscribe);

    // Create plugin_signal rule via PermissionGateway; core subscribes to virtual stream
    const createdRule = await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "alert-signal-e2e-1",
      instrumentId: INSTRUMENT_ID,
      timeframe: TIMEFRAME,
      name: "Structure Break Up Alert",
      condition: {
        kind: "plugin_signal",
        pluginId: "signal.structure-touch",
        signalName: "structure_break_up",
      },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: BASE_TS + 7 * ONE_MIN_MS,
      updatedTs: BASE_TS + 7 * ONE_MIN_MS,
    });
    expect(createdRule.condition).toEqual({
      kind: "plugin_signal",
      pluginId: "signal.structure-touch",
      signalName: "structure_break_up",
    });

    // Ensure stream subscription is active before pushing live virtual ticks
    await core.setFocusedStreams([{ instrumentId: INSTRUMENT_ID, timeframe: TIMEFRAME }]);
    await new Promise((resolve) => setTimeout(resolve, 40));

    // 1. Unclosed breakout bar must NOT trigger plugin_signal
    const unclosedTick: MarketTickEvent = {
      instrumentId: INSTRUMENT_ID,
      timeframe: TIMEFRAME,
      tsEvent: BASE_TS + 7 * ONE_MIN_MS,
      tsAvailable: BASE_TS + 7 * ONE_MIN_MS + 30_000,
      bar: makeBar(7, "50040.0", "50450.0", "50030.0", "50420.0", false),
      isBarClosed: false,
    };
    feed.pushTick(unclosedTick);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await gateway.listAlertTriggers(HUMAN_CTX, 20)).toHaveLength(0);

    // 2. Closed breakout bar above 50300 + 0.05% tolerance (> 50325.15) MUST trigger
    const closedBreakoutBar = makeBar(7, "50040.0", "50450.0", "50030.0", "50420.0", true);
    feed.pushTick({
      instrumentId: INSTRUMENT_ID,
      timeframe: TIMEFRAME,
      tsEvent: closedBreakoutBar.tsEvent,
      tsAvailable: closedBreakoutBar.tsAvailable,
      bar: closedBreakoutBar,
      isBarClosed: true,
    });

    const trigger: AlertTriggerEvent = await waitFor(async () => {
      const list = await gateway.listAlertTriggers(HUMAN_CTX, 20);
      return list.find((item) => item.alertId === "alert-signal-e2e-1");
    });

    expect(trigger.pluginId).toBe("signal.structure-touch");
    expect(trigger.snapshotId).toMatch(/^snap-/);
    expect(trigger.message).toContain("signal.structure-touch");
    expect(trigger.message).toContain("structure_break_up");
    expect(trigger.triggerPrice).toBe("50420.0");

    expect(
      emittedEvents.some(
        (evt) => evt.type === "alert.triggered" && evt.trigger.triggerId === trigger.triggerId,
      ),
    ).toBe(true);

    // 3. Load and verify the frozen EvidenceSnapshot
    const snapshot = await gateway.getSnapshot(HUMAN_CTX, trigger.snapshotId);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.reason).toBe("ALERT_TRIGGER");
    expect(snapshot?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot?.barCount).toBeGreaterThanOrEqual(8);
    expect(snapshot?.view?.bars.some((b) => b.tsEvent === closedBreakoutBar.tsEvent)).toBe(true);
    expect(snapshot?.pluginContext).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pluginId: "signal.structure-touch",
          enabled: true,
        }),
      ]),
    );

    // 4. Disabling the plugin prevents subsequent breakout signals from triggering
    await gateway.setPluginConfig(HUMAN_CTX, {
      pluginId: "signal.structure-touch",
      enabled: false,
      params: structureTouch?.config?.params ?? {},
      updatedTs: BASE_TS + 9 * ONE_MIN_MS,
    });

    const secondBreakoutBar = makeBar(8, "50420.0", "50600.0", "50400.0", "50580.0", true);
    feed.pushTick({
      instrumentId: INSTRUMENT_ID,
      timeframe: TIMEFRAME,
      tsEvent: secondBreakoutBar.tsEvent,
      tsAvailable: secondBreakoutBar.tsAvailable,
      bar: secondBreakoutBar,
      isBarClosed: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await gateway.listAlertTriggers(HUMAN_CTX, 20)).toHaveLength(1);
  });

  it("matches wildcard signalName '*' for any emitted signal from the selected plugin", async () => {
    const dir = makeTempDir();
    const initialBars: BarRecord[] = [
      makeBar(0, "49980.0", "50050.0", "49900.0", "50000.0"),
      makeBar(1, "50000.0", "50080.0", "49920.0", "50040.0"),
      makeBar(2, "50040.0", "50100.0", "49950.0", "50060.0"),
      makeBar(3, "50060.0", "50300.0", "50000.0", "50150.0"),
      makeBar(4, "50150.0", "50120.0", "49980.0", "50050.0"),
      makeBar(5, "50050.0", "50100.0", "49970.0", "50030.0"),
      makeBar(6, "50030.0", "50090.0", "49960.0", "50040.0"),
    ];

    const feed = new FixtureMarketFeed({ bars: initialBars });
    const dataFoundation = new TalariaDataFoundation({ dataDir: dir, feed });
    await dataFoundation.backfill({ instrumentId: INSTRUMENT_ID, timeframe: TIMEFRAME });

    const registry = new PluginRegistry({ pluginsDir: WORKSPACE_PLUGINS_DIR });
    const core = new DeterministicCore({
      dataFoundation,
      registry,
      dbPath: path.join(dir, "core_state.sqlite"),
    });
    await core.initialize();

    const gateway = new PermissionGateway({
      dataFoundation,
      core,
      dbPath: path.join(dir, "gateway.sqlite"),
    });
    cleanups.push(async () => {
      feed.complete();
      await gateway.dispose();
      core.close();
      await dataFoundation.close();
    });

    const plugins = await gateway.listPlugins(HUMAN_CTX);
    for (const plugin of plugins) {
      await gateway.setPluginConfig(HUMAN_CTX, {
        pluginId: plugin.manifest.id,
        enabled: plugin.manifest.id === "signal.structure-touch",
        params: plugin.config?.params ?? {},
        updatedTs: BASE_TS + 7 * ONE_MIN_MS,
      });
    }

    await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "alert-signal-wildcard",
      instrumentId: INSTRUMENT_ID,
      timeframe: TIMEFRAME,
      name: "All Structure Touch Signals",
      condition: {
        kind: "plugin_signal",
        pluginId: "signal.structure-touch",
        signalName: "*",
      },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: BASE_TS + 7 * ONE_MIN_MS,
      updatedTs: BASE_TS + 7 * ONE_MIN_MS,
    });

    await core.setFocusedStreams([{ instrumentId: INSTRUMENT_ID, timeframe: TIMEFRAME }]);
    await new Promise((resolve) => setTimeout(resolve, 40));

    const closedBreakoutBar = makeBar(7, "50040.0", "50450.0", "50030.0", "50420.0", true);
    feed.pushTick({
      instrumentId: INSTRUMENT_ID,
      timeframe: TIMEFRAME,
      tsEvent: closedBreakoutBar.tsEvent,
      tsAvailable: closedBreakoutBar.tsAvailable,
      bar: closedBreakoutBar,
      isBarClosed: true,
    });

    const trigger = await waitFor(async () => {
      const list = await gateway.listAlertTriggers(HUMAN_CTX, 20);
      return list.find((item) => item.alertId === "alert-signal-wildcard");
    });

    expect(trigger.pluginId).toBe("signal.structure-touch");
    const snap = await gateway.getSnapshot(HUMAN_CTX, trigger.snapshotId);
    expect(snap?.reason).toBe("ALERT_TRIGGER");
    expect(snap?.pluginContext?.some((p) => p.pluginId === "signal.structure-touch")).toBe(true);
  });
});
