import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { checkBoundaries } from "./check-boundaries.mjs";

const tempDirs = [];

function createFixtureWorkspace(files) {
  const root = mkdtempSync(path.join(tmpdir(), "talaria-boundary-selftest-"));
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
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("hardened static boundary gates", () => {
  it("forbids Math.random(), randomUUID(), and zero-arg Date()/new Date() in zeroIo modules", () => {
    const fixture = createFixtureWorkspace({
      "packages/types/package.json": JSON.stringify({ name: "@talaria/types" }),
      "packages/types/src/bad-random.ts": "export const r = Math.random();\n",
      "packages/classic-indicators/package.json": JSON.stringify({ name: "@talaria/classic-indicators" }),
      "packages/classic-indicators/src/bad-uuid.ts": "export const id = crypto.randomUUID();\n",
      "packages/plugin-sdk/package.json": JSON.stringify({ name: "@talaria/plugin-sdk" }),
      "packages/plugin-sdk/src/bad-date.ts": "export const d1 = new Date();\nexport const d2 = Date();\n",
      "plugins/signals/sample/package.json": JSON.stringify({ name: "@talaria/plugin-sample" }),
      "plugins/signals/sample/src/good-and-bad.ts": [
        "export const deterministic = new Date(0);",
        "export const bareUuid = randomUUID();",
        "export const hr = process.hrtime.bigint();",
        "export const globalDate = new globalThis.Date();",
        "export const ben = { Date() { return 1; } };",
      ].join("\n"),
    });

    const report = checkBoundaries(fixture);
    const byFile = (suffix) => report.violations.filter((v) => v.file.endsWith(suffix));

    assert.ok(byFile("packages/types/src/bad-random.ts").some((v) => v.rule === "NON_DETERMINISM_VIOLATION"));
    assert.ok(byFile("packages/classic-indicators/src/bad-uuid.ts").some((v) => v.rule === "NON_DETERMINISM_VIOLATION"));
    assert.equal(
      byFile("packages/plugin-sdk/src/bad-date.ts").filter((v) => v.rule === "WALL_CLOCK_VIOLATION").length,
      2,
    );
    const sampleViolations = byFile("plugins/signals/sample/src/good-and-bad.ts");
    assert.equal(sampleViolations.some((v) => v.line === 1), false);
    assert.ok(sampleViolations.some((v) => v.line === 2 && v.rule === "NON_DETERMINISM_VIOLATION"));
    assert.ok(sampleViolations.some((v) => v.line === 3 && v.rule === "WALL_CLOCK_VIOLATION"));
    assert.ok(sampleViolations.some((v) => v.line === 4 && v.rule === "WALL_CLOCK_VIOLATION"));
    assert.equal(sampleViolations.some((v) => v.line === 5), false);
  });

  it("catches signed numeric literals in new Decimal(...) while allowing strings", () => {
    const fixture = createFixtureWorkspace({
      "packages/core/package.json": JSON.stringify({ name: "@talaria/core" }),
      "packages/core/src/decimal.ts": [
        'import { Decimal } from "decimal.js";',
        "export const neg = new Decimal(-1);",
        "export const pos = new Decimal(+2);",
        "export const spaced = new Decimal( - 3 );",
        'export const ok = new Decimal("-1");',
      ].join("\n"),
    });

    const report = checkBoundaries(fixture);
    const lines = report.violations
      .filter((v) => v.rule === "PRECISION_VIOLATION")
      .map((v) => v.line);
    assert.ok(lines.includes(2));
    assert.ok(lines.includes(3));
    assert.ok(lines.includes(4));
    assert.equal(lines.includes(5), false);
  });

  it("splits apps/desktop into desktop-renderer and desktop-main", () => {
    const fixture = createFixtureWorkspace({
      "apps/desktop/package.json": JSON.stringify({
        name: "@talaria/desktop",
        dependencies: {
          "@talaria/daemon": "workspace:*",
          "@talaria/types": "workspace:*",
          "@talaria/vela": "workspace:*",
        },
      }),
      "apps/desktop/src/electron/main.ts": [
        'import { start } from "@talaria/daemon";',
        'import { readFileSync } from "node:fs";',
        "export { start, readFileSync };",
      ].join("\n"),
      "apps/desktop/src/renderer/bad.ts": [
        'import { start } from "@talaria/daemon";',
        'import fs from "node:fs";',
        'import path from "path";',
        'import { DuckDBInstance } from "@duckdb/node-api";',
        'import ccxt from "ccxt";',
        'import WebSocket from "ws";',
        'import { secret } from "../electron/main.js";',
        "export { start, fs, path, DuckDBInstance, ccxt, WebSocket, secret };",
      ].join("\n"),
      "apps/desktop/src/chart/bad.ts": [
        'import { start } from "@talaria/daemon";',
        'import { DatabaseSync } from "node:sqlite";',
        'import { x } from "@duckdb/node-bindings";',
        "export { start, DatabaseSync, x };",
      ].join("\n"),
    });

    const report = checkBoundaries(fixture);
    assert.deepEqual(
      report.violations.filter((v) => v.file === "apps/desktop/package.json"),
      [],
    );
    assert.deepEqual(
      report.violations.filter((v) => v.file === "apps/desktop/src/electron/main.ts"),
      [],
    );

    const rendererViolations = report.violations.filter(
      (v) => v.file === "apps/desktop/src/renderer/bad.ts" && v.rule === "DAG_VIOLATION",
    );
    for (const line of [1, 2, 3, 4, 5, 6, 7]) {
      assert.ok(
        rendererViolations.some((v) => v.line === line),
        `expected desktop-renderer DAG_VIOLATION on line ${line}`,
      );
    }

    const chartViolations = report.violations.filter(
      (v) => v.file === "apps/desktop/src/chart/bad.ts" && v.rule === "DAG_VIOLATION",
    );
    for (const line of [1, 2, 3]) {
      assert.ok(
        chartViolations.some((v) => v.line === line),
        `expected chart DAG_VIOLATION on line ${line}`,
      );
    }
  });

  it("bans @luxalgo/vela globally and scans optionalDependencies", () => {
    const fixture = createFixtureWorkspace({
      "packages/core/package.json": JSON.stringify({
        name: "@talaria/core",
        optionalDependencies: {
          "@luxalgo/vela": "^0.10.0",
        },
      }),
      "packages/core/src/bad.ts": [
        'import { Vela } from "@luxalgo/vela/workspace";',
        'import { ok } from "@talaria/vela";',
        "export { Vela, ok };",
      ].join("\n"),
      "packages/vela-ui/package.json": JSON.stringify({
        name: "@talaria/vela-ui",
        optionalDependencies: {
          "@luxalgo/vela-pinets": "^0.1.0",
        },
      }),
    });

    const report = checkBoundaries(fixture);
    assert.ok(
      report.violations.some(
        (v) => v.file === "packages/core/package.json" && v.rule === "BANNED_PACKAGE",
      ),
    );
    assert.ok(
      report.violations.some(
        (v) => v.file === "packages/core/src/bad.ts" && v.line === 1 && v.rule === "BANNED_PACKAGE",
      ),
    );
    assert.ok(
      report.violations.some(
        (v) => v.file === "packages/vela-ui/package.json" && v.rule === "BANNED_PACKAGE",
      ),
    );
  });

  it("forbids packages/vela from importing providers/* including relative imports", () => {
    const fixture = createFixtureWorkspace({
      "packages/vela/package.json": JSON.stringify({
        name: "@talaria/vela",
        dependencies: { "@talaria/vela-ui": "workspace:*" },
      }),
      "packages/vela/src/data/bad.ts": [
        'import { binance } from "./providers/binance.js";',
        'import { okx } from "@talaria/vela/providers/okx";',
        'import { reg } from "./ProviderRegistry.js";',
        "export { binance, okx, reg };",
      ].join("\n"),
      "packages/vela/src/data/providers/sub.ts": 'import { binance } from "./binance.js";\nexport { binance };\n',
    });

    const report = checkBoundaries(fixture);
    const badFile = report.violations.filter((v) => v.file === "packages/vela/src/data/bad.ts");
    assert.ok(badFile.some((v) => v.line === 1 && v.rule === "DAG_VIOLATION"));
    assert.ok(badFile.some((v) => v.line === 2 && v.rule === "DAG_VIOLATION"));
    assert.equal(badFile.some((v) => v.line === 3), false);
    assert.ok(
      report.violations.some(
        (v) => v.file === "packages/vela/src/data/providers/sub.ts" && v.rule === "DAG_VIOLATION",
      ),
    );
  });

  it("enforces @talaria/data-foundation/feeds subpath only in apps/market-hub", () => {
    const fixture = createFixtureWorkspace({
      "apps/market-hub/package.json": JSON.stringify({
        name: "@talaria/market-hub",
        dependencies: {
          "@talaria/data-foundation": "workspace:*",
        },
      }),
      "apps/market-hub/src/ok.ts": 'import { x } from "@talaria/data-foundation/feeds";\nexport { x };\n',
      "apps/market-hub/src/bad.ts": [
        'import { a } from "@talaria/data-foundation";',
        'import { b } from "@talaria/data-foundation/storage";',
        'import { c } from "@talaria/data-foundation/feeds/internal";',
        "export { a, b, c };",
      ].join("\n"),
    });

    const report = checkBoundaries(fixture);
    assert.deepEqual(
      report.violations.filter((v) => v.file === "apps/market-hub/package.json"),
      [],
    );
    assert.deepEqual(
      report.violations.filter((v) => v.file === "apps/market-hub/src/ok.ts"),
      [],
    );
    const badLines = report.violations
      .filter((v) => v.file === "apps/market-hub/src/bad.ts" && v.rule === "DAG_VIOLATION")
      .map((v) => v.line);
    assert.ok(badLines.includes(1));
    assert.ok(badLines.includes(2));
    assert.ok(badLines.includes(3));
  });

  it("fails loudly on unclassified workspace packages under packages/*, apps/*, or plugins/*", () => {
    const fixture = createFixtureWorkspace({
      "packages/rogue/package.json": JSON.stringify({ name: "@talaria/rogue" }),
      "apps/rogue-app/package.json": JSON.stringify({ name: "@talaria/rogue-app" }),
      "plugins/rogue-plugin/package.json": JSON.stringify({ name: "@talaria/plugin-rogue" }),
    });

    const report = checkBoundaries(fixture);
    assert.ok(
      report.violations.some(
        (v) => v.file === "packages/rogue/package.json" && v.rule === "UNCLASSIFIED_PACKAGE",
      ),
    );
    assert.ok(
      report.violations.some(
        (v) => v.file === "apps/rogue-app/package.json" && v.rule === "UNCLASSIFIED_PACKAGE",
      ),
    );
    assert.equal(
      report.violations.some((v) => v.file === "plugins/rogue-plugin/package.json"),
      false,
    );
  });

  it("still reports both BANNED_PACKAGE and DAG_VIOLATION for @luxalgo/vela in classic-indicators", () => {
    const fixture = createFixtureWorkspace({
      "packages/classic-indicators/package.json": JSON.stringify({
        name: "@talaria/classic-indicators",
      }),
      "packages/classic-indicators/src/bad.ts": 'import { Vela } from "@luxalgo/vela";\nexport { Vela };\n',
    });

    const report = checkBoundaries(fixture);
    const rules = report.violations.map((v) => v.rule);
    assert.ok(rules.includes("BANNED_PACKAGE"));
    assert.ok(rules.includes("DAG_VIOLATION"));
  });

  it("catches multiline wall-clock, random, and Decimal constructor calls while ignoring comments and strings", () => {
    const fixture = createFixtureWorkspace({
      "packages/types/package.json": JSON.stringify({ name: "@talaria/types" }),
      "packages/types/src/multiline-bad.ts": [
        "export const r = Math.random",
        "();",
        "export const d = new Date",
        "();",
        "export const now = Date",
        ".now();",
        "export const perf = performance",
        ".now();",
        "export const bytes = crypto",
        ".randomBytes(8);",
        "export const arr = crypto",
        ".getRandomValues(new Uint8Array(4));",
        "export const g = globalThis",
        ".Date();",
        "export const f = globalThis",
        ".fetch('https://example.com');",
        "export const tpl = `val=${Math",
        ".random()}`;",
      ].join("\n"),
      "packages/types/src/safe-text.ts": [
        "// Math.random()",
        "/* new Date\n() */",
        'export const s1 = "Math.random()";',
        "export const s2 = 'Date\\n.now()';",
        "export const s3 = `new Date",
        "()`;",
        "export const s4 = `crypto",
        ".randomUUID()`;",
        "export const re = /Math\\.random\\(\\)/;",
        "export const okMethod = obj",
        ".Date();",
      ].join("\n"),
      "packages/core/package.json": JSON.stringify({ name: "@talaria/core" }),
      "packages/core/src/multiline-decimal.ts": [
        'import { Decimal } from "decimal.js";',
        "const FinDecimal = Decimal.clone({});",
        "export const bad1 = new Decimal",
        "(-1);",
        "export const bad2 = new FinDecimal",
        "( +2 );",
        "export const badNum = Number",
        '("1");',
        "export const badParse = Number",
        '.parseFloat("1");',
        "// new Decimal\n(-1)",
        'export const commentStr = "new Decimal\\n(-1)";',
        "export const tplStr = `new FinDecimal",
        "(-1)`;",
        'export const ok = new Decimal\n("-1");',
        "export const okAllowed = new Decimal",
        "(-1); // @talaria-allow-number: explicit selftest",
      ].join("\n"),
    });

    const report = checkBoundaries(fixture);
    const badTypes = report.violations.filter((v) => v.file === "packages/types/src/multiline-bad.ts");
    assert.ok(badTypes.some((v) => v.line === 1 && v.rule === "NON_DETERMINISM_VIOLATION"));
    assert.ok(badTypes.some((v) => v.line === 3 && v.rule === "WALL_CLOCK_VIOLATION"));
    assert.ok(badTypes.some((v) => v.line === 5 && v.rule === "WALL_CLOCK_VIOLATION"));
    assert.ok(badTypes.some((v) => v.line === 7 && v.rule === "WALL_CLOCK_VIOLATION"));
    assert.ok(badTypes.some((v) => v.line === 9 && v.rule === "NON_DETERMINISM_VIOLATION"));
    assert.ok(badTypes.some((v) => v.line === 11 && v.rule === "NON_DETERMINISM_VIOLATION"));
    assert.ok(badTypes.some((v) => v.line === 13 && v.rule === "WALL_CLOCK_VIOLATION"));
    assert.ok(badTypes.some((v) => v.line === 15 && v.rule === "ZERO_IO_VIOLATION"));
    assert.ok(badTypes.some((v) => v.line === 17 && v.rule === "NON_DETERMINISM_VIOLATION"));

    assert.deepEqual(
      report.violations.filter((v) => v.file === "packages/types/src/safe-text.ts"),
      [],
    );

    const badCore = report.violations.filter(
      (v) => v.file === "packages/core/src/multiline-decimal.ts" && v.rule === "PRECISION_VIOLATION",
    );
    assert.ok(badCore.some((v) => v.line === 3));
    assert.ok(badCore.some((v) => v.line === 5));
    assert.ok(badCore.some((v) => v.line === 7));
    assert.ok(badCore.some((v) => v.line === 9));
    // Comment/string/template/string-arg/allowed occurrences must not be flagged.
    for (const safeLine of [11, 12, 13, 14, 15, 16, 17, 18]) {
      assert.equal(
        badCore.some((v) => v.line === safeLine),
        false,
        `expected no PRECISION_VIOLATION on line ${safeLine}`,
      );
    }
  });
});
