#!/usr/bin/env node
/**
 * Static architecture & precision boundary gate for Talaria v2.
 * Enforces:
 *   1. Strict 6-module DAG import & package dependency rules (including desktop renderer/main split,
 *      market-hub subpath-only data-foundation imports, vela providers/* ban, and unclassified packages)
 *   2. Zero Node I/O, zero wall-clock calls (Date.now / performance.now / process.hrtime / zero-arg Date),
 *      and zero random APIs (Math.random / randomUUID) in L0 packages and plugins
 *   3. Zero raw floating-point literals, parseFloat(), Number() price coercions,
 *      or signed/unsigned new Decimal(<number>) in precision-critical packages
 *   4. Zero banned external packages (@luxalgo/vela-pinets, @luxalgo/vela) anywhere, including optionalDependencies
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NODE_BUILTIN_MODULES = new Set(builtinModules);

const MODULE_RULES = [
  {
    id: "types",
    pkgName: "@talaria/types",
    relPrefix: "packages/types",
    allowedInternal: new Set([]),
    zeroIo: true,
    noRawFloat: true,
  },
  {
    id: "classic-indicators",
    pkgName: "@talaria/classic-indicators",
    relPrefix: "packages/classic-indicators",
    allowedInternal: new Set([]),
    forbiddenExternal: new Set(["@luxalgo"]),
    forbidNodeBuiltins: true,
    zeroIo: true,
    // ADR-0011 bounded statistical exemption: pure single-symbol OHLCV formulas
    // execute in IEEE-754 `number` with 9-decimal comparison rounding.
    // Strict `noRawFloat: true` remains enforced on data-foundation, core, plugin-sdk, and plugins/.
    noRawFloat: false,
  },
  {
    id: "plugin-sdk",
    pkgName: "@talaria/plugin-sdk",
    relPrefix: "packages/plugin-sdk",
    allowedInternal: new Set(["@talaria/types"]),
    zeroIo: true,
    noRawFloat: true,
  },
  {
    id: "health",
    pkgName: "@talaria/health",
    relPrefix: "packages/health",
    allowedInternal: new Set(["@talaria/types"]),
    forbiddenExternal: new Set([
      "net",
      "node:net",
      "http",
      "node:http",
      "https",
      "node:https",
      "dgram",
      "node:dgram",
      "tls",
      "node:tls",
      "child_process",
      "node:child_process",
      "worker_threads",
      "node:worker_threads",
      "@duckdb/node-api",
      "@duckdb/node-bindings",
      "ccxt",
      "ws",
      "decimal.js",
      "@luxalgo/vela",
    ]),
    zeroIo: false,
    noNetwork: true,
    noRawFloat: true,
  },
  {
    id: "plugins",
    pkgPrefix: "@talaria/plugin-",
    relPrefix: "plugins/",
    allowedInternal: new Set(["@talaria/types", "@talaria/plugin-sdk"]),
    zeroIo: true,
    noRawFloat: true,
  },
  {
    id: "data-foundation",
    pkgName: "@talaria/data-foundation",
    relPrefix: "packages/data-foundation",
    allowedInternal: new Set(["@talaria/types"]),
    zeroIo: false,
    noRawFloat: true,
  },
  {
    id: "core",
    pkgName: "@talaria/core",
    relPrefix: "packages/core",
    allowedInternal: new Set(["@talaria/types", "@talaria/plugin-sdk", "@talaria/classic-indicators"]),
    zeroIo: false,
    noRawFloat: true,
  },
  {
    id: "research",
    pkgName: "@talaria/research",
    relPrefix: "packages/research",
    allowedInternal: new Set([
      "@talaria/types",
      "@talaria/plugin-sdk",
      "@talaria/classic-indicators",
      "@talaria/data-foundation",
      "@talaria/core",
    ]),
    zeroIo: false,
    noRawFloat: false,
  },
  {
    id: "gateway",
    pkgName: "@talaria/gateway",
    relPrefix: "packages/gateway",
    allowedInternal: new Set([
      "@talaria/types",
      "@talaria/data-foundation",
      "@talaria/core",
      "@talaria/research",
    ]),
    zeroIo: false,
    noRawFloat: false,
  },
  {
    id: "daemon",
    pkgName: "@talaria/daemon",
    relPrefix: "apps/daemon",
    allowedInternal: new Set([
      "@talaria/types",
      "@talaria/health",
      "@talaria/data-foundation",
      "@talaria/core",
      "@talaria/gateway",
      "@talaria/research",
    ]),
    zeroIo: false,
    noRawFloat: false,
  },
  {
    id: "market-hub",
    pkgName: "@talaria/market-hub",
    relPrefix: "apps/market-hub",
    allowedInternal: new Set([
      "@talaria/types",
      "@talaria/health",
      "@talaria/data-foundation",
    ]),
    allowedInternalSubpaths: new Map([
      ["@talaria/data-foundation", new Set(["@talaria/data-foundation/feeds"])],
    ]),
    forbiddenExternal: new Set([
      "@duckdb/node-api",
      "@duckdb/node-bindings",
    ]),
    zeroIo: false,
    noRawFloat: true,
  },
  {
    id: "vela-ui",
    pkgName: "@talaria/vela-ui",
    relPrefix: "packages/vela-ui",
    allowedInternal: new Set([]),
    zeroIo: false,
    noRawFloat: false,
  },
  {
    id: "vela",
    pkgName: "@talaria/vela",
    relPrefix: "packages/vela",
    allowedInternal: new Set(["@talaria/vela-ui", "@talaria/classic-indicators"]),
    forbiddenSpecifierPatterns: [/(?:^|\/)providers(?:\/|$)/],
    zeroIo: false,
    noRawFloat: false,
  },
  {
    id: "desktop-renderer",
    pkgName: "@talaria/desktop",
    relPrefix: "apps/desktop",
    filePrefixes: ["apps/desktop/src/renderer/", "apps/desktop/src/chart/"],
    allowedInternal: new Set([
      "@talaria/types",
      "@talaria/vela",
      "@talaria/vela-ui",
    ]),
    forbiddenExternal: new Set([
      "@duckdb",
      "ccxt",
      "ws",
      "@luxalgo/vela",
    ]),
    forbiddenRelativePrefixes: ["apps/desktop/src/electron/"],
    forbidNodeBuiltins: true,
    zeroIo: false,
    noRawFloat: false,
  },
  {
    id: "desktop-main",
    pkgName: "@talaria/desktop",
    relPrefix: "apps/desktop",
    allowedInternal: new Set([
      "@talaria/types",
      "@talaria/daemon",
      "@talaria/vela",
      "@talaria/vela-ui",
    ]),
    forbiddenExternal: new Set([
      "node:sqlite",
      "@duckdb",
      "ccxt",
      "@luxalgo/vela",
    ]),
    zeroIo: false,
    noRawFloat: false,
  },
];

const ZERO_IO_BANNED_MODULES = new Set([
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
  "net",
  "node:net",
  "http",
  "node:http",
  "https",
  "node:https",
  "node:sqlite",
  "child_process",
  "node:child_process",
  "dgram",
  "node:dgram",
  "tls",
  "node:tls",
  "worker_threads",
  "node:worker_threads",
  "@duckdb/node-api",
  "@duckdb/node-bindings",
  "ccxt",
  "ws",
]);

const GLOBAL_BANNED_PACKAGES = new Set(["@luxalgo/vela-pinets", "@luxalgo/vela"]);
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

function toPosix(p) {
  return p.split(path.sep).join("/");
}

function findModuleRule(relDir) {
  const norm = toPosix(relDir).replace(/\/+$/, "");
  for (const rule of MODULE_RULES) {
    if (rule.filePrefixes) continue;
    if (rule.relPrefix.endsWith("/")) {
      if (norm.startsWith(rule.relPrefix)) {
        return rule;
      }
    } else if (norm === rule.relPrefix || norm.startsWith(`${rule.relPrefix}/`)) {
      return rule;
    }
  }
  return null;
}

function findSourceFileRule(relFile, pkgRule) {
  const norm = toPosix(relFile);
  for (const rule of MODULE_RULES) {
    if (!rule.filePrefixes) continue;
    if (rule.filePrefixes.some((prefix) => norm.startsWith(prefix))) {
      return rule;
    }
  }
  return pkgRule;
}

function discoverPackages(workspaceRoot) {
  const dirs = [];
  const collectSingleLevel = (baseRel) => {
    const abs = path.join(workspaceRoot, baseRel);
    if (!existsSync(abs)) return;
    for (const entry of readdirSync(abs)) {
      if (entry === "node_modules") continue;
      const childAbs = path.join(abs, entry);
      if (statSync(childAbs).isDirectory() && existsSync(path.join(childAbs, "package.json"))) {
        dirs.push(toPosix(path.join(baseRel, entry)));
      }
    }
  };
  collectSingleLevel("packages");
  collectSingleLevel("apps");

  const pluginsAbs = path.join(workspaceRoot, "plugins");
  if (existsSync(pluginsAbs)) {
    for (const entry of readdirSync(pluginsAbs)) {
      if (entry === "node_modules") continue;
      const entryAbs = path.join(pluginsAbs, entry);
      if (!statSync(entryAbs).isDirectory()) continue;
      if (existsSync(path.join(entryAbs, "package.json"))) {
        dirs.push(toPosix(path.join("plugins", entry)));
        continue;
      }
      for (const pluginDir of readdirSync(entryAbs)) {
        if (pluginDir === "node_modules") continue;
        const pluginAbs = path.join(entryAbs, pluginDir);
        if (statSync(pluginAbs).isDirectory() && existsSync(path.join(pluginAbs, "package.json"))) {
          dirs.push(toPosix(path.join("plugins", entry, pluginDir)));
        }
      }
    }
  }
  return dirs.sort();
}

function collectSourceFiles(pkgAbsDir) {
  const srcAbs = path.join(pkgAbsDir, "src");
  if (!existsSync(srcAbs)) return [];
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const abs = path.join(dir, entry);
      const st = statSync(abs);
      if (st.isDirectory()) {
        if (entry === "node_modules" || entry === "dist") continue;
        walk(abs);
      } else if (SOURCE_EXTENSIONS.has(path.extname(entry))) {
        files.push(abs);
      }
    }
  };
  walk(srcAbs);
  return files.sort();
}

/**
 * Strips // and /* * / comments while preserving string literals and exact newline positions.
 */
function stripComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < n && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < n) {
        out += "  ";
        i += 2;
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < n) {
        const c = source[i];
        out += c;
        if (c === "\\" && i + 1 < n) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Masks string/template literal interiors and regex literals with spaces, preserving newlines.
 */
function maskStringsAndRegexes(commentStripped) {
  let out = "";
  let i = 0;
  const n = commentStripped.length;
  let lastNonSpace = "";

  const isRegexStartContext = (prev) =>
    prev === "" || "=(,[!&|?:;{}\n".includes(prev);

  while (i < n) {
    const ch = commentStripped[i];

    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < n) {
        const c = commentStripped[i];
        if (c === "\\" && i + 1 < n) {
          out += "  ";
          i += 2;
          continue;
        }
        if (c === quote) {
          out += quote;
          i += 1;
          break;
        }
        out += c === "\n" ? "\n" : " ";
        i += 1;
      }
      lastNonSpace = quote;
      continue;
    }

    if (ch === "/" && isRegexStartContext(lastNonSpace)) {
      out += "/";
      i += 1;
      let inClass = false;
      while (i < n) {
        const c = commentStripped[i];
        if (c === "\\" && i + 1 < n) {
          out += "  ";
          i += 2;
          continue;
        }
        if (c === "[") inClass = true;
        if (c === "]" && inClass) inClass = false;
        if (c === "/" && !inClass) {
          out += "/";
          i += 1;
          break;
        }
        if (c === "\n") {
          out += "\n";
          i += 1;
          break;
        }
        out += " ";
        i += 1;
      }
      lastNonSpace = "/";
      continue;
    }

    out += ch;
    if (!/\s/.test(ch)) {
      lastNonSpace = ch;
    }
    i += 1;
  }

  return out;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function extractModuleSpecifiers(commentStripped) {
  const results = [];
  const patterns = [
    /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']/gm,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gm,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/gm,
  ];
  for (const regex of patterns) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(commentStripped)) !== null) {
      const leading = match[0].match(/^[\s;]+/)?.[0].length ?? 0;
      results.push({
        specifier: match[1],
        line: lineNumberAt(commentStripped, match.index + leading),
      });
    }
  }
  return results;
}

function isBannedGlobalOrPrefix(specifier) {
  for (const banned of GLOBAL_BANNED_PACKAGES) {
    if (specifier === banned || specifier.startsWith(`${banned}/`)) {
      return banned;
    }
  }
  return null;
}

function normalizeInternalPackage(specifier) {
  if (!specifier.startsWith("@talaria/")) return null;
  const parts = specifier.split("/");
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
}

function checkSpecifierAgainstRule({
  specifier,
  line,
  relFile,
  workspaceRootAbs,
  pkgRootAbs,
  fileAbs,
  rule,
  violations,
}) {
  const bannedGlobal = isBannedGlobalOrPrefix(specifier);
  if (bannedGlobal) {
    violations.push({
      rule: "BANNED_PACKAGE",
      file: relFile,
      line,
      message: `Forbidden package '${bannedGlobal}' referenced via '${specifier}'`,
    });
  }

  const isNodeBuiltin =
    specifier.startsWith("node:") || NODE_BUILTIN_MODULES.has(specifier);

  if (
    rule.zeroIo &&
    (ZERO_IO_BANNED_MODULES.has(specifier) ||
      (rule.forbidNodeBuiltins && isNodeBuiltin))
  ) {
    violations.push({
      rule: "ZERO_IO_VIOLATION",
      file: relFile,
      line,
      message: `Zero-I/O module '${rule.id}' must not import '${specifier}'`,
    });
  } else if (rule.forbidNodeBuiltins && isNodeBuiltin) {
    violations.push({
      rule: "DAG_VIOLATION",
      file: relFile,
      line,
      message: `Module '${rule.id}' must not import Node built-in '${specifier}'`,
    });
  }

  if (rule.forbiddenExternal) {
    for (const forbidden of rule.forbiddenExternal) {
      if (specifier === forbidden || specifier.startsWith(`${forbidden}/`)) {
        violations.push({
          rule: "DAG_VIOLATION",
          file: relFile,
          line,
          message: `Module '${rule.id}' must not import '${specifier}'`,
        });
      }
    }
  }

  const resolvedAbs =
    fileAbs && specifier.startsWith(".")
      ? path.resolve(path.dirname(fileAbs), specifier)
      : null;

  if (rule.forbiddenSpecifierPatterns) {
    const resolvedRelToPkg =
      resolvedAbs !== null ? toPosix(path.relative(pkgRootAbs, resolvedAbs)) : null;
    for (const pattern of rule.forbiddenSpecifierPatterns) {
      if (pattern.test(specifier) || (resolvedRelToPkg !== null && pattern.test(resolvedRelToPkg))) {
        violations.push({
          rule: "DAG_VIOLATION",
          file: relFile,
          line,
          message: `Module '${rule.id}' must not import '${specifier}' (matches forbidden pattern ${pattern})`,
        });
      }
    }
  }

  const internalPkg = normalizeInternalPackage(specifier);
  if (fileAbs && internalPkg && rule.allowedInternalSubpaths?.has(internalPkg)) {
    const allowedSpecifiers = rule.allowedInternalSubpaths.get(internalPkg);
    if (!allowedSpecifiers.has(specifier)) {
      violations.push({
        rule: "DAG_VIOLATION",
        file: relFile,
        line,
        message: `Module '${rule.id}' may only import '${[...allowedSpecifiers].join("', '")}' from '${internalPkg}' (got '${specifier}')`,
      });
    }
  }

  if (internalPkg && !rule.allowedInternal.has(internalPkg)) {
    violations.push({
      rule: "DAG_VIOLATION",
      file: relFile,
      line,
      message: `Module '${rule.id}' is not allowed to depend on '${internalPkg}'`,
    });
  }

  if (resolvedAbs !== null) {
    const relativeToPkg = path.relative(pkgRootAbs, resolvedAbs);
    if (relativeToPkg.startsWith("..") || path.isAbsolute(relativeToPkg)) {
      violations.push({
        rule: "DAG_VIOLATION",
        file: relFile,
        line,
        message: `Relative import '${specifier}' escapes package boundary`,
      });
    }
    if (rule.forbiddenRelativePrefixes) {
      const relToWorkspace = toPosix(path.relative(workspaceRootAbs, resolvedAbs));
      for (const prefix of rule.forbiddenRelativePrefixes) {
        const barePrefix = prefix.replace(/\/+$/, "");
        if (relToWorkspace === barePrefix || relToWorkspace.startsWith(prefix)) {
          violations.push({
            rule: "DAG_VIOLATION",
            file: relFile,
            line,
            message: `Module '${rule.id}' must not import from '${prefix}' via '${specifier}'`,
          });
        }
      }
    }
  }
}

export function checkBoundaries(workspaceRoot) {
  const rootAbs = path.resolve(workspaceRoot);
  const violations = [];
  const packageDirs = discoverPackages(rootAbs);
  let checkedFiles = 0;

  for (const pkgRel of packageDirs) {
    const rule = findModuleRule(pkgRel);
    if (!rule) {
      violations.push({
        rule: "UNCLASSIFIED_PACKAGE",
        file: `${pkgRel}/package.json`,
        line: 1,
        message: `Workspace package '${pkgRel}' does not match any MODULE_RULES entry`,
      });
      continue;
    }

    const pkgAbs = path.join(rootAbs, pkgRel);
    const pkgJsonRel = `${pkgRel}/package.json`;
    const pkgJson = JSON.parse(readFileSync(path.join(pkgAbs, "package.json"), "utf8"));
    const allDeps = {
      ...(pkgJson.dependencies ?? {}),
      ...(pkgJson.devDependencies ?? {}),
      ...(pkgJson.peerDependencies ?? {}),
      ...(pkgJson.optionalDependencies ?? {}),
    };

    for (const depName of Object.keys(allDeps)) {
      checkSpecifierAgainstRule({
        specifier: depName,
        line: 1,
        relFile: pkgJsonRel,
        workspaceRootAbs: rootAbs,
        pkgRootAbs: pkgAbs,
        fileAbs: null,
        rule,
        violations,
      });
    }

    const sourceFiles = collectSourceFiles(pkgAbs);
    for (const fileAbs of sourceFiles) {
      checkedFiles += 1;
      const relFile = toPosix(path.relative(rootAbs, fileAbs));
      const fileRule = findSourceFileRule(relFile, rule);
      const raw = readFileSync(fileAbs, "utf8");
      const rawLines = raw.split(/\r?\n/);
      const commentStripped = stripComments(raw);
      const masked = maskStringsAndRegexes(commentStripped);
      const maskedLines = masked.split(/\r?\n/);

      for (const { specifier, line } of extractModuleSpecifiers(commentStripped)) {
        checkSpecifierAgainstRule({
          specifier,
          line,
          relFile,
          workspaceRootAbs: rootAbs,
          pkgRootAbs: pkgAbs,
          fileAbs,
          rule: fileRule,
          violations,
        });
      }

      if (fileRule.zeroIo) {
        maskedLines.forEach((lineText, idx) => {
          if (
            /\b(?:Date\.now|performance\.now|process\.hrtime(?:\.bigint)?)\s*\(/.test(lineText) ||
            /(?<![.\w$])(?:new\s+)?(?:(?:globalThis|window|self)\.)?Date\s*\(\s*\)(?!\s*\{)/.test(lineText)
          ) {
            violations.push({
              rule: "WALL_CLOCK_VIOLATION",
              file: relFile,
              line: idx + 1,
              message: `Zero-I/O module '${fileRule.id}' must not call non-deterministic wall-clock APIs`,
            });
          }
          if (/\b(?:Math\.random|randomUUID)\s*\(/.test(lineText)) {
            violations.push({
              rule: "NON_DETERMINISM_VIOLATION",
              file: relFile,
              line: idx + 1,
              message: `Zero-I/O module '${fileRule.id}' must not call non-deterministic random APIs (Math.random / randomUUID)`,
            });
          }
        });
      }

      if (fileRule.zeroIo || fileRule.noNetwork) {
        maskedLines.forEach((lineText, idx) => {
          if (
            /(?:(?<![.\w$])|\b(?:globalThis|window|self)\.)(?:fetch\s*\(|WebSocket\b|XMLHttpRequest\b|EventSource\b)|\bnavigator\s*\.\s*sendBeacon\b/.test(
              lineText,
            )
          ) {
            violations.push({
              rule: "ZERO_IO_VIOLATION",
              file: relFile,
              line: idx + 1,
              message: `Module '${fileRule.id}' must not use global network APIs`,
            });
          }
        });
      }

      if (fileRule.noRawFloat) {
        maskedLines.forEach((lineText, idx) => {
          const rawLine = rawLines[idx] ?? "";
          if (rawLine.includes("@talaria-allow-number:")) {
            return;
          }
          if (/\b(?:Number\.)?parseFloat\s*\(/.test(lineText)) {
            violations.push({
              rule: "PRECISION_VIOLATION",
              file: relFile,
              line: idx + 1,
              message: "Raw parseFloat() is banned in precision-critical modules; use assertDecimalStr",
            });
          }
          if (/(?<![.\w$])Number\s*\(/.test(lineText)) {
            violations.push({
              rule: "PRECISION_VIOLATION",
              file: relFile,
              line: idx + 1,
              message: "Raw Number() coercion is banned in precision-critical modules",
            });
          }
          if (/\bnew\s+Decimal\s*\(\s*[+-]?\s*\d/.test(lineText)) {
            violations.push({
              rule: "PRECISION_VIOLATION",
              file: relFile,
              line: idx + 1,
              message: "Pass DecimalStr string literals to new Decimal(...), never numeric literals",
            });
          }
          if (/(?<![\w.$])(?:\d+\.\d+|\d+[eE][+-]?\d+)\b/.test(lineText)) {
            violations.push({
              rule: "PRECISION_VIOLATION",
              file: relFile,
              line: idx + 1,
              message: "Raw floating-point literal is banned in precision-critical modules",
            });
          }
        });
      }
    }
  }

  return {
    checkedPackages: packageDirs.length,
    checkedFiles,
    violations,
  };
}

const isCliEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntry) {
  const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const report = checkBoundaries(workspaceRoot);
  if (report.violations.length > 0) {
    for (const v of report.violations) {
      process.stderr.write(`[${v.rule}] ${v.file}:${v.line} — ${v.message}\n`);
    }
    process.stderr.write(
      `Boundary check failed with ${report.violations.length} violation(s) across ${report.checkedFiles} file(s).\n`,
    );
    process.exitCode = 1;
  } else {
    process.stdout.write(
      `Boundary check passed: ${report.checkedPackages} package(s), ${report.checkedFiles} source file(s), 0 violations.\n`,
    );
  }
}
