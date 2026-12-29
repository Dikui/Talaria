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
  type MarketBriefing,
} from "@talaria/types";
import {
  AlertRuleDeactivatedError,
  CoreStateStore,
  CrossInstrumentBriefingError,
  CrossSourceMutationError,
  OverlayNotFoundError,
  ScriptOverlayProtectedError,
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
  it("preserves prior purposes and geometry across retirement, restart and legacy undo", () => {
    const dbPath = makeTempDbPath();
    const store = new CoreStateStore({ dbPath });
    const drawing: ChartOverlay = {
      overlayId: "trend", instrumentId: "TEST", source: "HUMAN", kind: "trendline",
      geometry: { kind: "trendline", start: { ts: 1, price: assertDecimalStr("1") },
        end: { ts: 2, price: assertDecimalStr("2") } },
      title: "Support", active: true, createdTs: 3, updatedTs: 3, lineage: [],
    };
    store.upsertOverlay(drawing);
    store.deactivateOverlay("trend", 4);
    expect(store.upsertOverlay({ ...drawing, updatedTs: 5 }).active).toBe(true);
    const managed: ChartOverlay = { ...drawing, updatedTs: 6, lifecycle: {
      level: "1d", status: "dormant", reason: "monitor later",
      purposes: [{ kind: "structure", description: "swing support" }],
    } };
    store.upsertOverlay(managed);
    store.deactivateOverlay("trend", 7, ["HUMAN"], "channel replaced");
    store.close();
    const reopened = new CoreStateStore({ dbPath });
    const saved = reopened.getOverlay("trend")!;
    expect(saved.active).toBe(false);
    expect(saved.lifecycle).toMatchObject({ status: "invalid", reason: "channel replaced", purposes: [] });
    expect(saved.history?.at(-1)).toMatchObject({ geometry: drawing.geometry, lifecycle: managed.lifecycle });
    const restored = reopened.upsertOverlay({ ...managed, updatedTs: 8, history: [] });
    expect(restored.history?.at(-1)?.updatedTs).toBe(7);
    expect(restored.history?.length).toBe(5);
    reopened.close();
  });

  it("keeps managed plugin history after a structure leaves the projection", () => {
    const store = new CoreStateStore({ dbPath: makeTempDbPath() });
    const zone: ChartOverlay = {
      overlayId: "range", instrumentId: "TEST", timeframe: "4h", source: "SCRIPT", pluginId: "ranges",
      kind: "zone", title: "Range", active: true, createdTs: 1, updatedTs: 1, lineage: [],
      geometry: { kind: "zone", upperPrice: assertDecimalStr("2"), lowerPrice: assertDecimalStr("1"), startTs: 1 },
      lifecycle: { status: "active", level: "4h", reason: "range",
        purposes: [{ kind: "structure", description: "range" }] },
    };
    store.syncScriptOverlays("TEST", "4h", "ranges", [zone], 1, true);
    store.syncScriptOverlays("TEST", "4h", "ranges", [], 2, true);
    expect(store.getOverlay("range")?.lifecycle?.status).toBe("invalid");
    store.syncScriptOverlays("TEST", "4h", "ranges", [{ ...zone, updatedTs: 3 }], 3, true);
    store.deactivateAllOverlaysForPlugin("ranges", 4);
    expect(store.getOverlay("range")?.history?.map(h => h.lifecycle?.status)).toEqual(["active", "invalid", "active"]);
    store.close();
  });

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
    expect(store2.listAlertRules("binance_usdm:BTC/USDT:USDT")).toEqual([
      {
        ...rule,
        source: "HUMAN",
        status: "active",
      },
    ]);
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

    const scriptLevel: ChartOverlay = {
      ...base,
      overlayId: "ov-script",
      kind: "key_level",
      source: "SCRIPT",
      title: "Swing High",
      geometry: { kind: "key_level", price: assertDecimalStr("50100"), startTs: 1_700_000_000_000 },
    };
    const aiZone: ChartOverlay = {
      ...base,
      overlayId: "ov-ai",
      kind: "zone",
      source: "AI",
      title: "AI Liquidity Zone",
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

    store.upsertOverlay(scriptLevel);
    store.upsertOverlay(aiZone);
    store.upsertOverlay(humanNote);

    expect(
      store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m", { outputSources: ["AI"] }),
    ).toHaveLength(1);
    expect(
      store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m", {
        outputSources: ["SCRIPT", "HUMAN"],
        kinds: ["key_level"],
      }),
    ).toEqual([scriptLevel]);
    store.close();
  });

  it("hides original non-HUMAN overlay and preserves lineage when edited into a HUMAN version", () => {
    const store = new CoreStateStore({ dbPath: ":memory:" });
    const original: ChartOverlay = {
      overlayId: "ov-script-1",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      kind: "key_level",
      source: "SCRIPT",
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

    const edited = store.editOverlayAsHuman("ov-script-1", {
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

    expect(edited.overlayId).not.toBe("ov-human-1");
    expect(edited.overlayId).toMatch(/^ov-human-/);
    expect(edited.source).toBe("HUMAN");
    expect(edited.active).toBe(true);
    expect(edited.lineage).toEqual([
      {
        parentOverlayId: "ov-script-1",
        rootOverlayId: "ov-script-1",
        previousSource: "SCRIPT",
        editedBy: "trader-1",
        editedTs: 1_700_000_900_000,
      },
    ]);

    // ADR-0009: non-HUMAN SCRIPT original stays active and untouched alongside the HUMAN fork
    const activeOverlays = store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m");
    expect(activeOverlays).toHaveLength(2);
    expect(activeOverlays.find((o) => o.overlayId === "ov-script-1")?.active).toBe(true);
    expect(activeOverlays.find((o) => o.overlayId === edited.overlayId)?.source).toBe("HUMAN");

    // Editing via upsertOverlay with source: "HUMAN" on an AI overlay ID also forks with a fresh ID and leaves the AI original active
    const aiOverlay: ChartOverlay = {
      ...original,
      overlayId: "ov-ai-1",
      source: "AI",
      pluginId: undefined,
    };
    store.upsertOverlay(aiOverlay);
    const viaUpsert = store.upsertOverlay({
      ...aiOverlay,
      source: "HUMAN",
      title: "Trader confirmed AI level",
      updatedTs: 1_700_001_000_000,
    });
    expect(viaUpsert.overlayId).not.toBe("ov-ai-1");
    expect(viaUpsert.source).toBe("HUMAN");
    expect(viaUpsert.lineage[0]?.parentOverlayId).toBe("ov-ai-1");
    expect(viaUpsert.lineage[0]?.previousSource).toBe("AI");
    expect(store.getOverlay("ov-ai-1")?.active).toBe(true);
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

  it("deactivates HUMAN/AI overlays preserving lineage, enforces cross-source protection, and protects SCRIPT overlays", () => {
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
      previousSource: "AI" as const,
      editedBy: "trader-1",
      editedTs: baseTs + 1000,
    };
    store.upsertOverlay(makeOverlay("ov-human", "HUMAN", { lineage: [lineageEntry] }));
    store.upsertOverlay(makeOverlay("ov-ai-1", "AI"));
    store.upsertOverlay(makeOverlay("ov-ai-2", "AI"));
    store.upsertOverlay(
      makeOverlay("ov-script", "SCRIPT", { pluginId: "structure.swing-key-level" }),
    );

    // Cross-source upsert/deactivate is rejected
    expect(() => store.upsertOverlay(makeOverlay("ov-human", "AI"))).toThrow(
      CrossSourceMutationError,
    );
    expect(() => store.deactivateOverlay("ov-human", baseTs + 4500, ["AI"])).toThrow(
      CrossSourceMutationError,
    );

    const deactivatedHuman = store.deactivateOverlay("ov-human", baseTs + 5000);
    expect(deactivatedHuman.active).toBe(false);
    expect(deactivatedHuman.updatedTs).toBe(baseTs + 5000);
    expect(deactivatedHuman.lineage).toEqual([lineageEntry]);

    // Idempotent when already inactive
    expect(store.deactivateOverlay("ov-human", baseTs + 9000)).toEqual(deactivatedHuman);

    expect(store.deactivateOverlay("ov-ai-1", baseTs + 5100, ["AI"]).active).toBe(false);
    expect(store.deactivateOverlay("ov-ai-2", baseTs + 5200).active).toBe(false);

    // SCRIPT overlay cannot be deactivated
    expect(() => store.deactivateOverlay("ov-script", baseTs + 6000)).toThrow(
      ScriptOverlayProtectedError,
    );
    expect(() => store.deactivateOverlay("ov-script", baseTs + 6000)).toThrow(
      /structure\.swing-key-level/,
    );
    expect(store.getOverlay("ov-script")?.active).toBe(true);

    // Missing overlay throws OverlayNotFoundError
    expect(() => store.deactivateOverlay("ov-missing", baseTs + 6000)).toThrow(
      OverlayNotFoundError,
    );

    // Active list only shows ov-script; includeInactive returns all 4 with lineage preserved
    const activeOnly = store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m");
    expect(activeOnly.map((o) => o.overlayId)).toEqual(["ov-script"]);

    const allOverlays = store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m", {
      includeInactive: true,
    });
    expect(allOverlays).toHaveLength(4);
    const archivedHuman = allOverlays.find((o) => o.overlayId === "ov-human");
    expect(archivedHuman?.active).toBe(false);
    expect(archivedHuman?.lineage).toEqual([lineageEntry]);
    store.close();
  });

  it("deterministically migrates legacy 4-source overlays and lineage on open and supports MarketBriefing CRUD + AI cleanup", () => {
    const dbPath = makeTempDbPath();
    const baseTs = 1_700_000_000_000;
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE chart_overlays (
        overlay_id TEXT PRIMARY KEY,
        instrument_id TEXT NOT NULL,
        timeframe TEXT,
        kind TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        geometry_json TEXT NOT NULL,
        lineage_json TEXT NOT NULL,
        plugin_id TEXT,
        snapshot_id TEXT,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL,
        active INTEGER NOT NULL
      );
    `);
    const geom = JSON.stringify({ kind: "key_level", price: "50100", startTs: baseTs });
    const insert = legacyDb.prepare(`
      INSERT INTO chart_overlays (
        overlay_id, instrument_id, timeframe, kind, source, title,
        geometry_json, lineage_json, plugin_id, snapshot_id, created_ts, updated_ts, active
      ) VALUES (?, 'binance_usdm:BTC/USDT:USDT', '15m', 'key_level', ?, ?, ?, ?, NULL, NULL, ?, ?, 1)
    `);
    insert.run("legacy-det", "DETERMINISTIC", "Legacy Det", geom, "[]", baseTs, baseTs);
    insert.run("legacy-agent", "AGENT", "Legacy Agent", geom, "[]", baseTs, baseTs);
    insert.run(
      "legacy-copilot",
      "CO_PILOT",
      "Legacy Copilot",
      geom,
      JSON.stringify([
        {
          parentOverlayId: "legacy-det",
          rootOverlayId: "legacy-det",
          previousSource: "DETERMINISTIC",
          editedBy: "trader-1",
          editedTs: baseTs + 100,
        },
        {
          parentOverlayId: "legacy-agent",
          rootOverlayId: "legacy-det",
          previousSource: "CO_PILOT",
          editedBy: "trader-1",
          editedTs: baseTs + 200,
        },
      ]),
      baseTs,
      baseTs,
    );
    legacyDb.close();

    const store = new CoreStateStore({ dbPath });
    const migrated = store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m");
    expect(migrated).toHaveLength(3);
    expect(migrated.find((o) => o.overlayId === "legacy-det")?.source).toBe("SCRIPT");
    expect(migrated.find((o) => o.overlayId === "legacy-agent")?.source).toBe("AI");
    const copilot = migrated.find((o) => o.overlayId === "legacy-copilot");
    expect(copilot?.source).toBe("AI");
    expect(copilot?.lineage[0]?.previousSource).toBe("SCRIPT");
    expect(copilot?.lineage[1]?.previousSource).toBe("AI");

    // MarketBriefing CRUD + cross-source isolation + one-click AI cleanup
    const aiBrief: MarketBriefing = {
      briefingId: "brief-ai-1",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      source: "AI",
      title: "AI 15m Structure Brief",
      summary: "Bullish reclaim above 50100.",
      keyFindings: ["Sweep held", "Positive CVD"],
      evidenceRefs: ["snap-1#bar-1"],
      snapshotId: "snap-1",
      createdBy: "claude-mcp",
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    };
    const humanBrief: MarketBriefing = {
      ...aiBrief,
      briefingId: "brief-human-1",
      source: "HUMAN",
      title: "Human Desk Note",
      createdBy: "trader-1",
    };
    store.upsertBriefing(aiBrief);
    store.upsertBriefing(humanBrief);

    expect(() => store.upsertBriefing({ ...humanBrief, source: "AI" })).toThrow(
      CrossSourceMutationError,
    );
    expect(() => store.deactivateBriefing("brief-human-1", baseTs + 300, ["AI"])).toThrow(
      CrossSourceMutationError,
    );

    const cleaned = store.deactivateAiOutputs(baseTs + 500, "binance_usdm:BTC/USDT:USDT");
    expect(cleaned.overlays.map((o) => o.overlayId).sort()).toEqual([
      "legacy-agent",
      "legacy-copilot",
    ]);
    expect(cleaned.briefings.map((b) => b.briefingId)).toEqual(["brief-ai-1"]);

    expect(store.listBriefings({ instrumentId: "binance_usdm:BTC/USDT:USDT" })).toHaveLength(1);
    expect(
      store.listBriefings({ instrumentId: "binance_usdm:BTC/USDT:USDT", includeInactive: true }),
    ).toHaveLength(2);
    expect(store.listOverlays("binance_usdm:BTC/USDT:USDT", "15m")).toHaveLength(1);
    store.close();
  });

  // Provenance: Ticket 02 (Part 4), ADR-0009 | Scale: medium | Kind: spec
  it("migrates legacy alert_rules, enforces 3-source AlertRule lifecycle + soft-deactivation, and persists ObservationWatchlists", () => {
    const dbPath = makeTempDbPath();
    const baseTs = 1_700_000_000_000;

    // Seed a legacy pre-Part-4 alert_rules table (no source/status/attribution columns)
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE alert_rules (
        alert_id TEXT PRIMARY KEY,
        instrument_id TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        name TEXT NOT NULL,
        condition_json TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        cooldown_ms INTEGER NOT NULL,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL
      );
    `);
    legacyDb
      .prepare("INSERT INTO alert_rules VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        "legacy-enabled",
        "BINANCE:BTC-USDT-PERP",
        "1m",
        "Legacy Active",
        JSON.stringify({ kind: "price_cross_above", threshold: "50000" }),
        1,
        60_000,
        baseTs,
        baseTs,
      );
    legacyDb
      .prepare("INSERT INTO alert_rules VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        "legacy-disabled",
        "BINANCE:BTC-USDT-PERP",
        "1m",
        "Legacy Disabled",
        JSON.stringify({ kind: "price_cross_below", threshold: "49000" }),
        0,
        60_000,
        baseTs,
        baseTs,
      );
    legacyDb.close();

    const store = new CoreStateStore({ dbPath });
    const migratedDefault = store.listAlertRules("BINANCE:BTC-USDT-PERP");
    expect(migratedDefault.map((r) => [r.alertId, r.source, r.status, r.enabled])).toEqual([
      ["legacy-enabled", "HUMAN", "active", true],
    ]);

    const migratedAll = store.listAlertRules("BINANCE:BTC-USDT-PERP", {
      includeDeactivated: true,
    });
    expect(migratedAll.map((r) => [r.alertId, r.source, r.status, r.enabled])).toEqual([
      ["legacy-disabled", "HUMAN", "deactivated", false],
      ["legacy-enabled", "HUMAN", "active", true],
    ]);
    expect(migratedAll.every((r) => r.triggerOnce === undefined)).toBe(true);

    // Create AI alert with attribution and triggerOnce
    const aiAlert = store.upsertAlertRule({
      alertId: "alert-ai-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      name: "AI Breakout",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("51000") },
      source: "AI",
      status: "active",
      enabled: true,
      cooldownMs: 60_000,
      triggerOnce: true,
      snapshotId: "snap-1",
      actorId: "antigravity",
      traceRef: "trace-1",
      createdTs: baseTs + 1000,
      updatedTs: baseTs + 1000,
    });
    expect(aiAlert.source).toBe("AI");
    expect(aiAlert.triggerOnce).toBe(true);
    expect(store.getAlertRule("alert-ai-1")?.triggerOnce).toBe(true);
    // Omitting triggerOnce on update preserves true; explicit false clears it
    const preserved = store.upsertAlertRule({
      ...aiAlert,
      triggerOnce: undefined,
      name: "AI Breakout Preserved",
      updatedTs: baseTs + 1100,
    });
    expect(preserved.triggerOnce).toBe(true);
    const cleared = store.upsertAlertRule({
      ...preserved,
      triggerOnce: false,
      updatedTs: baseTs + 1200,
    });
    expect(cleared.triggerOnce).toBeUndefined();
    expect(store.getAlertRule("alert-ai-1")?.triggerOnce).toBeUndefined();
    expect(aiAlert.snapshotId).toBe("snap-1");
    expect(aiAlert.traceRef).toBe("trace-1");

    // Cross-source mutation rejected
    expect(() => store.upsertAlertRule({ ...aiAlert, source: "HUMAN" })).toThrow(
      CrossSourceMutationError,
    );
    expect(() =>
      store.setAlertRuleStatus("alert-ai-1", "paused", baseTs + 2000, ["HUMAN"]),
    ).toThrow(CrossSourceMutationError);

    // Pause -> Resume -> Soft-deactivate
    const paused = store.setAlertRuleStatus("alert-ai-1", "paused", baseTs + 2000, ["AI"]);
    expect(paused.status).toBe("paused");
    expect(paused.enabled).toBe(false);
    expect(
      store.listAlertRules("BINANCE:BTC-USDT-PERP", { outputSources: ["AI"] }).map((a) => a.status),
    ).toEqual(["paused"]);

    const resumed = store.setAlertRuleStatus("alert-ai-1", "active", baseTs + 3000, ["AI"]);
    expect(resumed.status).toBe("active");
    expect(resumed.enabled).toBe(true);

    const deactivated = store.setAlertRuleStatus(
      "alert-ai-1",
      "deactivated",
      baseTs + 4000,
      ["AI"],
    );
    expect(deactivated.status).toBe("deactivated");
    expect(deactivated.enabled).toBe(false);
    expect(store.listAlertRules("BINANCE:BTC-USDT-PERP", { outputSources: ["AI"] })).toHaveLength(0);
    expect(
      store.listAlertRules("BINANCE:BTC-USDT-PERP", {
        outputSources: ["AI"],
        includeDeactivated: true,
      }),
    ).toHaveLength(1);
    expect(() =>
      store.setAlertRuleStatus("alert-ai-1", "active", baseTs + 5000, ["AI"]),
    ).toThrow(AlertRuleDeactivatedError);

    // Watchlist persistence & cross-source isolation
    const wlAi = store.upsertWatchlist({
      watchlistId: "wl-ai-1",
      name: "AI Watchlist",
      source: "AI",
      instrumentIds: ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP", "BINANCE:BTC-USDT-PERP"],
      snapshotId: "snap-1",
      actorId: "antigravity",
      createdTs: baseTs + 1000,
      updatedTs: baseTs + 1000,
      active: true,
    });
    expect(wlAi.instrumentIds).toEqual(["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"]);
    expect(() => store.upsertWatchlist({ ...wlAi, source: "HUMAN" })).toThrow(
      CrossSourceMutationError,
    );
    expect(() => store.deactivateWatchlist("wl-ai-1", baseTs + 2000, ["HUMAN"])).toThrow(
      CrossSourceMutationError,
    );

    store.close();

    const store2 = new CoreStateStore({ dbPath });
    expect(store2.listWatchlists({ outputSources: ["AI"] })).toHaveLength(1);
    const deactWl = store2.deactivateWatchlist("wl-ai-1", baseTs + 3000, ["AI"]);
    expect(deactWl.active).toBe(false);
    expect(store2.listWatchlists()).toHaveLength(0);
    expect(store2.listWatchlists({ includeInactive: true })).toHaveLength(1);
    store2.close();
  });

  it("returns HUMAN and AI overlays across all timeframes while keeping SCRIPT overlays timeframe-scoped", () => {
    const dbPath = makeTempDbPath();
    const store = new CoreStateStore({ dbPath });
    const baseTs = 1_700_000_000_000;

    store.upsertOverlay({
      overlayId: "ov-human-legacy-tf",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      kind: "key_level",
      source: "HUMAN",
      title: "Human 15m Legacy",
      geometry: { kind: "key_level", price: "50000" as never, startTs: baseTs },
      lineage: [],
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });
    store.upsertOverlay({
      overlayId: "ov-human-universal",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "key_level",
      source: "HUMAN",
      title: "Human Universal",
      geometry: { kind: "key_level", price: "51000" as never, startTs: baseTs },
      lineage: [],
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });
    store.upsertOverlay({
      overlayId: "ov-ai-with-tf",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      kind: "key_level",
      source: "AI",
      title: "AI With 15m Origin",
      geometry: { kind: "key_level", price: "50500" as never, startTs: baseTs },
      lineage: [],
      snapshotId: "snap-ai-1",
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });
    store.upsertOverlay({
      overlayId: "ov-ai-universal",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "key_level",
      source: "AI",
      title: "AI Universal",
      geometry: { kind: "key_level", price: "51500" as never, startTs: baseTs },
      lineage: [],
      snapshotId: "snap-ai-2",
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });
    store.upsertOverlay({
      overlayId: "ov-script-15m",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      kind: "key_level",
      source: "SCRIPT",
      pluginId: "structure.swing-key-level",
      title: "Script 15m",
      geometry: { kind: "key_level", price: "52000" as never, startTs: baseTs },
      lineage: [],
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });

    const on1h = store.listOverlays("BINANCE:BTC-USDT-PERP", "1h");
    expect(on1h.map((o) => o.overlayId)).toEqual([
      "ov-ai-universal",
      "ov-ai-with-tf",
      "ov-human-legacy-tf",
      "ov-human-universal",
    ]);

    const on15m = store.listOverlays("BINANCE:BTC-USDT-PERP", "15m");
    expect(on15m.map((o) => o.overlayId)).toEqual([
      "ov-ai-universal",
      "ov-ai-with-tf",
      "ov-human-legacy-tf",
      "ov-human-universal",
      "ov-script-15m",
    ]);
    store.close();
  });

  it("prunes unreferenced obsolete SCRIPT overlays on sync while preserving lineage, alert_rule, and alert_trigger references", () => {
    const dbPath = makeTempDbPath();
    const store = new CoreStateStore({ dbPath });
    const baseTs = 1_700_000_000_000;
    const instrumentId = "BINANCE:BTC-USDT-PERP";
    const pluginId = "structure.auto-fibonacci";

    const mkScript = (overlayId: string, price: string, ts: number): ChartOverlay => ({
      overlayId,
      instrumentId,
      timeframe: "1m",
      kind: "key_level",
      source: "SCRIPT",
      title: `Script ${overlayId}`,
      geometry: { kind: "key_level", price: price as never, startTs: baseTs },
      lineage: [],
      pluginId,
      createdTs: ts,
      updatedTs: ts,
      active: true,
    });

    // Cycle 1: 4 SCRIPT overlays generated
    store.syncScriptOverlays(
      instrumentId,
      "1m",
      pluginId,
      [
        mkScript("ov-lineage", "50000", baseTs),
        mkScript("ov-rule", "50100", baseTs),
        mkScript("ov-trigger", "50200", baseTs),
        mkScript("ov-ephemeral-1", "50300", baseTs),
      ],
      baseTs,
      true,
    );

    // Protect ov-lineage via HUMAN edit, ov-rule via overlay_touch AlertRule, ov-trigger via AlertTrigger
    store.editOverlayAsHuman("ov-lineage", {
      title: "Human Edited",
      editedBy: "trader",
      editedTs: baseTs + 1000,
      newOverlayId: "ov-human-child",
    });
    store.upsertAlertRule({
      alertId: "alert-touch-protected",
      instrumentId,
      timeframe: "1m",
      name: "Touch protected overlay",
      condition: { kind: "overlay_touch", overlayId: "ov-rule", toleranceTicks: 0 },
      source: "HUMAN",
      status: "active",
      enabled: true,
      cooldownMs: 60_000,
      createdTs: baseTs + 1000,
      updatedTs: baseTs + 1000,
    });
    store.recordAlertTrigger({
      triggerId: "trig-protected",
      alertId: "alert-touch-protected",
      instrumentId,
      timeframe: "1m",
      snapshotId: "snap-1",
      triggerPrice: "50200" as never,
      tsTriggered: baseTs + 1500,
      message: "Touched",
      overlayId: "ov-trigger",
    });

    // Cycle 2 & 3: rotating ephemeral SCRIPT overlays
    store.syncScriptOverlays(
      instrumentId,
      "1m",
      pluginId,
      [mkScript("ov-ephemeral-2", "50400", baseTs + 60_000)],
      baseTs + 60_000,
      true,
    );
    store.syncScriptOverlays(
      instrumentId,
      "1m",
      pluginId,
      [mkScript("ov-ephemeral-3", "50500", baseTs + 120_000)],
      baseTs + 120_000,
      true,
    );

    const allRows = store.listOverlays(instrumentId, "1m", { includeInactive: true });
    const ids = allRows.map((o) => o.overlayId).sort();

    // Ephemeral unreferenced SCRIPT overlays (1 and 2) were pruned; active + protected + server-minted HUMAN fork remain
    const humanChildId = ids.find((id) => id.startsWith("ov-human-"));
    expect(humanChildId).toBeDefined();
    expect(humanChildId).not.toBe("ov-human-child");
    expect(ids).toEqual([
      "ov-ephemeral-3",
      humanChildId!,
      "ov-lineage",
      "ov-rule",
      "ov-trigger",
    ]);
    expect(store.getOverlay("ov-ephemeral-1")).toBeNull();
    expect(store.getOverlay("ov-ephemeral-2")).toBeNull();
    expect(store.getOverlay("ov-lineage")?.active).toBe(false);
    expect(store.getOverlay("ov-rule")?.active).toBe(false);
    expect(store.getOverlay("ov-trigger")?.active).toBe(false);
    expect(store.getOverlay("ov-ephemeral-3")?.active).toBe(true);

    store.close();
  });

  it("migrates legacy market_briefings columns, blocks cross-instrument ID reuse, and preserves createdTs DESC order + contentUpdatedTs on deactivation", () => {
    const dbPath = makeTempDbPath();
    const baseTs = 1_700_000_000_000;

    // Seed legacy market_briefings schema without wakeup_id, analysis_mode, cutoff_ts, content_updated_ts, deactivated_ts
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE market_briefings (
        briefing_id TEXT PRIMARY KEY,
        instrument_id TEXT NOT NULL,
        timeframe TEXT,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        key_findings_json TEXT NOT NULL,
        rationale TEXT,
        evidence_refs_json TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        created_by TEXT,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL,
        active INTEGER NOT NULL
      );
      INSERT INTO market_briefings VALUES (
        'brief-legacy-1', 'BINANCE:BTC-USDT-PERP', '1h', 'AI',
        'Legacy Brief', 'Legacy summary', '["f1"]', 'Legacy rationale', '["snap-0"]',
        'snap-0', 'claude-mcp', ${baseTs - 10_000}, ${baseTs - 5_000}, 0
      );
    `);
    legacyDb.close();

    const store = new CoreStateStore({ dbPath });
    const migrated = store.getBriefing("brief-legacy-1");
    expect(migrated).not.toBeNull();
    expect(migrated?.active).toBe(false);
    expect(migrated?.contentUpdatedTs).toBe(baseTs - 5_000);
    expect(migrated?.deactivatedTs).toBe(baseTs - 5_000);

    // Insert 3 active AI briefings in chronological creation order
    store.upsertBriefing({
      briefingId: "b-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      source: "AI",
      title: "First Brief",
      summary: "V1",
      keyFindings: ["k1"],
      evidenceRefs: ["snap-1"],
      snapshotId: "snap-1",
      wakeupId: "wk-1",
      analysisMode: "BACKTEST",
      cutoffTs: baseTs + 1000,
      createdBy: "claude-mcp",
      createdTs: baseTs + 1000,
      updatedTs: baseTs + 1000,
      active: true,
    });
    store.upsertBriefing({
      briefingId: "b-2",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      source: "AI",
      title: "Second Brief",
      summary: "V1",
      keyFindings: ["k2"],
      evidenceRefs: ["snap-2"],
      snapshotId: "snap-2",
      createdBy: "claude-mcp",
      createdTs: baseTs + 2000,
      updatedTs: baseTs + 2000,
      active: true,
    });

    // Cross-instrument reuse of the same briefingId is rejected
    expect(() =>
      store.upsertBriefing({
        briefingId: "b-1",
        instrumentId: "BINANCE:ETH-USDT-PERP",
        timeframe: "15m",
        source: "AI",
        title: "Cross instrument spoof",
        summary: "V1",
        keyFindings: ["k"],
        evidenceRefs: ["snap-1"],
        snapshotId: "snap-1",
        createdBy: "claude-mcp",
        createdTs: baseTs + 3000,
        updatedTs: baseTs + 3000,
        active: true,
      }),
    ).toThrow(CrossInstrumentBriefingError);

    // Deactivating b-1 must preserve its contentUpdatedTs while recording deactivatedTs,
    // and listBriefings({ includeInactive: true }) keeps created_ts DESC order (b-2 before b-1).
    const deactB1 = store.deactivateBriefing("b-1", baseTs + 50_000, ["AI"]);
    expect(deactB1.active).toBe(false);
    expect(deactB1.contentUpdatedTs).toBe(baseTs + 1000);
    expect(deactB1.deactivatedTs).toBe(baseTs + 50_000);
    expect(deactB1.wakeupId).toBe("wk-1");
    expect(deactB1.analysisMode).toBe("BACKTEST");
    expect(deactB1.cutoffTs).toBe(baseTs + 1000);

    const cleaned = store.deactivateAiOutputs(baseTs + 60_000, "BINANCE:BTC-USDT-PERP");
    expect(cleaned.briefings.map((b) => b.briefingId)).toEqual(["b-2"]);
    expect(store.getBriefing("b-2")?.contentUpdatedTs).toBe(baseTs + 2000);
    expect(store.getBriefing("b-2")?.deactivatedTs).toBe(baseTs + 60_000);

    const allDesc = store.listBriefings({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      includeInactive: true,
    });
    expect(allDesc.map((b) => b.briefingId)).toEqual(["b-2", "b-1", "brief-legacy-1"]);
    store.close();
  });

  it("persists append-only SystemTradingMode history and clamps interval queries cleanly", () => {
    const dbPath = makeTempDbPath();
    const store = new CoreStateStore({ dbPath });

    // Empty history synthesizes a single interval from current mode without throwing.
    expect(store.listSystemTradingModeTransitions()).toEqual([]);
    expect(store.querySystemTradingModeIntervals(1_000, 5_000)).toEqual([
      {
        mode: "ANALYSIS_ONLY",
        startTs: 1_000,
        endTs: 5_000,
        reason: "Current system mode (no transition history)",
        actorId: "system",
      },
    ]);

    // Record transitions across the timeline.
    store.setSystemTradingMode("ACTIVE", 1_000, {
      fromMode: "ANALYSIS_ONLY",
      reason: "Operator enabled trading",
      actorId: "human:trader-1",
    });
    store.setSystemTradingMode("LATCHED_STOP", 2_000, {
      fromMode: "ACTIVE",
      reason: "External anomaly",
      actorId: "agent:monitor",
    });
    store.setSystemTradingMode("LATCHED_STOP", 2_000, {
      fromMode: "LATCHED_STOP",
      reason: "Second latch same timestamp",
      actorId: "agent:watchdog",
    });
    store.setSystemTradingMode("ANALYSIS_ONLY", 3_500, {
      fromMode: "LATCHED_STOP",
      reason: "Human released latching stop",
      actorId: "human:trader-1",
    });
    // Legacy 2-arg overload keeps working and still appends history.
    store.setSystemTradingMode("REDUCING", 5_000);

    expect(store.getSystemTradingMode()).toBe("REDUCING");

    const all = store.listSystemTradingModeTransitions();
    expect(all).toHaveLength(5);
    expect(all.map((t) => [t.fromMode, t.toMode, t.actorId, t.changedTs])).toEqual([
      ["ANALYSIS_ONLY", "ACTIVE", "human:trader-1", 1_000],
      ["ACTIVE", "LATCHED_STOP", "agent:monitor", 2_000],
      ["LATCHED_STOP", "LATCHED_STOP", "agent:watchdog", 2_000],
      ["LATCHED_STOP", "ANALYSIS_ONLY", "human:trader-1", 3_500],
      ["ANALYSIS_ONLY", "REDUCING", "system", 5_000],
    ]);

    // Window entirely before first transition uses first.fromMode.
    expect(store.querySystemTradingModeIntervals(200, 800)).toEqual([
      {
        mode: "ANALYSIS_ONLY",
        startTs: 200,
        endTs: 800,
        reason: "Initial mode prior to transition at 1000",
        actorId: "system",
      },
    ]);

    // Window spanning before first transition through inside transitions (with same-ts dedup).
    expect(store.querySystemTradingModeIntervals(500, 4_000)).toEqual([
      {
        mode: "ANALYSIS_ONLY",
        startTs: 500,
        endTs: 1_000,
        reason: "Initial mode prior to transition at 1000",
        actorId: "system",
      },
      {
        mode: "ACTIVE",
        startTs: 1_000,
        endTs: 2_000,
        reason: "Operator enabled trading",
        actorId: "human:trader-1",
      },
      {
        mode: "LATCHED_STOP",
        startTs: 2_000,
        endTs: 3_500,
        reason: "Second latch same timestamp",
        actorId: "agent:watchdog",
      },
      {
        mode: "ANALYSIS_ONLY",
        startTs: 3_500,
        endTs: 4_000,
        reason: "Human released latching stop",
        actorId: "human:trader-1",
      },
    ]);

    // Boundary alignment: fromTs exactly at transition timestamp and toTs at another.
    expect(store.querySystemTradingModeIntervals(2_000, 3_500)).toEqual([
      {
        mode: "LATCHED_STOP",
        startTs: 2_000,
        endTs: 3_500,
        reason: "Second latch same timestamp",
        actorId: "agent:watchdog",
      },
    ]);

    // Window strictly after last transition clamps to latest transition state.
    expect(store.querySystemTradingModeIntervals(6_000, 7_000)).toEqual([
      {
        mode: "REDUCING",
        startTs: 6_000,
        endTs: 7_000,
        reason: "Mode changed to REDUCING",
        actorId: "system",
      },
    ]);

    // Zero-width window returns the single active mode at that timestamp.
    expect(store.querySystemTradingModeIntervals(2_500, 2_500)).toEqual([
      {
        mode: "LATCHED_STOP",
        startTs: 2_500,
        endTs: 2_500,
        reason: "Second latch same timestamp",
        actorId: "agent:watchdog",
      },
    ]);

    // Invalid bounds throw RangeError.
    expect(() => store.querySystemTradingModeIntervals(3_000, 2_000)).toThrow(RangeError);
    expect(() => store.querySystemTradingModeIntervals(-1, 2_000)).toThrow(RangeError);

    store.close();

    // SQLite append-only triggers reject direct UPDATE and DELETE even on reopen.
    const rawDb = new DatabaseSync(dbPath);
    expect(() =>
      rawDb.prepare("UPDATE system_mode_history SET reason = 'tampered' WHERE seq = 1").run(),
    ).toThrow(/append-only/i);
    expect(() => rawDb.prepare("DELETE FROM system_mode_history WHERE seq = 1").run()).toThrow(
      /append-only/i,
    );
    rawDb.close();

    // Restart preserves full mode history.
    const reopened = new CoreStateStore({ dbPath });
    expect(reopened.listSystemTradingModeTransitions()).toHaveLength(5);
    reopened.close();
  });
});
