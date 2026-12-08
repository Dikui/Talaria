import { stripTypeScriptTypes } from "node:module";
import vm from "node:vm";
import { Decimal } from "decimal.js";
import * as TalariaTypes from "@talaria/types";
import {
  CHART_OVERLAY_KINDS,
  ChartOverlayGeometrySchema,
  PLUGIN_KINDS,
  PLUGIN_SIGNAL_DIRECTIONS,
  TIMEFRAMES,
  assertDecimalStr,
  cmpDec,
  type BarRecord,
  type DecimalStr,
  type DerivativeRecord,
  type Instrument,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
  type PluginManifestDescriptor,
  type PluginValidationDiagnostic,
  type PluginValidationReport,
  type PointInTimeView,
  type Timeframe,
} from "@talaria/types";
import * as TalariaPluginSdk from "@talaria/plugin-sdk";
import {
  computeBarCloseTs,
  createPluginReadonlyContext,
  type ParamFieldSpec,
  type PluginComputedResult,
  type PluginDataRequirements,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

const ALLOWED_PLUGIN_IMPORTS = new Set<string>([
  "@talaria/types",
  "@talaria/plugin-sdk",
  "decimal.js",
]);

const BANNED_PLUGIN_IMPORTS = new Set<string>([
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
  "http2",
  "node:http2",
  "child_process",
  "node:child_process",
  "worker_threads",
  "node:worker_threads",
  "cluster",
  "node:cluster",
  "dgram",
  "node:dgram",
  "tls",
  "node:tls",
  "dns",
  "node:dns",
  "os",
  "node:os",
  "process",
  "node:process",
  "node:sqlite",
  "sqlite",
  "sqlite3",
  "better-sqlite3",
  "@duckdb/node-api",
  "@duckdb/node-bindings",
  "duckdb",
  "ccxt",
  "ws",
  "@talaria/core",
  "@talaria/data-foundation",
  "@talaria/gateway",
  "@talaria/research",
  "@luxalgo/vela-pinets",
]);

const RESERVED_PLUGIN_ID_PREFIXES = ["talaria.", "market-data."] as const;
const VALID_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,95}$/;
const DEFAULT_SAMPLE_TIMEOUT_MS = 1500;
const SAMPLE_BAR_COUNT = 60;
const PREFIX_BAR_COUNT = 40;
const ONE_MINUTE_MS = 60_000;
const SAMPLE_BASE_TS = 1_700_000_000_000;

const PRICE_QTY_IDENT_PATTERN =
  "(?:open|high|low|close|volume|takerBuyVolume|quoteVolume|price|qty|quantity|amount|notional|bestBid|bestAsk|bidWallPrice|askWallPrice|markPrice|indexPrice|entryPrice|stopPrice|targetPrice)";

const UNARY_PLUS_PRICE_QTY_RE = new RegExp(
  `(?<![\\w$+\\-])\\+\\s*(?:[a-zA-Z_$][\\w$]*\\.)?${PRICE_QTY_IDENT_PATTERN}\\b`,
);
const BINARY_OP_LEFT_PRICE_QTY_RE = new RegExp(
  `\\b(?:[a-zA-Z_$][\\w$]*\\.)?${PRICE_QTY_IDENT_PATTERN}\\s*(?:\\*\\*|[\\-*/%]=?|\\+=|\\+\\s*(?!["'\`]))`,
);
const BINARY_OP_RIGHT_PRICE_QTY_RE = new RegExp(
  `(?:\\*\\*|[\\-*/%]|(?<!["'\`]\\s*)\\+)\\s*(?:[a-zA-Z_$][\\w$]*\\.)?${PRICE_QTY_IDENT_PATTERN}\\b`,
);
const NUMBER_ANNOTATION_PRICE_QTY_RE = new RegExp(
  `\\b${PRICE_QTY_IDENT_PATTERN}\\s*\\??\\s*:\\s*number\\b`,
);

export interface ValidateUserPluginOptions {
  readonly timeoutMs?: number;
  readonly builtinPluginIds?: ReadonlySet<string>;
}

export interface LoadedUserPluginModule {
  readonly plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>;
  readonly sandboxContext: vm.Context;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { readonly message: unknown }).message);
  }
  return String(error);
}

function extractLineFromError(error: unknown): { readonly line?: number; readonly column?: number } {
  const msg = getErrorMessage(error);
  const tsSyntaxMatch = /:(\d+)(?::(\d+))?\b/.exec(msg);
  if (tsSyntaxMatch) {
    const line = Number.parseInt(tsSyntaxMatch[1]!, 10);
    const column = tsSyntaxMatch[2] ? Number.parseInt(tsSyntaxMatch[2], 10) : undefined;
    if (Number.isInteger(line) && line > 0) {
      return column && Number.isInteger(column) && column > 0 ? { line, column } : { line };
    }
  }
  if (typeof error === "object" && error !== null && "stack" in error) {
    const stack = String((error as { readonly stack: unknown }).stack);
    const vmMatch = /user-plugin\.ts:(\d+)(?::(\d+))?/.exec(stack);
    if (vmMatch) {
      const line = Number.parseInt(vmMatch[1]!, 10);
      const column = vmMatch[2] ? Number.parseInt(vmMatch[2], 10) : undefined;
      if (Number.isInteger(line) && line > 0) {
        return column && Number.isInteger(column) && column > 0 ? { line, column } : { line };
      }
    }
  }
  return {};
}

function stripComments(source: string): string {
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

function maskStringsAndRegexes(commentStripped: string): string {
  let out = "";
  let i = 0;
  const n = commentStripped.length;
  let lastNonSpace = "";
  const isRegexStart = (prev: string): boolean => prev === "" || "=(,[!&|?:;{}\n".includes(prev);

  while (i < n) {
    const ch = commentStripped[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < n) {
        const c = commentStripped[i]!;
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

    if (ch === "/" && isRegexStart(lastNonSpace)) {
      out += "/";
      i += 1;
      let inClass = false;
      while (i < n) {
        const c = commentStripped[i]!;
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

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

interface ExtractedSpecifier {
  readonly specifier: string;
  readonly line: number;
}

function extractModuleSpecifiers(commentStripped: string): ExtractedSpecifier[] {
  const results: ExtractedSpecifier[] = [];
  const patterns = [
    /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']/gm,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gm,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/gm,
    /\bgetBuiltinModule\s*\(\s*["']([^"']+)["']\s*\)/gm,
  ];
  for (const regex of patterns) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(commentStripped)) !== null) {
      results.push({
        specifier: match[1]!,
        line: lineNumberAt(commentStripped, match.index),
      });
    }
  }
  return results;
}

function isBannedModuleSpecifier(specifier: string): boolean {
  if (BANNED_PLUGIN_IMPORTS.has(specifier)) {
    return true;
  }
  if (specifier.startsWith("node:")) {
    return true;
  }
  for (const banned of BANNED_PLUGIN_IMPORTS) {
    if (specifier.startsWith(`${banned}/`)) {
      return true;
    }
  }
  return false;
}

export function runStaticPurityChecks(source: string): PluginValidationDiagnostic[] {
  const diagnostics: PluginValidationDiagnostic[] = [];
  const rawLines = source.split(/\r?\n/);
  const commentStripped = stripComments(source);
  const commentStrippedLines = commentStripped.split(/\r?\n/);
  const masked = maskStringsAndRegexes(commentStripped);
  const maskedLines = masked.split(/\r?\n/);

  for (const { specifier, line } of extractModuleSpecifiers(commentStripped)) {
    if (!ALLOWED_PLUGIN_IMPORTS.has(specifier)) {
      const reason = isBannedModuleSpecifier(specifier)
        ? `Forbidden I/O, network, process, or database import '${specifier}'`
        : `Disallowed module import '${specifier}'; only @talaria/types, @talaria/plugin-sdk, and decimal.js are permitted`;
      diagnostics.push({
        gate: "schema_and_purity",
        code: "FORBIDDEN_IMPORT",
        line,
        message: reason,
      });
    }
  }

  maskedLines.forEach((lineText, idx) => {
    const line = idx + 1;
    const rawCommentStripped = commentStrippedLines[idx] ?? "";
    const rawLine = rawLines[idx] ?? "";

    if (
      /\b(?:Date\.now|performance\.now|process\.hrtime)\s*\(/.test(lineText) ||
      /\bnew\s+Date\s*\(\s*\)/.test(lineText)
    ) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "FORBIDDEN_WALL_CLOCK",
        line,
        message: "Non-deterministic wall-clock calls (Date.now, performance.now, process.hrtime, new Date()) are forbidden in plugins",
      });
    }

    if (/\b(?:Math\.random|crypto\.randomUUID)\s*\(/.test(lineText)) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "NON_DETERMINISTIC_API",
        line,
        message: "Non-deterministic random APIs are forbidden in plugins",
      });
    }

    if (
      /(?:(?<![.\w$])|\b(?:globalThis|window|self)\.)(?:fetch\s*\(|WebSocket\b|XMLHttpRequest\b|EventSource\b|localStorage\b|sessionStorage\b|indexedDB\b)|\bnavigator\s*\.\s*sendBeacon\b/.test(
        lineText,
      )
    ) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "FORBIDDEN_NETWORK_OR_IO",
        line,
        message: "Global network or browser storage APIs (fetch, WebSocket, XMLHttpRequest, storage) are forbidden in plugins",
      });
    }

    if (
      /\b(?:process\s*\.\s*(?:env|exit|kill|stdout|stderr|stdin|cwd|chdir|binding|dlopen|getBuiltinModule)|eval\s*\(|new\s+Function\s*\()/.test(
        lineText,
      ) ||
      /\b(?:globalThis|window|self|Date)\s*\[\s*["'`](?:fetch|now|process|require|eval|Function)["'`]\s*\]/.test(
        rawCommentStripped,
      )
    ) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "FORBIDDEN_RUNTIME_API",
        line,
        message: "Dynamic code execution or process access is forbidden in plugins",
      });
    }

    if (/\b(?:Number\.)?parseFloat\s*\(/.test(lineText)) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "BARE_FLOAT_ARITHMETIC",
        line,
        message: "Bare parseFloat() is forbidden for price/quantity arithmetic; use Decimal or assertDecimalStr",
      });
    }
    if (/(?<![.\w$])Number\s*\(/.test(lineText)) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "BARE_FLOAT_ARITHMETIC",
        line,
        message: "Bare Number() coercion is forbidden for price/quantity arithmetic; use Decimal or assertDecimalStr",
      });
    }
    if (/\bnew\s+(?:Fin)?Decimal\s*\(\s*\d/.test(lineText)) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "BARE_FLOAT_ARITHMETIC",
        line,
        message: "Pass string DecimalStr literals to new Decimal(...), never numeric literals",
      });
    }
    if (/(?<![\w.$])(?:\d+\.\d+|\d+[eE][+-]?\d+)\b/.test(lineText)) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "BARE_FLOAT_ARITHMETIC",
        line,
        message: "Bare floating-point numeric literal is forbidden; use string DecimalStr with Decimal",
      });
    }

    if (
      UNARY_PLUS_PRICE_QTY_RE.test(lineText) ||
      BINARY_OP_LEFT_PRICE_QTY_RE.test(lineText) ||
      BINARY_OP_RIGHT_PRICE_QTY_RE.test(lineText) ||
      NUMBER_ANNOTATION_PRICE_QTY_RE.test(rawLine)
    ) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "BARE_FLOAT_ARITHMETIC",
        line,
        message: "Bare number price/quantity arithmetic or number typing is forbidden; use Decimal / DecimalStr helpers",
      });
    }
  });

  return diagnostics;
}

function rewriteEsmImportsAndExports(strippedJs: string): string {
  const lines = strippedJs.split(/\r?\n/);
  const outLines: string[] = [];
  const exportedBindings: string[] = [];
  let importCounter = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const trimmed = line.trim();

    if (/^import\s*["']([^"']+)["']\s*;?$/.test(trimmed)) {
      const m = /^import\s*["']([^"']+)["']\s*;?$/.exec(trimmed)!;
      outLines.push(`__require(${JSON.stringify(m[1])});`);
      continue;
    }

    // Collect potentially multi-line import statement
    if (/^import(?:\s+[\s\S]*)?$/.test(trimmed) && !trimmed.startsWith("import(")) {
      let combined = line;
      while (!/\bfrom\s*["'][^"']+["']\s*;?\s*$/.test(combined) && idx + 1 < lines.length) {
        idx += 1;
        combined += `\n${lines[idx]!}`;
      }
      const singleLine = combined.replace(/\r?\n/g, " ");
      const starMatch = /^import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["']\s*;?\s*$/.exec(
        singleLine.trim(),
      );
      if (starMatch) {
        outLines.push(`const ${starMatch[1]} = __require(${JSON.stringify(starMatch[2])});`);
        continue;
      }

      const defaultAndNamedMatch =
        /^import\s+([A-Za-z_$][\w$]*)\s*,\s*\{([\s\S]*)\}\s+from\s+["']([^"']+)["']\s*;?\s*$/.exec(
          singleLine.trim(),
        );
      if (defaultAndNamedMatch) {
        const tmp = `__imp${importCounter++}`;
        const named = defaultAndNamedMatch[2]!.replace(/\bas\b/g, ":");
        outLines.push(
          `const ${tmp} = __require(${JSON.stringify(defaultAndNamedMatch[3])}); const ${defaultAndNamedMatch[1]} = ${tmp}.default ?? ${tmp}; const {${named}} = ${tmp};`,
        );
        continue;
      }

      const namedMatch = /^import\s*\{([\s\S]*)\}\s+from\s+["']([^"']+)["']\s*;?\s*$/.exec(
        singleLine.trim(),
      );
      if (namedMatch) {
        const named = namedMatch[1]!.replace(/\bas\b/g, ":");
        outLines.push(`const {${named}} = __require(${JSON.stringify(namedMatch[2])});`);
        continue;
      }

      const defaultMatch = /^import\s+([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["']\s*;?\s*$/.exec(
        singleLine.trim(),
      );
      if (defaultMatch) {
        const tmp = `__imp${importCounter++}`;
        outLines.push(
          `const ${tmp} = __require(${JSON.stringify(defaultMatch[2])}); const ${defaultMatch[1]} = ${tmp}.default ?? ${tmp};`,
        );
        continue;
      }
    }

    const exportDefaultMatch = /^(\s*)export\s+default\s+([\s\S]*)$/.exec(line);
    if (exportDefaultMatch) {
      outLines.push(`${exportDefaultMatch[1]}exports.default = ${exportDefaultMatch[2]}`);
      continue;
    }

    const exportVarMatch = /^(\s*)export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)\b([\s\S]*)$/.exec(
      line,
    );
    if (exportVarMatch) {
      exportedBindings.push(exportVarMatch[3]!);
      outLines.push(`${exportVarMatch[1]}${exportVarMatch[2]} ${exportVarMatch[3]}${exportVarMatch[4]}`);
      continue;
    }

    const exportFnMatch = /^(\s*)export\s+(async\s+)?function\s+([A-Za-z_$][\w$]*)\b([\s\S]*)$/.exec(
      line,
    );
    if (exportFnMatch) {
      exportedBindings.push(exportFnMatch[3]!);
      outLines.push(
        `${exportFnMatch[1]}${exportFnMatch[2] ?? ""}function ${exportFnMatch[3]}${exportFnMatch[4]}`,
      );
      continue;
    }

    const exportClassMatch = /^(\s*)export\s+class\s+([A-Za-z_$][\w$]*)\b([\s\S]*)$/.exec(line);
    if (exportClassMatch) {
      exportedBindings.push(exportClassMatch[2]!);
      outLines.push(`${exportClassMatch[1]}class ${exportClassMatch[2]}${exportClassMatch[3]}`);
      continue;
    }

    const exportNamedFromMatch =
      /^\s*export\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']\s*;?\s*$/.exec(line);
    if (exportNamedFromMatch) {
      const tmp = `__exp${importCounter++}`;
      const items = exportNamedFromMatch[1]!
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const assigns = items.map((item) => {
        const parts = item.split(/\s+as\s+/);
        const src = parts[0]!.trim();
        const dst = (parts[1] ?? parts[0]!).trim();
        return `exports.${dst} = ${tmp}.${src};`;
      });
      outLines.push(
        `const ${tmp} = __require(${JSON.stringify(exportNamedFromMatch[2])}); ${assigns.join(" ")}`,
      );
      continue;
    }

    const exportNamedMatch = /^\s*export\s*\{([^}]*)\}\s*;?\s*$/.exec(line);
    if (exportNamedMatch) {
      const items = exportNamedMatch[1]!
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const assigns = items.map((item) => {
        const parts = item.split(/\s+as\s+/);
        const src = parts[0]!.trim();
        const dst = (parts[1] ?? parts[0]!).trim();
        return `exports.${dst} = ${src};`;
      });
      outLines.push(assigns.join(" "));
      continue;
    }

    outLines.push(line);
  }

  for (const name of exportedBindings) {
    outLines.push(`if (typeof ${name} !== "undefined") exports.${name} = ${name};`);
  }

  return outLines.join("\n");
}

function createSandboxRequire(): (specifier: string) => unknown {
  const DecimalModule = {
    Decimal,
    default: Decimal,
  };
  return (specifier: string): unknown => {
    switch (specifier) {
      case "@talaria/types":
        return TalariaTypes;
      case "@talaria/plugin-sdk":
        return TalariaPluginSdk;
      case "decimal.js":
        return DecimalModule;
      default:
        throw new Error(`Module '${specifier}' is not allowed inside isolated Talaria plugins`);
    }
  };
}

function createRestrictedDateConstructor(): DateConstructor {
  const RealDate = Date;
  const RestrictedDate = function RestrictedDate(
    ...args: unknown[]
  ): Date | string {
    if (args.length === 0) {
      if (new.target) {
        throw new Error("Non-deterministic new Date() without arguments is forbidden in plugins");
      }
      throw new Error("Non-deterministic Date() without arguments is forbidden in plugins");
    }
    const ts = args[0] as number | string | Date;
    if (new.target) {
      return new RealDate(ts);
    }
    return new RealDate(ts).toString();
  } as unknown as DateConstructor;

  Object.defineProperties(RestrictedDate, {
    now: {
      value: () => {
        throw new Error("Non-deterministic Date.now() is forbidden in plugins");
      },
      enumerable: false,
      configurable: false,
    },
    UTC: { value: RealDate.UTC.bind(RealDate), enumerable: false },
    parse: { value: RealDate.parse.bind(RealDate), enumerable: false },
    prototype: { value: RealDate.prototype, writable: false },
  });
  return RestrictedDate;
}

function extractPluginFromExports(
  mod: Record<string, unknown>,
): TalariaPlugin<Record<string, unknown>, PluginComputedResult> | null {
  const candidateOrder: unknown[] = [mod.default, mod.plugin, ...Object.values(mod)];
  for (const candidate of candidateOrder) {
    if (
      isPlainObject(candidate) &&
      typeof candidate.compute === "function" &&
      isPlainObject(candidate.manifest)
    ) {
      return candidate as unknown as TalariaPlugin<Record<string, unknown>, PluginComputedResult>;
    }
  }
  return null;
}

export function loadPluginFromTypeScriptSource(
  source: string,
  timeoutMs = DEFAULT_SAMPLE_TIMEOUT_MS,
): LoadedUserPluginModule {
  const stripped = stripTypeScriptTypes(source, { mode: "strip" });
  const cjsCode = rewriteEsmImportsAndExports(stripped);
  const exportsObj: Record<string, unknown> = {};
  const moduleObj = { exports: exportsObj };

  const sandbox: Record<string, unknown> = {
    exports: exportsObj,
    module: moduleObj,
    __require: createSandboxRequire(),
    Date: createRestrictedDateConstructor(),
    console: {
      log: () => {},
      warn: () => {},
      error: () => {},
      info: () => {},
      debug: () => {},
    },
  };
  const sandboxContext = vm.createContext(sandbox);
  const wrapped = `(function(exports, module, __require) {\n${cjsCode}\n})(exports, module, __require);`;
  const script = new vm.Script(wrapped, { filename: "user-plugin.ts" });
  script.runInContext(sandboxContext, { timeout: timeoutMs });

  const resolvedExports = isPlainObject(moduleObj.exports)
    ? moduleObj.exports
    : exportsObj;
  const plugin = extractPluginFromExports(resolvedExports);
  if (!plugin) {
    throw new TypeError(
      "Module must export a TalariaPlugin object (default export, named 'plugin', or exported plugin object) with manifest and compute()",
    );
  }
  return { plugin, sandboxContext };
}

function validateParamSchema(
  paramsSchema: Record<string, unknown>,
  diagnostics: PluginValidationDiagnostic[],
): void {
  for (const [key, rawSpec] of Object.entries(paramsSchema)) {
    if (!key.trim() || !isPlainObject(rawSpec)) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "INVALID_PARAMS_SCHEMA",
        message: `paramsSchema.${key} must be a non-empty parameter specification object`,
      });
      continue;
    }
    const spec = rawSpec as Partial<ParamFieldSpec>;
    if (typeof spec.label !== "string" || spec.label.trim().length === 0) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "INVALID_PARAMS_SCHEMA",
        message: `paramsSchema.${key}.label must be a non-empty string`,
      });
    }
    switch (spec.type) {
      case "integer":
        if (typeof spec.defaultValue !== "number" || !Number.isInteger(spec.defaultValue)) {
          diagnostics.push({
            gate: "schema_and_purity",
            code: "INVALID_PARAMS_SCHEMA",
            message: `paramsSchema.${key}.defaultValue must be an integer`,
          });
        }
        break;
      case "decimal":
        try {
          assertDecimalStr(spec.defaultValue);
        } catch {
          diagnostics.push({
            gate: "schema_and_purity",
            code: "INVALID_PARAMS_SCHEMA",
            message: `paramsSchema.${key}.defaultValue must be a valid DecimalStr string`,
          });
        }
        break;
      case "boolean":
        if (typeof spec.defaultValue !== "boolean") {
          diagnostics.push({
            gate: "schema_and_purity",
            code: "INVALID_PARAMS_SCHEMA",
            message: `paramsSchema.${key}.defaultValue must be a boolean`,
          });
        }
        break;
      case "string":
        if (typeof spec.defaultValue !== "string") {
          diagnostics.push({
            gate: "schema_and_purity",
            code: "INVALID_PARAMS_SCHEMA",
            message: `paramsSchema.${key}.defaultValue must be a string`,
          });
        }
        break;
      case "enum":
        if (
          !Array.isArray(spec.options) ||
          spec.options.length === 0 ||
          !spec.options.every((opt) => typeof opt === "string") ||
          typeof spec.defaultValue !== "string" ||
          !spec.options.includes(spec.defaultValue)
        ) {
          diagnostics.push({
            gate: "schema_and_purity",
            code: "INVALID_PARAMS_SCHEMA",
            message: `paramsSchema.${key} enum must declare string options including defaultValue`,
          });
        }
        break;
      default:
        diagnostics.push({
          gate: "schema_and_purity",
          code: "INVALID_PARAMS_SCHEMA",
          message: `paramsSchema.${key}.type '${String((rawSpec as { type?: unknown }).type)}' is unsupported`,
        });
    }
  }
}

function validateManifestSchema(
  plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>,
  builtinPluginIds?: ReadonlySet<string>,
): { readonly diagnostics: PluginValidationDiagnostic[]; readonly manifest?: PluginManifestDescriptor } {
  const diagnostics: PluginValidationDiagnostic[] = [];
  const manifest = plugin.manifest as unknown;

  if (!isPlainObject(manifest)) {
    diagnostics.push({
      gate: "schema_and_purity",
      code: "INVALID_MANIFEST",
      message: "Plugin manifest must be an object",
    });
    return { diagnostics };
  }

  if (typeof manifest.id !== "string" || !VALID_PLUGIN_ID_RE.test(manifest.id)) {
    diagnostics.push({
      gate: "schema_and_purity",
      code: "INVALID_PLUGIN_ID",
      message: "manifest.id must match /^[a-z0-9][a-z0-9._-]{1,95}$/",
    });
  } else {
    for (const prefix of RESERVED_PLUGIN_ID_PREFIXES) {
      if (manifest.id.startsWith(prefix)) {
        diagnostics.push({
          gate: "schema_and_purity",
          code: "RESERVED_PLUGIN_ID",
          message: `manifest.id '${manifest.id}' uses reserved prefix '${prefix}'`,
        });
      }
    }
    if (builtinPluginIds?.has(manifest.id)) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "BUILTIN_PLUGIN_COLLISION",
        message: `manifest.id '${manifest.id}' collides with a built-in core plugin`,
      });
    }
  }

  if (typeof manifest.version !== "string" || manifest.version.trim().length === 0) {
    diagnostics.push({
      gate: "schema_and_purity",
      code: "INVALID_MANIFEST",
      message: "manifest.version must be a non-empty string",
    });
  }

  if (
    typeof manifest.kind !== "string" ||
    !(PLUGIN_KINDS as readonly string[]).includes(manifest.kind)
  ) {
    diagnostics.push({
      gate: "schema_and_purity",
      code: "INVALID_PLUGIN_KIND",
      message: `manifest.kind must be one of [${PLUGIN_KINDS.join(", ")}]`,
    });
  }

  if (typeof manifest.displayName !== "string" || manifest.displayName.trim().length === 0) {
    diagnostics.push({
      gate: "schema_and_purity",
      code: "INVALID_MANIFEST",
      message: "manifest.displayName must be a non-empty string",
    });
  }

  if (!isPlainObject(manifest.paramsSchema)) {
    diagnostics.push({
      gate: "schema_and_purity",
      code: "INVALID_PARAMS_SCHEMA",
      message: "manifest.paramsSchema must be an object",
    });
  } else {
    validateParamSchema(manifest.paramsSchema, diagnostics);
  }

  if (manifest.seriesSchema !== undefined) {
    if (!isPlainObject(manifest.seriesSchema)) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "INVALID_SERIES_SCHEMA",
        message: "manifest.seriesSchema must be an object",
      });
    } else {
      for (const [seriesKey, rawMeta] of Object.entries(manifest.seriesSchema)) {
        if (!isPlainObject(rawMeta)) {
          diagnostics.push({
            gate: "schema_and_purity",
            code: "INVALID_SERIES_SCHEMA",
            message: `manifest.seriesSchema.${seriesKey} must be an object`,
          });
          continue;
        }
        if (typeof rawMeta.label !== "string" || rawMeta.label.trim().length === 0) {
          diagnostics.push({
            gate: "schema_and_purity",
            code: "INVALID_SERIES_SCHEMA",
            message: `manifest.seriesSchema.${seriesKey}.label must be a non-empty string`,
          });
        }
        if (rawMeta.pane !== "price" && rawMeta.pane !== "subpane") {
          diagnostics.push({
            gate: "schema_and_purity",
            code: "INVALID_SERIES_SCHEMA",
            message: `manifest.seriesSchema.${seriesKey}.pane must be 'price' or 'subpane'`,
          });
        }
        if (
          rawMeta.style !== undefined &&
          rawMeta.style !== "line" &&
          rawMeta.style !== "histogram"
        ) {
          diagnostics.push({
            gate: "schema_and_purity",
            code: "INVALID_SERIES_SCHEMA",
            message: `manifest.seriesSchema.${seriesKey}.style must be 'line' or 'histogram'`,
          });
        }
      }
    }
  }

  if (manifest.signalsSchema !== undefined) {
    if (!isPlainObject(manifest.signalsSchema)) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "INVALID_SIGNALS_SCHEMA",
        message: "manifest.signalsSchema must be an object",
      });
    } else {
      for (const [sigName, rawSpec] of Object.entries(manifest.signalsSchema)) {
        if (!sigName.trim() || !isPlainObject(rawSpec)) {
          diagnostics.push({
            gate: "schema_and_purity",
            code: "INVALID_SIGNALS_SCHEMA",
            message: `manifest.signalsSchema.${sigName} must be an object`,
          });
          continue;
        }
        if (typeof rawSpec.label !== "string" || rawSpec.label.trim().length === 0) {
          diagnostics.push({
            gate: "schema_and_purity",
            code: "INVALID_SIGNALS_SCHEMA",
            message: `manifest.signalsSchema.${sigName}.label must be a non-empty string`,
          });
        }
        if (
          typeof rawSpec.direction !== "string" ||
          !(PLUGIN_SIGNAL_DIRECTIONS as readonly string[]).includes(rawSpec.direction)
        ) {
          diagnostics.push({
            gate: "schema_and_purity",
            code: "INVALID_SIGNALS_SCHEMA",
            message: `manifest.signalsSchema.${sigName}.direction must be one of [${PLUGIN_SIGNAL_DIRECTIONS.join(", ")}]`,
          });
        }
      }
    }
  }

  if (manifest.dataRequirements !== undefined) {
    if (!isPlainObject(manifest.dataRequirements)) {
      diagnostics.push({
        gate: "schema_and_purity",
        code: "INVALID_DATA_REQUIREMENTS",
        message: "manifest.dataRequirements must be an object",
      });
    } else if (manifest.dataRequirements.extraTimeframes !== undefined) {
      const tfs = manifest.dataRequirements.extraTimeframes;
      if (!Array.isArray(tfs) || !tfs.every((tf) => typeof tf === "string" && (TIMEFRAMES as readonly string[]).includes(tf))) {
        diagnostics.push({
          gate: "schema_and_purity",
          code: "INVALID_DATA_REQUIREMENTS",
          message: "manifest.dataRequirements.extraTimeframes must contain valid Timeframe values",
        });
      }
    }
  }

  if (diagnostics.length > 0) {
    return { diagnostics };
  }

  return {
    diagnostics,
    manifest: {
      id: manifest.id as string,
      version: manifest.version as string,
      kind: manifest.kind as PluginManifestDescriptor["kind"],
      displayName: manifest.displayName as string,
      ...(typeof manifest.description === "string" ? { description: manifest.description } : {}),
      paramsSchema: manifest.paramsSchema as Record<string, unknown>,
      ...(manifest.seriesSchema
        ? { seriesSchema: manifest.seriesSchema as PluginManifestDescriptor["seriesSchema"] }
        : {}),
      ...(manifest.signalsSchema
        ? { signalsSchema: manifest.signalsSchema as PluginManifestDescriptor["signalsSchema"] }
        : {}),
    },
  };
}

function buildDefaultParams(
  paramsSchema: Readonly<Record<string, ParamFieldSpec>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(paramsSchema)) {
    if (spec.defaultValue !== undefined) {
      out[key] = spec.defaultValue;
    }
  }
  return out;
}

const SAMPLE_INSTRUMENT: Instrument = {
  instrumentId: "BINANCE:BTC-USDT-PERP",
  venue: "binance",
  symbol: "BTC/USDT:USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "perpetual",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.001"),
  priceScale: 1,
  qtyScale: 3,
  active: true,
};

function buildDeterministicSampleDataset(extraTimeframes: readonly Timeframe[]): {
  readonly prefixView: PointInTimeView;
  readonly extendedView: PointInTimeView;
  readonly rawViewWithFuture: PointInTimeView;
  readonly prefixLastBarTs: number;
} {
  const allBars: BarRecord[] = [];
  const allDerivatives: DerivativeRecord[] = [];
  const allLiquidations: LiquidationRecord[] = [];
  const allOrderBookSummaries: OrderBookSummaryRecord[] = [];

  let priceDec = new Decimal("65000");
  const stepPrice = new Decimal("25");
  for (let i = 0; i < SAMPLE_BAR_COUNT; i += 1) {
    const tsEvent = SAMPLE_BASE_TS + i * ONE_MINUTE_MS;
    const tsAvailable = tsEvent + ONE_MINUTE_MS;
    const delta = i % 5 === 0 ? stepPrice.negated() : stepPrice;
    const openDec = priceDec;
    const closeDec = priceDec.plus(delta);
    const highDec = (closeDec.gte(openDec) ? closeDec : openDec).plus("40");
    const lowDec = (closeDec.lte(openDec) ? closeDec : openDec).minus("35");
    const volumeDec = new Decimal(String(120 + (i % 7) * 15));
    const takerBuyDec = volumeDec.times("0.55");
    priceDec = closeDec;

    allBars.push({
      instrumentId: SAMPLE_INSTRUMENT.instrumentId,
      timeframe: "1m",
      tsEvent,
      tsAvailable,
      open: assertDecimalStr(openDec.toFixed()),
      high: assertDecimalStr(highDec.toFixed()),
      low: assertDecimalStr(lowDec.toFixed()),
      close: assertDecimalStr(closeDec.toFixed()),
      volume: assertDecimalStr(volumeDec.toFixed()),
      takerBuyVolume: assertDecimalStr(takerBuyDec.toFixed()),
      quoteVolume: assertDecimalStr(volumeDec.times(closeDec).toFixed()),
      isClosed: true,
    });

    allDerivatives.push(
      {
        instrumentId: SAMPLE_INSTRUMENT.instrumentId,
        kind: "funding_rate",
        tsEvent,
        tsAvailable,
        value: assertDecimalStr("0.0001"),
      },
      {
        instrumentId: SAMPLE_INSTRUMENT.instrumentId,
        kind: "open_interest_value",
        tsEvent,
        tsAvailable,
        value: assertDecimalStr(String(850_000_000 + i * 100_000)),
      },
      {
        instrumentId: SAMPLE_INSTRUMENT.instrumentId,
        kind: "mark_price",
        tsEvent,
        tsAvailable,
        value: assertDecimalStr(closeDec.toFixed()),
      },
      {
        instrumentId: SAMPLE_INSTRUMENT.instrumentId,
        kind: "index_price",
        tsEvent,
        tsAvailable,
        value: assertDecimalStr(closeDec.minus("5").toFixed()),
      },
    );

    if (i % 4 === 0) {
      allLiquidations.push({
        instrumentId: SAMPLE_INSTRUMENT.instrumentId,
        tsEvent: tsEvent + 15_000,
        tsAvailable: tsEvent + 15_100,
        side: i % 8 === 0 ? "long" : "short",
        price: assertDecimalStr(closeDec.toFixed()),
        qty: assertDecimalStr("2"),
        notional: assertDecimalStr(closeDec.times("2").toFixed()),
        source: "ws",
      });
    }

    allOrderBookSummaries.push({
      instrumentId: SAMPLE_INSTRUMENT.instrumentId,
      tsEvent,
      tsAvailable,
      bestBid: assertDecimalStr(closeDec.minus("1").toFixed()),
      bestAsk: assertDecimalStr(closeDec.plus("1").toFixed()),
      spreadBps: assertDecimalStr("0.3"),
      bidDepth05Pct: assertDecimalStr("1500000"),
      askDepth05Pct: assertDecimalStr("1350000"),
      bidDepth20Pct: assertDecimalStr("4200000"),
      askDepth20Pct: assertDecimalStr("4000000"),
      obi05Pct: assertDecimalStr("0.05"),
      obi20Pct: assertDecimalStr("0.02"),
      wallBandPct: assertDecimalStr("0.5"),
      bidWallPrice: assertDecimalStr(lowDec.toFixed()),
      bidWallNotional: assertDecimalStr("950000"),
      askWallPrice: assertDecimalStr(highDec.toFixed()),
      askWallNotional: assertDecimalStr("880000"),
    });
  }

  const prefixBars = allBars.slice(0, PREFIX_BAR_COUNT);
  const prefixCutoffTs = prefixBars[prefixBars.length - 1]!.tsAvailable;
  const prefixLastBarTs = prefixBars[prefixBars.length - 1]!.tsEvent;
  const extendedCutoffTs = allBars[allBars.length - 1]!.tsAvailable;

  const buildExtraBars = (
    cutoff: number,
  ): Partial<Record<Timeframe, readonly BarRecord[]>> | undefined => {
    if (extraTimeframes.length === 0) return undefined;
    const out: Partial<Record<Timeframe, readonly BarRecord[]>> = {};
    for (const tf of extraTimeframes) {
      if (tf === "1m") continue;
      const tfBars: BarRecord[] = [];
      for (let i = 0; i < 10; i += 1) {
        const tsEvent = SAMPLE_BASE_TS + i * 3_600_000;
        const closeTs = computeBarCloseTs(tsEvent, tf);
        if (closeTs <= cutoff) {
          tfBars.push({
            instrumentId: SAMPLE_INSTRUMENT.instrumentId,
            timeframe: tf,
            tsEvent,
            tsAvailable: closeTs,
            open: assertDecimalStr("65000"),
            high: assertDecimalStr("65200"),
            low: assertDecimalStr("64800"),
            close: assertDecimalStr("65100"),
            volume: assertDecimalStr("500"),
            isClosed: true,
          });
        }
      }
      out[tf] = tfBars;
    }
    return out;
  };

  const prefixExtra = buildExtraBars(prefixCutoffTs);
  const extendedExtra = buildExtraBars(extendedCutoffTs);

  const prefixView: PointInTimeView = {
    instrument: SAMPLE_INSTRUMENT,
    timeframe: "1m",
    cutoffTs: prefixCutoffTs,
    bars: prefixBars,
    derivatives: allDerivatives.filter((d) => d.tsAvailable <= prefixCutoffTs),
    liquidations: allLiquidations.filter((l) => l.tsAvailable <= prefixCutoffTs),
    orderBookSummaries: allOrderBookSummaries.filter((o) => o.tsAvailable <= prefixCutoffTs),
    ...(prefixExtra ? { extraTimeframeBars: prefixExtra } : {}),
  };

  const extendedView: PointInTimeView = {
    instrument: SAMPLE_INSTRUMENT,
    timeframe: "1m",
    cutoffTs: extendedCutoffTs,
    bars: allBars,
    derivatives: allDerivatives,
    liquidations: allLiquidations,
    orderBookSummaries: allOrderBookSummaries,
    ...(extendedExtra ? { extraTimeframeBars: extendedExtra } : {}),
  };

  const rawViewWithFuture: PointInTimeView = {
    instrument: SAMPLE_INSTRUMENT,
    timeframe: "1m",
    cutoffTs: prefixCutoffTs,
    bars: [
      ...allBars,
      {
        ...allBars[allBars.length - 1]!,
        tsEvent: allBars[allBars.length - 1]!.tsEvent + ONE_MINUTE_MS,
        tsAvailable: prefixCutoffTs,
        isClosed: false,
      },
    ],
    derivatives: allDerivatives,
    liquidations: allLiquidations,
    orderBookSummaries: allOrderBookSummaries,
    ...(extendedExtra ? { extraTimeframeBars: extendedExtra } : {}),
  };

  return {
    prefixView,
    extendedView,
    rawViewWithFuture,
    prefixLastBarTs,
  };
}

function runComputeWithTimeout(
  loaded: LoadedUserPluginModule,
  view: PointInTimeView,
  params: Record<string, unknown>,
  timeoutMs: number,
): PluginComputedResult {
  const ctx = createPluginReadonlyContext(view);
  const ctxKey = "__talariaEvalCtx";
  const paramsKey = "__talariaEvalParams";
  const pluginKey = "__talariaEvalPlugin";
  const sandboxRecord = loaded.sandboxContext as unknown as Record<string, unknown>;
  sandboxRecord[ctxKey] = ctx;
  sandboxRecord[paramsKey] = params;
  sandboxRecord[pluginKey] = loaded.plugin;
  try {
    const script = new vm.Script(
      `(function() {
        const res = ${pluginKey}.compute(${ctxKey}, ${paramsKey});
        const overlays = typeof ${pluginKey}.describeChartOverlays === "function"
          ? ${pluginKey}.describeChartOverlays(res)
          : (res && res.overlays);
        return { res, overlays };
      })()`,
      { filename: "user-plugin-compute.ts" },
    );
    const out = script.runInContext(loaded.sandboxContext, { timeout: timeoutMs }) as {
      readonly res: PluginComputedResult;
      readonly overlays?: unknown;
    };
    if (!isPlainObject(out.res)) {
      throw new TypeError("plugin.compute() must return a plain object");
    }
    const rawRes = out.res as unknown as Record<string, unknown>;
    return {
      ...(rawRes.series !== undefined
        ? { series: rawRes.series as PluginComputedResult["series"] }
        : {}),
      ...(out.overlays !== undefined
        ? { overlays: out.overlays as PluginComputedResult["overlays"] }
        : {}),
      ...(rawRes.signals !== undefined
        ? { signals: rawRes.signals as PluginComputedResult["signals"] }
        : {}),
    };
  } finally {
    delete sandboxRecord[ctxKey];
    delete sandboxRecord[paramsKey];
    delete sandboxRecord[pluginKey];
  }
}

function validateComputedResultShape(
  plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>,
  result: PluginComputedResult,
): PluginValidationDiagnostic[] {
  const diagnostics: PluginValidationDiagnostic[] = [];

  if (result.series !== undefined) {
    if (!isPlainObject(result.series)) {
      diagnostics.push({
        gate: "sample_run",
        code: "INVALID_OUTPUT_SERIES",
        message: "compute().series must be an object mapping series names to point arrays",
      });
    } else {
      for (const [seriesName, points] of Object.entries(result.series)) {
        if (!Array.isArray(points)) {
          diagnostics.push({
            gate: "sample_run",
            code: "INVALID_OUTPUT_SERIES",
            message: `compute().series.${seriesName} must be an array`,
          });
          continue;
        }
        for (let i = 0; i < points.length; i += 1) {
          const pt = points[i] as { readonly tsEvent?: unknown; readonly value?: unknown } | undefined;
          if (!pt || !Number.isInteger(pt.tsEvent)) {
            diagnostics.push({
              gate: "sample_run",
              code: "INVALID_OUTPUT_SERIES",
              message: `compute().series.${seriesName}[${i}].tsEvent must be an integer timestamp`,
            });
            break;
          }
          if (pt.value !== null) {
            if (typeof pt.value !== "string") {
              diagnostics.push({
                gate: "sample_run",
                code: "BARE_FLOAT_OUTPUT",
                message: `compute().series.${seriesName}[${i}].value must be a DecimalStr string or null, got ${typeof pt.value}`,
              });
              break;
            }
            try {
              assertDecimalStr(pt.value);
            } catch {
              diagnostics.push({
                gate: "sample_run",
                code: "BARE_FLOAT_OUTPUT",
                message: `compute().series.${seriesName}[${i}].value '${pt.value}' is not a valid DecimalStr`,
              });
              break;
            }
          }
        }
      }
    }
  }

  if (result.overlays !== undefined) {
    if (!Array.isArray(result.overlays)) {
      diagnostics.push({
        gate: "sample_run",
        code: "INVALID_OUTPUT_OVERLAYS",
        message: "compute().overlays must be an array",
      });
    } else {
      for (let i = 0; i < result.overlays.length; i += 1) {
        const ov = result.overlays[i] as Record<string, unknown> | undefined;
        if (
          !ov ||
          typeof ov.key !== "string" ||
          ov.key.length === 0 ||
          typeof ov.kind !== "string" ||
          !(CHART_OVERLAY_KINDS as readonly string[]).includes(ov.kind) ||
          typeof ov.title !== "string" ||
          ov.title.length === 0
        ) {
          diagnostics.push({
            gate: "sample_run",
            code: "INVALID_OUTPUT_OVERLAYS",
            message: `compute().overlays[${i}] must include non-empty key, valid kind, and title`,
          });
          break;
        }
        const geomParsed = ChartOverlayGeometrySchema.safeParse(ov.geometry);
        if (!geomParsed.success) {
          diagnostics.push({
            gate: "sample_run",
            code: "INVALID_OUTPUT_OVERLAYS",
            message: `compute().overlays[${i}].geometry invalid: ${geomParsed.error.message}`,
          });
          break;
        }
      }
    }
  }

  if (result.signals !== undefined) {
    if (!Array.isArray(result.signals)) {
      diagnostics.push({
        gate: "sample_run",
        code: "INVALID_OUTPUT_SIGNALS",
        message: "compute().signals must be an array",
      });
    } else {
      const declaredSignals = plugin.manifest.signalsSchema;
      for (let i = 0; i < result.signals.length; i += 1) {
        const sig = result.signals[i] as Record<string, unknown> | undefined;
        if (
          !sig ||
          typeof sig.signalName !== "string" ||
          sig.signalName.length === 0 ||
          !Number.isInteger(sig.tsEvent) ||
          typeof sig.direction !== "string" ||
          !(PLUGIN_SIGNAL_DIRECTIONS as readonly string[]).includes(sig.direction)
        ) {
          diagnostics.push({
            gate: "sample_run",
            code: "INVALID_OUTPUT_SIGNALS",
            message: `compute().signals[${i}] has invalid signalName, tsEvent, or direction`,
          });
          break;
        }
        if (typeof sig.price !== "string") {
          diagnostics.push({
            gate: "sample_run",
            code: "BARE_FLOAT_OUTPUT",
            message: `compute().signals[${i}].price must be a DecimalStr string`,
          });
          break;
        }
        try {
          assertDecimalStr(sig.price);
        } catch {
          diagnostics.push({
            gate: "sample_run",
            code: "BARE_FLOAT_OUTPUT",
            message: `compute().signals[${i}].price '${sig.price}' is not a valid DecimalStr`,
          });
          break;
        }
        if (declaredSignals && !(sig.signalName in declaredSignals)) {
          diagnostics.push({
            gate: "sample_run",
            code: "UNDECLARED_SIGNAL_NAME",
            message: `Signal '${sig.signalName}' is not declared in manifest.signalsSchema`,
          });
          break;
        }
      }
    }
  }

  return diagnostics;
}

function stableSortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableSortJson(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child !== undefined) {
        sorted[key] = stableSortJson(child);
      }
    }
    return sorted;
  }
  return value;
}

function canonicalResultJson(result: PluginComputedResult): string {
  return JSON.stringify(
    stableSortJson({
      series: result.series ?? {},
      overlays: result.overlays ?? [],
      signals: result.signals ?? [],
    }),
  );
}

function seriesValueEqual(a: DecimalStr | null | undefined, b: DecimalStr | null | undefined): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) {
    return a === b;
  }
  try {
    return cmpDec(a, b) === 0;
  } catch {
    return a === b;
  }
}

function checkLookaheadInvariance(
  loaded: LoadedUserPluginModule,
  dataset: ReturnType<typeof buildDeterministicSampleDataset>,
  params: Record<string, unknown>,
  timeoutMs: number,
): PluginValidationDiagnostic[] {
  const diagnostics: PluginValidationDiagnostic[] = [];

  const prefixOut1 = runComputeWithTimeout(loaded, dataset.prefixView, params, timeoutMs);
  const extendedOut = runComputeWithTimeout(loaded, dataset.extendedView, params, timeoutMs);
  const prefixOut2 = runComputeWithTimeout(loaded, dataset.prefixView, params, timeoutMs);
  const pitFilteredOut = runComputeWithTimeout(loaded, dataset.rawViewWithFuture, params, timeoutMs);

  // 1. Cross-call stateful mutation leak
  if (canonicalResultJson(prefixOut1) !== canonicalResultJson(prefixOut2)) {
    diagnostics.push({
      gate: "pit_lookahead",
      code: "STATEFUL_LOOKAHEAD_LEAK",
      message:
        "Plugin mutated shared/module state when future bars were evaluated, altering subsequent past computation",
    });
    return diagnostics;
  }

  // 2. PIT raw-view tsAvailable / unclosed filtering leak
  if (canonicalResultJson(prefixOut1) !== canonicalResultJson(pitFilteredOut)) {
    diagnostics.push({
      gate: "pit_lookahead",
      code: "PIT_CUTOFF_LEAK",
      message:
        "Plugin output changed when future-tsAvailable or unclosed bars existed beyond cutoffTs",
    });
    return diagnostics;
  }

  // 3. Future-bar append invariance on past series points (tsEvent <= prefixLastBarTs)
  const prefixSeries = prefixOut1.series ?? {};
  const extSeries = extendedOut.series ?? {};
  const allSeriesNames = new Set([...Object.keys(prefixSeries), ...Object.keys(extSeries)]);
  for (const seriesName of allSeriesNames) {
    const pPts = (prefixSeries[seriesName] ?? []).filter(
      (pt) => pt.tsEvent <= dataset.prefixLastBarTs,
    );
    const ePts = (extSeries[seriesName] ?? []).filter(
      (pt) => pt.tsEvent <= dataset.prefixLastBarTs,
    );
    const eByTs = new Map<number, DecimalStr | null>(ePts.map((pt) => [pt.tsEvent, pt.value]));
    const pByTs = new Map<number, DecimalStr | null>(pPts.map((pt) => [pt.tsEvent, pt.value]));

    for (const pt of pPts) {
      if (!eByTs.has(pt.tsEvent)) {
        diagnostics.push({
          gate: "pit_lookahead",
          code: "LOOKAHEAD_SERIES_REPAINT",
          message: `Appending future bars removed past series point '${seriesName}' at tsEvent=${pt.tsEvent}`,
        });
        return diagnostics;
      }
      const extVal = eByTs.get(pt.tsEvent);
      if (!seriesValueEqual(pt.value, extVal)) {
        diagnostics.push({
          gate: "pit_lookahead",
          code: "LOOKAHEAD_SERIES_REPAINT",
          message: `Appending future bars altered past series '${seriesName}' at tsEvent=${pt.tsEvent} (${String(pt.value)} -> ${String(extVal)})`,
        });
        return diagnostics;
      }
    }

    for (const pt of ePts) {
      if (!pByTs.has(pt.tsEvent) && pt.value !== null) {
        diagnostics.push({
          gate: "pit_lookahead",
          code: "LOOKAHEAD_SERIES_REPAINT",
          message: `Appending future bars retroactively added series point '${seriesName}' at tsEvent=${pt.tsEvent}`,
        });
        return diagnostics;
      }
    }
  }

  // 4. Future-bar append invariance on signals at prefix cutoff bar (no retroactive signal invention)
  const prefixSignalsAtCutoff = (prefixOut1.signals ?? []).filter(
    (s) => s.tsEvent === dataset.prefixLastBarTs,
  );
  const extSignalsAtCutoff = (extendedOut.signals ?? []).filter(
    (s) => s.tsEvent === dataset.prefixLastBarTs,
  );
  if (extSignalsAtCutoff.length > 0) {
    const pJson = JSON.stringify(stableSortJson(prefixSignalsAtCutoff));
    const eJson = JSON.stringify(stableSortJson(extSignalsAtCutoff));
    if (pJson !== eJson) {
      diagnostics.push({
        gate: "pit_lookahead",
        code: "LOOKAHEAD_SIGNAL_REPAINT",
        message: `Appending future bars altered signal emission at prefix cutoff tsEvent=${dataset.prefixLastBarTs}`,
      });
      return diagnostics;
    }
  }

  return diagnostics;
}

/**
 * Runs the 3 mandatory validation gates on TypeScript plugin source code:
 * 1. Schema + static AST/import purity & zero-bare-float check
 * 2. Bounded-timeout sample run in an isolated VM context
 * 3. PIT lookahead invariance (future bars appended must not alter past outputs)
 */
export async function validateUserPluginSource(
  source: string,
  options: ValidateUserPluginOptions = {},
): Promise<PluginValidationReport> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SAMPLE_TIMEOUT_MS;
  if (typeof source !== "string" || source.trim().length === 0) {
    return {
      valid: false,
      diagnostics: [
        {
          gate: "schema_and_purity",
          code: "EMPTY_SOURCE",
          line: 1,
          message: "Plugin TypeScript source code must be a non-empty string",
        },
      ],
      gates: {
        schemaAndPurity: "fail",
        sampleRun: "skipped",
        pitLookahead: "skipped",
      },
    };
  }

  // Gate 1a: Static purity & zero-bare-float analysis
  const purityDiagnostics = runStaticPurityChecks(source);
  if (purityDiagnostics.length > 0) {
    return {
      valid: false,
      diagnostics: purityDiagnostics,
      gates: {
        schemaAndPurity: "fail",
        sampleRun: "skipped",
        pitLookahead: "skipped",
      },
    };
  }

  // Gate 1b: TypeScript compile + isolated load + manifest/schema validation
  let loaded: LoadedUserPluginModule;
  try {
    loaded = loadPluginFromTypeScriptSource(source, timeoutMs);
  } catch (error) {
    const loc = extractLineFromError(error);
    return {
      valid: false,
      diagnostics: [
        {
          gate: "schema_and_purity",
          code: "COMPILE_OR_LOAD_ERROR",
          ...loc,
          message: getErrorMessage(error),
        },
      ],
      gates: {
        schemaAndPurity: "fail",
        sampleRun: "skipped",
        pitLookahead: "skipped",
      },
    };
  }

  const manifestCheck = validateManifestSchema(loaded.plugin, options.builtinPluginIds);
  if (manifestCheck.diagnostics.length > 0 || !manifestCheck.manifest) {
    return {
      valid: false,
      diagnostics: manifestCheck.diagnostics,
      gates: {
        schemaAndPurity: "fail",
        sampleRun: "skipped",
        pitLookahead: "skipped",
      },
    };
  }

  const manifest = manifestCheck.manifest;
  const defaultParams = buildDefaultParams(loaded.plugin.manifest.paramsSchema);
  let dataRequirements: PluginDataRequirements | undefined;
  try {
    dataRequirements = loaded.plugin.resolveDataRequirements
      ? loaded.plugin.resolveDataRequirements(defaultParams, "1m")
      : loaded.plugin.manifest.dataRequirements;
  } catch (error) {
    const loc = extractLineFromError(error);
    return {
      valid: false,
      pluginId: manifest.id,
      manifest,
      diagnostics: [
        {
          gate: "sample_run",
          code: "DATA_REQUIREMENTS_ERROR",
          ...loc,
          message: getErrorMessage(error),
        },
      ],
      gates: {
        schemaAndPurity: "pass",
        sampleRun: "fail",
        pitLookahead: "skipped",
      },
    };
  }

  const extraTimeframes = dataRequirements?.extraTimeframes ?? [];
  const dataset = buildDeterministicSampleDataset(extraTimeframes);

  // Gate 2: Bounded-timeout sample run
  let sampleResult: PluginComputedResult;
  try {
    sampleResult = runComputeWithTimeout(loaded, dataset.extendedView, defaultParams, timeoutMs);
  } catch (error) {
    const msg = getErrorMessage(error);
    const isTimeout = /timed\s*out/i.test(msg);
    const loc = extractLineFromError(error);
    return {
      valid: false,
      pluginId: manifest.id,
      manifest,
      diagnostics: [
        {
          gate: "sample_run",
          code: isTimeout ? "EXECUTION_TIMEOUT" : "SAMPLE_RUN_ERROR",
          ...loc,
          message: msg,
        },
      ],
      gates: {
        schemaAndPurity: "pass",
        sampleRun: "fail",
        pitLookahead: "skipped",
      },
    };
  }

  const outputDiagnostics = validateComputedResultShape(loaded.plugin, sampleResult);
  if (outputDiagnostics.length > 0) {
    return {
      valid: false,
      pluginId: manifest.id,
      manifest,
      diagnostics: outputDiagnostics,
      gates: {
        schemaAndPurity: "pass",
        sampleRun: "fail",
        pitLookahead: "skipped",
      },
    };
  }

  // Gate 3: PIT lookahead invariance
  try {
    const pitDiagnostics = checkLookaheadInvariance(loaded, dataset, defaultParams, timeoutMs);
    if (pitDiagnostics.length > 0) {
      return {
        valid: false,
        pluginId: manifest.id,
        manifest,
        diagnostics: pitDiagnostics,
        gates: {
          schemaAndPurity: "pass",
          sampleRun: "pass",
          pitLookahead: "fail",
        },
      };
    }
  } catch (error) {
    const msg = getErrorMessage(error);
    const isTimeout = /timed\s*out/i.test(msg);
    const loc = extractLineFromError(error);
    return {
      valid: false,
      pluginId: manifest.id,
      manifest,
      diagnostics: [
        {
          gate: "pit_lookahead",
          code: isTimeout ? "EXECUTION_TIMEOUT" : "PIT_LOOKAHEAD_ERROR",
          ...loc,
          message: msg,
        },
      ],
      gates: {
        schemaAndPurity: "pass",
        sampleRun: "pass",
        pitLookahead: "fail",
      },
    };
  }

  return {
    valid: true,
    pluginId: manifest.id,
    manifest,
    diagnostics: [],
    gates: {
      schemaAndPurity: "pass",
      sampleRun: "pass",
      pitLookahead: "pass",
    },
  };
}
