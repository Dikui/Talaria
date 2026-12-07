/**
 * Contract tests for CoreStateStore (node:sqlite WAL) persistence and single-layer ChartOverlay lineage.
 * Provenance: Ticket 03, GLOSSARY.md (Chart Overlay, Output Source), docs/architecture.md §5.1.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type AlertRule,
  type AlertTriggerEvent,
  type ChartOverlay,
} from "@talaria/types";
import {
  CoreStateStore,
  DeterministicOverlayProtectedError,
  OverlayNotFoundError,
} from "../src/core-state-store.js";

const tempDirs: string[] = [];

function makeTempDbPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-core-db-"));
  tempDirs.push(dir);
  return path.join(dir, "core_state.sqlite");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CoreStateStore", () => {
  it("persists plugin configs, alert rules, trigger history, and overlays in WAL sqlite across restarts", () => {
    const dbPath = makeTempDbPath();
    const store1 = new CoreStateStore({ dbPath });
    expect(store1.journalMode.toLowerCase()).toBe("wal");

    store1.setPluginConfig({
      pluginId: "indicator.orderflow-cvd",
      enabled: true,
      params: { resetWindowBars: 20 },
      updatedTs: 1_700_000_000_000,
    });

    const rule: AlertRule = {
      alertId: "alert-1",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      name: "BTC > 50k",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("50000") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    };
    store1.upsertAlertRule(rule);

    const trigger: AlertTriggerEvent = {
      triggerId: "trig-1",
      alertId: "alert-1",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      snapshotId: "snap-001",
      triggerPrice: assertDecimalStr("50100"),
      tsTriggered: 1_700_000_900_000,
      message: "Crossed 50000",
    };
    store1.recordAlertTrigger(trigger);
    store1.close();

    const store2 = new CoreStateStore({ dbPath });
    expect(store2.listPluginConfigs()).toEqual([
      {
        pluginId: "indicator.orderflow-cvd",
        enabled: true,
        params: { resetWindowBars: 20 },
        updatedTs: 1_700_000_000_000,
      },
    ]);
    expect(store2.listAlertRules("binance_usdm:BTC/USDT:USDT")).toEqual([rule]);
    expect(store2.listAlertTriggers(10)).toEqual([trigger]);
    store2.close();
  });

  it("persists pinned collectors ordered by instrument_id and replaces rows atomically across restarts", () => {
    const dbPath = makeTempDbPath();
    const store1 = new CoreStateStore({ dbPath });
    expect(store1.listPinnedCollectors()).toEqual([]);

    const saved = store1.setPinnedCollectors(
      ["OKX:SOL-USDT-PERP", "OKX:BTC-USDT-PERP"],
      1_700_000_000_000,
    );
    expect(saved).toEqual(["OKX:BTC-USDT-PERP", "OKX:SOL-USDT-PERP"]);
    store1.close();

    const store2 = new CoreStateStore({ dbPath });
    expect(store2.listPinnedCollectors()).toEqual(["OKX:BTC-USDT-PERP", "OKX:SOL-USDT-PERP"]);
    const replaced = store2.setPinnedCollectors(["OKX:ETH-USDT-PERP"], 1_700_000_100_000);
    expect(replaced).toEqual(["OKX:ETH-USDT-PERP"]);
    expect(store2.listPinnedCollectors()).toEqual(["OKX:ETH-USDT-PERP"]);
    store2.close();
  });

  it("filters single-layer overlays by OutputSource and ChartOverlayKind", () => {
    const store = new CoreStateStore({ dbPath: ":memory:" });
    const base = {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m" as const,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
      active: true,
      lineage: [],
    };

    const detLevel: ChartOverlay = {
      ...base,
      overlayId: "ov-det",
      kind: "key_level",
      source: "DETERMINISTIC",
      title: "Swing High",
      geometry: { kind: "key_level", price: assertDecimalStr("50100"), startTs: 1_700_000_000_000 },
    };
    const agentZone: ChartOverlay = {
      ...base,
      overlayId: "ov-agent",
      kind: "zone",
      source: "AGENT",
      title: "Agent Liquidity Zone",
      geometry: {
        kind: "zone",
        lowerPrice: assertDecimalStr("49500"),
        upperPrice: assertDecimalStr("49800"),
        startTs: 1_700_000_000_000,
      },
    };
    const humanNote: ChartOverlay = {
      ...base,
      overlayId: "ov-human",
      kind: "annotation",
      source: "HUMAN",
      title: "Watch reaction",
      geometry: {
        kind: "annotation",
        anchor: { ts: 1_700_000_000_000, price: assertDecimalStr("50000") },
        text: "Watch",
      },
    };

    store.upsertOverlay(detLevel);
    store.upsertOverlay(agentZone);
    store.upsertOverlay(humanNote);

    expect(
      store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m", { outputSources: ["AGENT"] }),
    ).toHaveLength(1);
    expect(
      store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m", {
        outputSources: ["DETERMINISTIC", "HUMAN"],
        kinds: ["key_level"],
      }),
    ).toEqual([detLevel]);
    store.close();
  });

  it("hides original non-HUMAN overlay and preserves lineage when edited into a HUMAN version", () => {
    const store = new CoreStateStore({ dbPath: ":memory:" });
    const original: ChartOverlay = {
      overlayId: "ov-det-1",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      kind: "key_level",
      source: "DETERMINISTIC",
      title: "Swing High (50100)",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50100"),
        startTs: 1_700_000_000_000,
      },
      lineage: [],
      pluginId: "structure.swing-key-level",
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
      active: true,
    };
    store.upsertOverlay(original);

    const edited = store.editOverlayAsHuman("ov-det-1", {
      title: "Adjusted Resistance",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50150"),
        startTs: 1_700_000_000_000,
      },
      editedBy: "trader-1",
      editedTs: 1_700_000_900_000,
      newOverlayId: "ov-human-1",
    });

    expect(edited.overlayId).toBe("ov-human-1");
    expect(edited.source).toBe("HUMAN");
    expect(edited.active).toBe(true);
    expect(edited.lineage).toEqual([
      {
        parentOverlayId: "ov-det-1",
        rootOverlayId: "ov-det-1",
        previousSource: "DETERMINISTIC",
        editedBy: "trader-1",
        editedTs: 1_700_000_900_000,
      },
    ]);

    // Active single-layer list only includes the new HUMAN version
    const activeOverlays = store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m");
    expect(activeOverlays).toHaveLength(1);
    expect(activeOverlays[0]?.overlayId).toBe("ov-human-1");

    // Original remains preserved in store as inactive
    const allIncludingHidden = store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m", {
      includeInactive: true,
    });
    expect(allIncludingHidden).toHaveLength(2);
    const hiddenOriginal = allIncludingHidden.find((o) => o.overlayId === "ov-det-1");
    expect(hiddenOriginal?.active).toBe(false);

    // Editing via upsertOverlay with source: "HUMAN" on an AGENT overlay ID also creates a HUMAN child and hides the AGENT original
    const agentOverlay: ChartOverlay = {
      ...original,
      overlayId: "ov-agent-1",
      source: "AGENT",
      pluginId: undefined,
    };
    store.upsertOverlay(agentOverlay);
    const viaUpsert = store.upsertOverlay({
      ...agentOverlay,
      source: "HUMAN",
      title: "Trader confirmed agent level",
      updatedTs: 1_700_001_000_000,
    });
    expect(viaUpsert.overlayId).not.toBe("ov-agent-1");
    expect(viaUpsert.source).toBe("HUMAN");
    expect(viaUpsert.lineage[0]?.parentOverlayId).toBe("ov-agent-1");
    expect(viaUpsert.lineage[0]?.previousSource).toBe("AGENT");
    expect(store.getOverlay("ov-agent-1")?.active).toBe(false);
    store.close();
  });

  it("migrates legacy alert_triggers without trigger_bar_json/prev_close and persists triggerBar/prevClose + system_trading_mode", () => {
    const dbPath = makeTempDbPath();
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE alert_triggers (
        trigger_id TEXT PRIMARY KEY,
        alert_id TEXT NOT NULL,
        instrument_id TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        trigger_price TEXT NOT NULL,
        ts_triggered INTEGER NOT NULL,
        message TEXT NOT NULL,
        overlay_id TEXT,
        plugin_id TEXT
      );
      INSERT INTO alert_triggers (
        trigger_id, alert_id, instrument_id, timeframe, snapshot_id,
        trigger_price, ts_triggered, message
      ) VALUES (
        'trig-legacy', 'alert-1', 'binance_usdm:BTC/USDT:USDT', '15m', 'snap-0',
        '50000', 1700000000000, 'Legacy trigger'
      );
    `);
    legacyDb.close();

    const store = new CoreStateStore({ dbPath });
    expect(store.getSystemTradingMode()).toBe("ANALYSIS_ONLY");
    store.setSystemTradingMode("LATCHED_STOP", 1_700_000_100_000);

    const triggerBar = {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m" as const,
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_900_000,
      open: assertDecimalStr("49900"),
      high: assertDecimalStr("50200"),
      low: assertDecimalStr("49850"),
      close: assertDecimalStr("50100"),
      volume: assertDecimalStr("12"),
      isClosed: false,
    };
    store.recordAlertTrigger({
      triggerId: "trig-new",
      alertId: "alert-1",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      snapshotId: "snap-1",
      triggerPrice: assertDecimalStr("50100"),
      tsTriggered: 1_700_000_900_000,
      message: "Crossed 50000",
      triggerBar,
      prevClose: assertDecimalStr("49950"),
    });
    store.close();

    const reopened = new CoreStateStore({ dbPath });
    expect(reopened.getSystemTradingMode()).toBe("LATCHED_STOP");
    const triggers = reopened.listAlertTriggers(10);
    expect(triggers).toHaveLength(2);
    expect(triggers[0]?.triggerId).toBe("trig-new");
    expect(triggers[0]?.triggerBar).toEqual(triggerBar);
    expect(triggers[0]?.prevClose).toBe("49950");
    expect(triggers[1]?.triggerId).toBe("trig-legacy");
    expect(triggers[1]?.triggerBar).toBeUndefined();
    expect(triggers[1]?.prevClose).toBeUndefined();
    reopened.close();
  });

  it("deactivates HUMAN/AGENT/CO_PILOT overlays preserving lineage and protects DETERMINISTIC overlays", () => {
    const store = new CoreStateStore({ dbPath: ":memory:" });
    const baseTs = 1_700_000_000_000;
    const makeOverlay = (
      overlayId: string,
      source: ChartOverlay["source"],
      extra: Partial<ChartOverlay> = {},
    ): ChartOverlay => ({
      overlayId,
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      kind: "key_level",
      source,
      title: `${source} level`,
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50100"),
        startTs: baseTs,
      },
      lineage: [],
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
      ...extra,
    });

    const lineageEntry = {
      parentOverlayId: "draft-1",
      rootOverlayId: "draft-1",
      previousSource: "AGENT" as const,
      editedBy: "trader-1",
      editedTs: baseTs + 1000,
    };
    store.upsertOverlay(makeOverlay("ov-human", "HUMAN", { lineage: [lineageEntry] }));
    store.upsertOverlay(makeOverlay("ov-agent", "AGENT"));
    store.upsertOverlay(makeOverlay("ov-copilot", "CO_PILOT"));
    store.upsertOverlay(
      makeOverlay("ov-det", "DETERMINISTIC", { pluginId: "structure.swing-key-level" }),
    );

    const deactivatedHuman = store.deactivateOverlay("ov-human", baseTs + 5000);
    expect(deactivatedHuman.active).toBe(false);
    expect(deactivatedHuman.updatedTs).toBe(baseTs + 5000);
    expect(deactivatedHuman.lineage).toEqual([lineageEntry]);

    // Idempotent when already inactive
    expect(store.deactivateOverlay("ov-human", baseTs + 9000)).toEqual(deactivatedHuman);

    expect(store.deactivateOverlay("ov-agent", baseTs + 5100).active).toBe(false);
    expect(store.deactivateOverlay("ov-copilot", baseTs + 5200).active).toBe(false);

    // DETERMINISTIC overlay cannot be deactivated
    expect(() => store.deactivateOverlay("ov-det", baseTs + 6000)).toThrow(
      DeterministicOverlayProtectedError,
    );
    expect(() => store.deactivateOverlay("ov-det", baseTs + 6000)).toThrow(
      /structure\.swing-key-level/,
    );
    expect(store.getOverlay("ov-det")?.active).toBe(true);

    // Missing overlay throws OverlayNotFoundError
    expect(() => store.deactivateOverlay("ov-missing", baseTs + 6000)).toThrow(
      OverlayNotFoundError,
    );

    // Active list only shows ov-det; includeInactive returns all 4 with lineage preserved
    const activeOnly = store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m");
    expect(activeOnly.map((o) => o.overlayId)).toEqual(["ov-det"]);

    const allOverlays = store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m", {
      includeInactive: true,
    });
    expect(allOverlays).toHaveLength(4);
    const archivedHuman = allOverlays.find((o) => o.overlayId === "ov-human");
    expect(archivedHuman?.active).toBe(false);
    expect(archivedHuman?.lineage).toEqual([lineageEntry]);
    store.close();
  });
});
