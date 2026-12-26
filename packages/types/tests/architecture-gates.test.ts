/**
 * Contract & boundary gate tests for scripts/check-boundaries.mjs.
 * Provenance: Ticket 01, docs/architecture.md §3.2, ADR-0001, ADR-0002, ADR-0004.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkBoundaries } from "../../../scripts/check-boundaries.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, "../../..");

const tempDirs: string[] = [];

function createFixtureWorkspace(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "talaria-boundary-test-"));
  tempDirs.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("architecture and precision boundary gates", () => {
  it("passes with zero violations on the live Talaria workspace", () => {
    const report = checkBoundaries(WORKSPACE_ROOT);
    expect(report.violations).toEqual([]);
    expect(report.checkedFiles).toBeGreaterThan(0);
  });

  it("rejects 6-module DAG violations, desktop direct storage imports, and banned AGPL vela-pinets", () => {
    const fixture = createFixtureWorkspace({
      "packages/plugin-sdk/package.json": JSON.stringify({
        name: "@talaria/plugin-sdk",
        dependencies: { "@talaria/types": "workspace:*" },
      }),
      "packages/plugin-sdk/src/bad.ts": `import { x } from "@talaria/core";\nexport { x };\n`,
      "apps/desktop/package.json": JSON.stringify({
        name: "@talaria/desktop",
        dependencies: { "@talaria/types": "workspace:*", "@luxalgo/vela-pinets": "0.1.0" },
      }),
      "apps/desktop/src/bad.ts": `
        import { DuckDBInstance } from "@duckdb/node-api";
        import { DatabaseSync } from "node:sqlite";
        import { query } from "@talaria/data-foundation";
        export { DuckDBInstance, DatabaseSync, query };
      `,
      "plugins/indicators/orderflow-cvd/package.json": JSON.stringify({
        name: "@talaria/plugin-orderflow-cvd",
        dependencies: { "@talaria/types": "workspace:*", "@talaria/plugin-sdk": "workspace:*" },
      }),
      "plugins/indicators/orderflow-cvd/src/bad.ts": `import { z } from "../../../packages/core/src/index.js";\nexport { z };\n`,
    });

    const report = checkBoundaries(fixture);
    const rules = report.violations.map((v) => v.rule);
    expect(rules).toContain("DAG_VIOLATION");
    expect(rules).toContain("BANNED_PACKAGE");
    expect(report.violations.some((v) => v.file.includes("packages/plugin-sdk/src/bad.ts"))).toBe(true);
    expect(report.violations.some((v) => v.file.includes("apps/desktop/src/bad.ts"))).toBe(true);
    expect(report.violations.some((v) => v.file.includes("plugins/indicators/orderflow-cvd/src/bad.ts"))).toBe(true);
  });

  it("rejects Node I/O imports and Date.now() wall-clock calls in L0 packages and plugins", () => {
    const fixture = createFixtureWorkspace({
      "packages/types/package.json": JSON.stringify({ name: "@talaria/types" }),
      "packages/types/src/bad.ts": `import fs from "node:fs";\nexport const t = () => Date.now();\nexport { fs };\n`,
      "plugins/structures/fvg/package.json": JSON.stringify({
        name: "@talaria/plugin-fvg",
        dependencies: { "@talaria/types": "workspace:*", "@talaria/plugin-sdk": "workspace:*" },
      }),
      "plugins/structures/fvg/src/bad.ts": `import ccxt from "ccxt";\nexport const now = Date.now();\nexport { ccxt };\n`,
    });

    const report = checkBoundaries(fixture);
    const rules = report.violations.map((v) => v.rule);
    expect(rules).toContain("ZERO_IO_VIOLATION");
    expect(rules).toContain("WALL_CLOCK_VIOLATION");
  });

  it("rejects raw floating-point arithmetic, parseFloat, and Number() coercions in core decimal paths", () => {
    const fixture = createFixtureWorkspace({
      "packages/core/package.json": JSON.stringify({
        name: "@talaria/core",
        dependencies: { "@talaria/types": "workspace:*", "@talaria/plugin-sdk": "workspace:*" },
      }),
      "packages/core/src/bad.ts": `
        import { Decimal } from "decimal.js";
        export function badPrice(raw: string) {
          const p = parseFloat(raw);
          const q = Number(raw);
          const d = new Decimal(0.1);
          const fee = 0.0005;
          return { p, q, d, fee };
        }
      `,
      "packages/core/src/good.ts": `
        // Comments mentioning parseFloat(x) or 0.1 or Date.now() must be ignored.
        export function ok(ts: number, raw: string) {
          const msg = "0.1 parseFloat(x) Number(y)";
          const safeTs = Number.isInteger(ts) ? ts : 0;
          const idx = Number(raw); // @talaria-allow-number: explicit integer index helper
          return { msg, safeTs, idx };
        }
      `,
    });

    const report = checkBoundaries(fixture);
    const badViolations = report.violations.filter((v) => v.file.includes("packages/core/src/bad.ts"));
    const goodViolations = report.violations.filter((v) => v.file.includes("packages/core/src/good.ts"));

    expect(badViolations.length).toBeGreaterThanOrEqual(4);
    expect(badViolations.every((v) => v.rule === "PRECISION_VIOLATION")).toBe(true);
    expect(goodViolations).toEqual([]);
  });

  it("enforces @talaria/health isolation: only @talaria/types allowed, no network/decimal.js, and business modules cannot import @talaria/health", () => {
    const fixture = createFixtureWorkspace({
      "packages/health/package.json": JSON.stringify({
        name: "@talaria/health",
        dependencies: {
          "@talaria/types": "workspace:*",
          "decimal.js": "^10.6.0",
          ccxt: "^4.5.94",
        },
      }),
      "packages/health/src/bad.ts": `
        import net from "node:net";
        import { something } from "@talaria/core";
        export async function badProbe() {
          const price = 0.25;
          await fetch("https://example.com");
          return { net, something, price };
        }
      `,
      "packages/core/package.json": JSON.stringify({
        name: "@talaria/core",
        dependencies: { "@talaria/types": "workspace:*", "@talaria/health": "workspace:*" },
      }),
      "packages/data-foundation/package.json": JSON.stringify({
        name: "@talaria/data-foundation",
        dependencies: { "@talaria/types": "workspace:*", "@talaria/health": "workspace:*" },
      }),
      "packages/gateway/package.json": JSON.stringify({
        name: "@talaria/gateway",
        dependencies: { "@talaria/types": "workspace:*", "@talaria/health": "workspace:*" },
      }),
      "apps/daemon/package.json": JSON.stringify({
        name: "@talaria/daemon",
        dependencies: { "@talaria/types": "workspace:*", "@talaria/health": "workspace:*" },
      }),
      "apps/daemon/src/ok.ts": `import { SystemHealthMonitor } from "@talaria/health";\nexport { SystemHealthMonitor };\n`,
    });

    const report = checkBoundaries(fixture);
    const healthViolations = report.violations.filter((v) => v.file.startsWith("packages/health/"));
    expect(healthViolations.some((v) => v.rule === "DAG_VIOLATION")).toBe(true);
    expect(healthViolations.some((v) => v.rule === "ZERO_IO_VIOLATION")).toBe(true);
    expect(healthViolations.some((v) => v.rule === "PRECISION_VIOLATION")).toBe(true);

    expect(report.violations.some((v) => v.file.startsWith("packages/core/") && v.rule === "DAG_VIOLATION")).toBe(true);
    expect(report.violations.some((v) => v.file.startsWith("packages/data-foundation/") && v.rule === "DAG_VIOLATION")).toBe(true);
    expect(report.violations.some((v) => v.file.startsWith("packages/gateway/") && v.rule === "DAG_VIOLATION")).toBe(true);
    expect(report.violations.some((v) => v.file.startsWith("apps/daemon/"))).toBe(false);
  });

  it("rejects root @talaria/data-foundation imports in apps/market-hub while allowing @talaria/data-foundation/feeds", () => {
    const fixture = createFixtureWorkspace({
      "apps/market-hub/package.json": JSON.stringify({
        name: "@talaria/market-hub",
        dependencies: {
          "@talaria/types": "workspace:*",
          "@talaria/health": "workspace:*",
          "@talaria/data-foundation": "workspace:*",
        },
      }),
      "apps/market-hub/src/ok.ts": `import { HUB_WS_PATH } from "@talaria/data-foundation/feeds";\nexport { HUB_WS_PATH };\n`,
      "apps/market-hub/src/bad.ts": `import { TalariaDataFoundation } from "@talaria/data-foundation";\nexport { TalariaDataFoundation };\n`,
    });

    const report = checkBoundaries(fixture);
    expect(report.violations.filter((v) => v.file.includes("apps/market-hub/src/ok.ts"))).toEqual([]);
    expect(report.violations.filter((v) => v.file.includes("apps/market-hub/package.json"))).toEqual([]);
    const badViolations = report.violations.filter((v) => v.file.includes("apps/market-hub/src/bad.ts"));
    expect(badViolations.some((v) => v.rule === "DAG_VIOLATION")).toBe(true);
  });
});
