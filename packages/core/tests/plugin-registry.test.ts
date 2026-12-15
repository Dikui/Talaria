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
  it("discovers all 21 built-in plugins from the workspace plugins directory", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const workspacePluginsDir = path.resolve(here, "../../../plugins");

    const registry = new PluginRegistry({ pluginsDir: workspacePluginsDir });
    const summary = await registry.reload();

    expect([...summary.loaded].sort()).toEqual([
      "indicator.kagi-state",
      "indicator.liquidation-flow",
      "indicator.orderbook-liquidity",
      "indicator.orderflow-cvd",
      "indicator.perp-derivatives",
      "indicator.renko-state",
      "indicator.three-line-break",
      "signal.bos-pullback",
      "signal.candlestick-patterns",
      "signal.liquidity-sweep",
      "signal.record-sessions",
      "signal.structure-touch",
      "structure.auto-fibonacci",
      "structure.auto-trendlines",
      "structure.bos-choch",
      "structure.confluence-band",
      "structure.fvg",
      "structure.liquidation-clusters",
      "structure.nison-zones",
      "structure.swing-key-level",
      "structure.trading-range",
    ]);
    expect(registry.list()).toHaveLength(21);
    expect(registry.get("indicator.orderflow-cvd")?.manifest.kind).toBe("indicator");
    expect(registry.get("indicator.perp-derivatives")?.manifest.kind).toBe("indicator");
    expect(registry.get("indicator.orderbook-liquidity")?.manifest.kind).toBe("indicator");
    expect(registry.get("indicator.liquidation-flow")?.manifest.kind).toBe("indicator");
    expect(registry.get("structure.bos-choch")?.manifest.kind).toBe("structure");
    expect(registry.get("structure.confluence-band")?.manifest.kind).toBe("structure");
    expect(registry.get("signal.structure-touch")?.manifest.kind).toBe("signal");
    expect(registry.get("signal.bos-pullback")?.manifest.kind).toBe("signal");
  });

  it("validates and applies defaults to plugin parameters against manifest.paramsSchema", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const workspacePluginsDir = path.resolve(here, "../../../plugins");

    const registry = new PluginRegistry({ pluginsDir: workspacePluginsDir });
    await registry.reload();

    expect(registry.validateParams("indicator.orderflow-cvd", {})).toEqual({
      resetWindowBars: 0,
    });
    expect(registry.validateParams("indicator.orderflow-cvd", { resetWindowBars: 20 })).toEqual({
      resetWindowBars: 20,
    });
    expect(registry.validateParams("structure.fvg", {})).toEqual({
      minGapPct: "0",
      onlyUnfilled: true,
    });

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
    expect(registry.validateParams("signal.bos-pullback", {})).toEqual({
      confirmBars: 3,
      maxPullbackBars: 12,
      tolerancePct: "0.25",
    });
    expect(registry.validateParams("signal.structure-touch", {})).toEqual({
      confirmBars: 3,
      tolerancePct: "0.05",
      minGapPct: "0",
    });
    expect(registry.validateParams("structure.trading-range", {})).toEqual({
      confirmBars: 3,
      tolerancePct: "0.4",
      minTouchesPerSide: 2,
      minRangePct: "0.5",
      maxBreakPct: "0.5",
      onlyActive: true,
      maxRanges: 4,
    });
    expect(registry.validateParams("signal.liquidity-sweep", {})).toEqual({
      confirmBars: 3,
      maxReclaimBars: 3,
      maxBreakAtrMult: "0.5",
      atrLength: 14,
      chochWindowBars: 6,
      requireChochOnly: false,
    });
    expect(registry.validateParams("structure.auto-trendlines", {})).toEqual({
      engine: "pivot_clustered",
      lookbackBars: 120,
      envelopeLookbackBars: 30,
      swingLeft: 3,
      swingRight: 3,
      fitMode: "wick",
      priceScaleMode: "linear",
      islandAtrMult: "3",
      toleranceAtrMult: "0.25",
      toleranceBps: "15",
      onlyActive: true,
      maxTrendlines: 4,
      enableChannels: true,
      clusterSlopeTol: "0.0015",
      clusterPriceTolPct: "1",
    });
    expect(registry.validateParams("structure.auto-fibonacci", {})).toEqual({
      swingLeft: 3,
      swingRight: 3,
      minSwingAtrMult: "2.5",
      lookbackBars: 120,
      direction: "auto",
      priceScaleMode: "linear",
      enableExtensions: true,
      goldenPocketMode: "classic_618_65",
      touchToleranceBps: "15",
    });
    expect(() =>
      registry.validateParams("structure.auto-trendlines", { lookbackBars: 5 }),
    ).toThrow(RangeError);
    expect(() =>
      registry.validateParams("structure.auto-fibonacci", { minSwingAtrMult: "-1" }),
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
    expect(() =>
      registry.validateParams("indicator.orderflow-cvd", { resetWindowBars: -1 }),
    ).toThrow();
    expect(() =>
      registry.validateParams("indicator.orderflow-cvd", { resetWindowBars: 20, unknown: true }),
    ).toThrow();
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

  it("reloads both built-in pluginsDir and isolated userPluginsDir while protecting built-in IDs", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const workspacePluginsDir = path.resolve(here, "../../../plugins");
    const userPluginsDir = makeTempDir("talaria-user-plugins-");

    const registry = new PluginRegistry({
      pluginsDir: workspacePluginsDir,
      userPluginsDir,
    });
    const first = await registry.reload();
    expect(first.builtinCount).toBe(21);
    expect(first.userCount).toBe(0);

    registry.saveUserPluginFiles({
      pluginId: "indicator.user-custom-ts",
      version: "0.1.0",
      origin: "AI",
      nowTs: 1_700_000_000_000,
      source: `
        import { assertDecimalStr } from "@talaria/types";
        export const plugin = {
          manifest: {
            id: "indicator.user-custom-ts",
            version: "0.1.0",
            kind: "indicator",
            displayName: "User Custom TS",
            paramsSchema: {},
          },
          compute(ctx) {
            return {
              series: {
                closeCopy: ctx.bars.map((b) => ({ tsEvent: b.tsEvent, value: assertDecimalStr(b.close) })),
              },
            };
          },
        };
      `,
    });

    // Attempt to shadow a built-in plugin inside userPluginsDir -> must be ignored
    const shadowDir = path.join(userPluginsDir, "shadow-fvg");
    mkdirSync(shadowDir, { recursive: true });
    writeFileSync(
      path.join(shadowDir, "index.ts"),
      `export const plugin = {
        manifest: { id: "structure.fvg", version: "9.9.9", kind: "structure", displayName: "Shadow", paramsSchema: {} },
        compute: () => ({ overlays: [] }),
      };`,
    );

    const second = await registry.reload();
    expect(second.builtinCount).toBe(21);
    expect(second.userCount).toBe(1);
    expect(registry.getMetadata("structure.fvg")).toMatchObject({
      origin: "BUILTIN",
      removable: false,
    });
    expect(registry.get("structure.fvg")?.manifest.version).not.toBe("9.9.9");
    expect(registry.getMetadata("indicator.user-custom-ts")).toMatchObject({
      origin: "AI",
      removable: true,
    });

    const archived = registry.archiveUserPluginDir("indicator.user-custom-ts", 1_700_000_005_000);
    expect(archived.archived).toBe(true);

    const third = await registry.reload();
    expect(third.removed).toContain("indicator.user-custom-ts");
    expect(third.userCount).toBe(0);
    expect(registry.get("indicator.user-custom-ts")).toBeUndefined();
  });
});
