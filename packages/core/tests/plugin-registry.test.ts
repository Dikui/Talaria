/**
 * Contract tests for PluginRegistry dynamic discovery, hot reload, and parameter validation.
 * Provenance: Ticket 03, docs/architecture.md §4.2, ADR-0004.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PluginRegistry } from "../src/plugin-registry.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PluginRegistry", () => {
  it("discovers all 19 built-in plugins from the workspace plugins directory", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const workspacePluginsDir = path.resolve(here, "../../../plugins");

    const registry = new PluginRegistry({ pluginsDir: workspacePluginsDir });
    const summary = await registry.reload();

    expect([...summary.loaded].sort()).toEqual([
      "indicator.atr",
      "indicator.ema",
      "indicator.liquidation-flow",
      "indicator.macd",
      "indicator.orderbook-liquidity",
      "indicator.orderflow-cvd",
      "indicator.perp-derivatives",
      "indicator.rsi",
      "indicator.vwap",
      "signal.bos-pullback",
      "signal.ema-cross",
      "signal.macd-cross",
      "signal.rsi-reversion",
      "signal.structure-touch",
      "structure.bos-choch",
      "structure.confluence-band",
      "structure.fvg",
      "structure.liquidation-clusters",
      "structure.swing-key-level",
    ]);
    expect(registry.list()).toHaveLength(19);
    expect(registry.get("indicator.ema")?.manifest.kind).toBe("indicator");
    expect(registry.get("indicator.rsi")?.manifest.kind).toBe("indicator");
    expect(registry.get("indicator.atr")?.manifest.kind).toBe("indicator");
    expect(registry.get("indicator.macd")?.manifest.kind).toBe("indicator");
    expect(registry.get("indicator.vwap")?.manifest.kind).toBe("indicator");
    expect(registry.get("structure.bos-choch")?.manifest.kind).toBe("structure");
    expect(registry.get("structure.confluence-band")?.manifest.kind).toBe("structure");
    expect(registry.get("signal.ema-cross")?.manifest.kind).toBe("signal");
    expect(registry.get("signal.macd-cross")?.manifest.kind).toBe("signal");
    expect(registry.get("signal.rsi-reversion")?.manifest.kind).toBe("signal");
    expect(registry.get("signal.bos-pullback")?.manifest.kind).toBe("signal");
  });

  it("validates and applies defaults to plugin parameters against manifest.paramsSchema", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const workspacePluginsDir = path.resolve(here, "../../../plugins");

    const registry = new PluginRegistry({ pluginsDir: workspacePluginsDir });
    await registry.reload();

    expect(registry.validateParams("indicator.ema", {})).toEqual({ period: 20 });
    expect(registry.validateParams("indicator.ema", { period: 14 })).toEqual({ period: 14 });
    expect(registry.validateParams("structure.fvg", {})).toEqual({
      minGapPct: "0",
      onlyUnfilled: true,
    });

    expect(registry.validateParams("indicator.rsi", {})).toEqual({ period: 14 });
    expect(registry.validateParams("indicator.atr", {})).toEqual({ period: 14 });
    expect(registry.validateParams("indicator.macd", {})).toEqual({
      fastPeriod: 12,
      slowPeriod: 26,
      signalPeriod: 9,
    });
    expect(registry.validateParams("indicator.vwap", {})).toEqual({ resetMode: "utc_day" });
    expect(registry.validateParams("structure.bos-choch", {})).toEqual({
      confirmBars: 3,
      maxEvents: 20,
    });
    expect(registry.validateParams("structure.confluence-band", {})).toEqual({
      timeframeGroup: "1h,4h,1d",
      confirmBars: 3,
      clusterTolerancePct: "0.35",
      minTimeframes: 2,
      maxBands: 8,
    });
    expect(registry.validateParams("signal.ema-cross", {})).toEqual({
      fastPeriod: 9,
      slowPeriod: 21,
    });
    expect(registry.validateParams("signal.macd-cross", {})).toEqual({
      fastPeriod: 12,
      slowPeriod: 26,
      signalPeriod: 9,
    });
    expect(registry.validateParams("signal.rsi-reversion", {})).toEqual({
      period: 14,
      oversold: "30",
      overbought: "70",
    });
    expect(registry.validateParams("signal.bos-pullback", {})).toEqual({
      confirmBars: 3,
      maxPullbackBars: 12,
      tolerancePct: "0.25",
    });
    expect(() =>
      registry.validateParams("signal.ema-cross", { fastPeriod: 21, slowPeriod: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      registry.validateParams("signal.macd-cross", { fastPeriod: 26, slowPeriod: 12, signalPeriod: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      registry.validateParams("signal.rsi-reversion", { oversold: "50" }),
    ).toThrow(RangeError);
    expect(() =>
      registry.validateParams("signal.bos-pullback", { maxPullbackBars: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      registry.validateParams("structure.bos-choch", { maxEvents: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      registry.validateParams("structure.confluence-band", { clusterTolerancePct: "0.01" }),
    ).toThrow(RangeError);
    expect(() => registry.validateParams("indicator.rsi", { period: 1 })).toThrow();
    expect(() => registry.validateParams("indicator.atr", { period: 0 })).toThrow();
    expect(() =>
      registry.validateParams("indicator.macd", { fastPeriod: 26, slowPeriod: 12, signalPeriod: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      registry.validateParams("indicator.macd", { fastPeriod: 12, slowPeriod: 12 }),
    ).toThrow(RangeError);
    expect(() => registry.validateParams("indicator.vwap", { resetMode: "weekly" })).toThrow();
    expect(() => registry.validateParams("indicator.ema", { period: 0 })).toThrow();
    expect(() => registry.validateParams("indicator.ema", { period: 14, unknown: true })).toThrow();
    expect(() =>
      registry.validateParams("structure.fvg", { minGapPct: "not-a-decimal" }),
    ).toThrow();
  });

  it("supports dynamically adding and removing a plugin directory at runtime without core changes", async () => {
    const tempPluginsDir = makeTempDir("talaria-plugins-");
    const registry = new PluginRegistry({ pluginsDir: tempPluginsDir });

    const initial = await registry.reload();
    expect(initial.loaded).toEqual([]);
    expect(registry.list()).toEqual([]);

    const pluginSubdir = path.join(tempPluginsDir, "custom-constant");
    mkdirSync(pluginSubdir, { recursive: true });
    writeFileSync(
      path.join(pluginSubdir, "package.json"),
      JSON.stringify({
        name: "temp-custom-constant",
        type: "module",
        main: "./index.mjs",
      }),
    );
    writeFileSync(
      path.join(pluginSubdir, "index.mjs"),
      `export const plugin = {
        manifest: {
          id: "indicator.custom-constant",
          version: "0.1.0",
          kind: "indicator",
          displayName: "Custom Constant",
          paramsSchema: {
            level: { type: "decimal", label: "Level", defaultValue: "100" }
          }
        },
        compute(ctx, params) {
          return {
            series: {
              constant: ctx.bars.map((b) => ({ tsEvent: b.tsEvent, value: params.level ?? "100" }))
            }
          };
        }
      };`,
    );

    const added = await registry.reload();
    expect(added.loaded).toEqual(["indicator.custom-constant"]);
    expect(added.removed).toEqual([]);
    expect(registry.get("indicator.custom-constant")).toBeDefined();

    rmSync(pluginSubdir, { recursive: true, force: true });
    const removed = await registry.reload();
    expect(removed.removed).toEqual(["indicator.custom-constant"]);
    expect(registry.get("indicator.custom-constant")).toBeUndefined();
    expect(registry.list()).toEqual([]);
  });

  // Provenance: Ticket 01 (Part 3), spec.md §3.1 | Scale: small | Kind: spec
  it("validates optional signalsSchema on registerPlugin and reload", async () => {
    const registry = new PluginRegistry();

    expect(() =>
      registry.registerPlugin({
        manifest: {
          id: "signal.valid",
          version: "0.1.0",
          kind: "signal",
          displayName: "Valid Signal",
          paramsSchema: {},
          signalsSchema: {
            breakout_up: {
              label: "Breakout Up",
              direction: "bullish",
              description: "Closes above resistance",
            },
          },
        },
        compute: () => ({ signals: [] }),
      }),
    ).not.toThrow();

    expect(() =>
      registry.registerPlugin({
        manifest: {
          id: "signal.bad-direction",
          version: "0.1.0",
          kind: "signal",
          displayName: "Bad Direction",
          paramsSchema: {},
          signalsSchema: {
            bad: {
              label: "Bad",
              direction: "sideways" as "bullish",
            },
          },
        },
        compute: () => ({ signals: [] }),
      }),
    ).toThrow(TypeError);

    expect(() =>
      registry.registerPlugin({
        manifest: {
          id: "signal.empty-label",
          version: "0.1.0",
          kind: "signal",
          displayName: "Empty Label",
          paramsSchema: {},
          signalsSchema: {
            empty_label: {
              label: "  ",
              direction: "neutral",
            },
          },
        },
        compute: () => ({ signals: [] }),
      }),
    ).toThrow(TypeError);

    expect(() =>
      registry.registerPlugin({
        manifest: {
          id: "signal.array-schema",
          version: "0.1.0",
          kind: "signal",
          displayName: "Array Schema",
          paramsSchema: {},
          signalsSchema: [] as unknown as Record<string, never>,
        },
        compute: () => ({ signals: [] }),
      }),
    ).toThrow(TypeError);
  });
});
