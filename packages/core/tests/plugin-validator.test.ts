/**
 * Contract tests for the 3 user-plugin validation gates (schema & static purity,
 * bounded-timeout sample run, and PIT lookahead invariance).
 * Provenance: Ticket 06 (Part 4), spec.md §5, ADR-0009 §3.
 * Scale: medium | Kind: spec
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateUserPluginSource } from "../src/plugin-validator.js";

const VALID_CUSTOM_PLUGIN = `
import { Decimal } from "decimal.js";
import { assertDecimalStr, type DecimalStr } from "@talaria/types";
import type { PluginManifest, PluginReadonlyContext, TalariaPlugin } from "@talaria/plugin-sdk";

const manifest: PluginManifest = {
  id: "indicator.custom-mid-range",
  version: "1.0.0",
  kind: "indicator",
  displayName: "Custom Mid Range",
  paramsSchema: {
    multiplier: { type: "decimal", label: "Multiplier", defaultValue: assertDecimalStr("1") },
  },
  seriesSchema: {
    mid: { label: "Bar Midpoint", pane: "price", style: "line" },
  },
};

export const plugin: TalariaPlugin<{ multiplier?: DecimalStr }> = {
  manifest,
  compute(ctx: PluginReadonlyContext, params = {}) {
    const mult = new Decimal(assertDecimalStr(params.multiplier ?? "1"));
    const two = new Decimal("2");
    const points = ctx.bars.map((bar) => {
      const high = new Decimal(assertDecimalStr(bar.high));
      const low = new Decimal(assertDecimalStr(bar.low));
      const mid = high.plus(low).dividedBy(two).times(mult);
      return { tsEvent: bar.tsEvent, value: assertDecimalStr(mid.toFixed()) };
    });
    return { series: { mid: points } };
  },
};
`;

describe("validateUserPluginSource", () => {
  it("passes all 15 built-in plugins through all 3 validation gates", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsRoot = path.resolve(here, "../../../plugins");
    const entryFiles: string[] = [];

    for (const kindDir of readdirSync(pluginsRoot)) {
      const kindPath = path.join(pluginsRoot, kindDir);
      if (!statSync(kindPath).isDirectory()) continue;
      for (const pkgDir of readdirSync(kindPath)) {
        const entry = path.join(kindPath, pkgDir, "src", "index.ts");
        if (statSync(path.join(kindPath, pkgDir)).isDirectory()) {
          entryFiles.push(entry);
        }
      }
    }

    expect(entryFiles).toHaveLength(15);
    for (const file of entryFiles) {
      const source = readFileSync(file, "utf8");
      const report = await validateUserPluginSource(source);
      expect(report.valid, `Expected ${file} to pass: ${JSON.stringify(report.diagnostics)}`).toBe(
        true,
      );
      expect(report.gates).toEqual({
        schemaAndPurity: "pass",
        sampleRun: "pass",
        pitLookahead: "pass",
      });
    }
  });

  it("accepts a clean TypeScript user plugin using DecimalStr and @talaria/plugin-sdk", async () => {
    const report = await validateUserPluginSource(VALID_CUSTOM_PLUGIN);
    expect(report.valid).toBe(true);
    expect(report.pluginId).toBe("indicator.custom-mid-range");
    expect(report.diagnostics).toEqual([]);
    expect(report.gates).toEqual({
      schemaAndPurity: "pass",
      sampleRun: "pass",
      pitLookahead: "pass",
    });
  });

  it("Gate 1: rejects forbidden I/O, network, process, database, and wall-clock APIs with exact line numbers", async () => {
    const cases: Array<{ readonly label: string; readonly snippet: string; readonly expectedCode: string }> = [
      { label: "node:fs", snippet: 'import fs from "node:fs";', expectedCode: "FORBIDDEN_IMPORT" },
      { label: "node:net", snippet: 'import net from "node:net";', expectedCode: "FORBIDDEN_IMPORT" },
      { label: "node:http", snippet: 'import http from "node:http";', expectedCode: "FORBIDDEN_IMPORT" },
      { label: "node:https", snippet: 'import https from "node:https";', expectedCode: "FORBIDDEN_IMPORT" },
      { label: "node:child_process", snippet: 'import cp from "node:child_process";', expectedCode: "FORBIDDEN_IMPORT" },
      { label: "node:sqlite", snippet: 'import { DatabaseSync } from "node:sqlite";', expectedCode: "FORBIDDEN_IMPORT" },
      { label: "@duckdb/node-api", snippet: 'import duckdb from "@duckdb/node-api";', expectedCode: "FORBIDDEN_IMPORT" },
      { label: "ccxt", snippet: 'import ccxt from "ccxt";', expectedCode: "FORBIDDEN_IMPORT" },
      { label: "fetch", snippet: 'const x = fetch("https://example.com");', expectedCode: "FORBIDDEN_NETWORK_OR_IO" },
      { label: "Date.now", snippet: "const nowTs = Date.now();", expectedCode: "FORBIDDEN_WALL_CLOCK" },
    ];

    for (const c of cases) {
      const code = `${c.snippet}\n${VALID_CUSTOM_PLUGIN}`;
      const report = await validateUserPluginSource(code);
      expect(report.valid, `Expected rejection for ${c.label}`).toBe(false);
      expect(report.gates.schemaAndPurity).toBe("fail");
      expect(report.gates.sampleRun).toBe("skipped");
      expect(report.diagnostics[0]?.code).toBe(c.expectedCode);
      expect(report.diagnostics[0]?.line).toBe(1);
    }
  });

  it("Gate 1: rejects bare number price/quantity arithmetic and raw floats with exact line numbers", async () => {
    const badArithmetic = `
import { assertDecimalStr } from "@talaria/types";
export const plugin = {
  manifest: {
    id: "indicator.bad-float",
    version: "1.0.0",
    kind: "indicator",
    displayName: "Bad Float",
    paramsSchema: {},
  },
  compute(ctx) {
    return {
      series: {
        bad: ctx.bars.map((b) => ({ tsEvent: b.tsEvent, value: assertDecimalStr(String(Number(b.close) * 1.05)) })),
      },
    };
  },
};
`;
    const report = await validateUserPluginSource(badArithmetic);
    expect(report.valid).toBe(false);
    expect(report.gates.schemaAndPurity).toBe("fail");
    expect(report.diagnostics.some((d) => d.code === "BARE_FLOAT_ARITHMETIC" && d.line === 14)).toBe(
      true,
    );

    const directSub = `
export const plugin = {
  manifest: {
    id: "indicator.bad-sub",
    version: "1.0.0",
    kind: "indicator",
    displayName: "Bad Sub",
    paramsSchema: {},
  },
  compute(ctx) {
    return {
      series: {
        spread: ctx.bars.map((b) => ({ tsEvent: b.tsEvent, value: String(b.high - b.low) })),
      },
    };
  },
};
`;
    const subReport = await validateUserPluginSource(directSub);
    expect(subReport.valid).toBe(false);
    expect(subReport.diagnostics.some((d) => d.code === "BARE_FLOAT_ARITHMETIC" && d.line === 13)).toBe(
      true,
    );
  });

  it("Gate 1: rejects reserved prefixes and collisions with built-in plugin IDs", async () => {
    const collisionSource = VALID_CUSTOM_PLUGIN.replace(
      '"indicator.custom-mid-range"',
      '"structure.fvg"',
    );
    const report = await validateUserPluginSource(collisionSource, {
      builtinPluginIds: new Set(["structure.fvg"]),
    });
    expect(report.valid).toBe(false);
    expect(report.diagnostics.some((d) => d.code === "BUILTIN_PLUGIN_COLLISION")).toBe(true);

    const reservedSource = VALID_CUSTOM_PLUGIN.replace(
      '"indicator.custom-mid-range"',
      '"talaria.core.fake"',
    );
    const reservedReport = await validateUserPluginSource(reservedSource);
    expect(reservedReport.valid).toBe(false);
    expect(reservedReport.diagnostics.some((d) => d.code === "RESERVED_PLUGIN_ID")).toBe(true);
  });

  it("Gate 2: enforces bounded execution timeout on sample bars", async () => {
    const infiniteLoopSource = `
export const plugin = {
  manifest: {
    id: "indicator.infinite-loop",
    version: "1.0.0",
    kind: "indicator",
    displayName: "Infinite Loop",
    paramsSchema: {},
  },
  compute() {
    while (true) {}
  },
};
`;
    const report = await validateUserPluginSource(infiniteLoopSource, { timeoutMs: 120 });
    expect(report.valid).toBe(false);
    expect(report.gates.schemaAndPurity).toBe("pass");
    expect(report.gates.sampleRun).toBe("fail");
    expect(report.gates.pitLookahead).toBe("skipped");
    expect(report.diagnostics[0]?.code).toBe("EXECUTION_TIMEOUT");
  });

  it("Gate 2: rejects emitted signals when manifest.signalsSchema is undefined", async () => {
    const source = `
      import { assertDecimalStr } from "@talaria/types";
      export const plugin = {
        manifest: {
          id: "signal.missing-schema",
          version: "0.1.0",
          kind: "signal",
          displayName: "Missing Signal Schema",
          paramsSchema: {},
        },
        compute(ctx) {
          const bar = ctx.bars[ctx.bars.length - 1];
          return {
            signals: bar ? [{
              signalName: "undeclared_sig",
              tsEvent: bar.tsEvent,
              price: assertDecimalStr(bar.close),
              direction: "bullish",
            }] : [],
          };
        },
      };
    `;
    const report = await validateUserPluginSource(source);
    expect(report.valid).toBe(false);
    expect(report.diagnostics.some((d) => d.code === "UNDECLARED_SIGNAL_NAME")).toBe(true);
  });

  it("Gate 3: rejects future-bar repainting and stateful lookahead leaks", async () => {
    const repaintSource = `
import { assertDecimalStr } from "@talaria/types";
export const plugin = {
  manifest: {
    id: "indicator.repaint-leak",
    version: "1.0.0",
    kind: "indicator",
    displayName: "Repaint Leak",
    paramsSchema: {},
  },
  compute(ctx) {
    const latestClose = ctx.bars[ctx.bars.length - 1]?.close ?? "0";
    return {
      series: {
        leaky: ctx.bars.map((b) => ({ tsEvent: b.tsEvent, value: assertDecimalStr(latestClose) })),
      },
    };
  },
};
`;
    const repaintReport = await validateUserPluginSource(repaintSource);
    expect(repaintReport.valid).toBe(false);
    expect(repaintReport.gates).toEqual({
      schemaAndPurity: "pass",
      sampleRun: "pass",
      pitLookahead: "fail",
    });
    expect(repaintReport.diagnostics[0]?.code).toBe("LOOKAHEAD_SERIES_REPAINT");

    const statefulLeakSource = `
import { assertDecimalStr } from "@talaria/types";
let cachedCount = 0;
export const plugin = {
  manifest: {
    id: "indicator.stateful-leak",
    version: "1.0.0",
    kind: "indicator",
    displayName: "Stateful Leak",
    paramsSchema: {},
  },
  compute(ctx) {
    cachedCount += ctx.bars.length;
    const val = assertDecimalStr(String(cachedCount));
    return {
      series: {
        leaky: ctx.bars.map((b) => ({ tsEvent: b.tsEvent, value: val })),
      },
    };
  },
};
`;
    const statefulReport = await validateUserPluginSource(statefulLeakSource);
    expect(statefulReport.valid).toBe(false);
    expect(statefulReport.gates.pitLookahead).toBe("fail");
    expect(statefulReport.diagnostics[0]?.code).toBe("STATEFUL_LOOKAHEAD_LEAK");
  });
});
