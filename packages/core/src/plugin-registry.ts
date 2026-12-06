import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  PLUGIN_SIGNAL_DIRECTIONS,
  TIMEFRAMES,
  assertDecimalStr,
  cmpDec,
} from "@talaria/types";
import type {
  ParamFieldSpec,
  PluginComputedResult,
  PluginManifest,
  TalariaPlugin,
} from "@talaria/plugin-sdk";

export interface PluginRegistryOptions {
  readonly pluginsDir?: string;
}

export interface PluginReloadSummary {
  readonly loaded: readonly string[];
  readonly removed: readonly string[];
}

interface RegisteredPluginEntry {
  readonly plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>;
  readonly origin: "manual" | "dir";
  readonly entryPath?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidSignalsSchema(candidate: unknown): boolean {
  if (!isPlainObject(candidate)) {
    return false;
  }
  for (const [signalName, spec] of Object.entries(candidate)) {
    if (signalName.trim().length === 0 || !isPlainObject(spec)) {
      return false;
    }
    if (typeof spec.label !== "string" || spec.label.trim().length === 0) {
      return false;
    }
    if (
      typeof spec.direction !== "string" ||
      !(PLUGIN_SIGNAL_DIRECTIONS as readonly string[]).includes(spec.direction)
    ) {
      return false;
    }
    if (
      spec.description !== undefined &&
      (typeof spec.description !== "string" || spec.description.trim().length === 0)
    ) {
      return false;
    }
  }
  return true;
}

function isValidDataRequirements(candidate: unknown): boolean {
  if (!isPlainObject(candidate)) {
    return false;
  }
  if (candidate.extraTimeframes !== undefined) {
    if (!Array.isArray(candidate.extraTimeframes)) {
      return false;
    }
    for (const tf of candidate.extraTimeframes) {
      if (typeof tf !== "string" || !(TIMEFRAMES as readonly string[]).includes(tf)) {
        return false;
      }
    }
  }
  return true;
}

function isTalariaPlugin(candidate: unknown): candidate is TalariaPlugin<Record<string, unknown>, PluginComputedResult> {
  if (!isPlainObject(candidate)) {
    return false;
  }
  if (typeof candidate.compute !== "function") {
    return false;
  }
  if (
    candidate.resolveDataRequirements !== undefined &&
    typeof candidate.resolveDataRequirements !== "function"
  ) {
    return false;
  }
  if (
    candidate.validateParams !== undefined &&
    typeof candidate.validateParams !== "function"
  ) {
    return false;
  }
  const manifest = candidate.manifest;
  if (!isPlainObject(manifest)) {
    return false;
  }
  if (
    typeof manifest.id !== "string" ||
    manifest.id.length === 0 ||
    typeof manifest.version !== "string" ||
    typeof manifest.kind !== "string" ||
    (manifest.kind !== "indicator" && manifest.kind !== "structure" && manifest.kind !== "signal") ||
    typeof manifest.displayName !== "string" ||
    !isPlainObject(manifest.paramsSchema)
  ) {
    return false;
  }
  if (manifest.signalsSchema !== undefined && !isValidSignalsSchema(manifest.signalsSchema)) {
    return false;
  }
  if (manifest.dataRequirements !== undefined && !isValidDataRequirements(manifest.dataRequirements)) {
    return false;
  }
  return true;
}

function extractPluginFromModule(
  mod: Record<string, unknown>,
): TalariaPlugin<Record<string, unknown>, PluginComputedResult> | null {
  if (isTalariaPlugin(mod.default)) {
    return mod.default;
  }
  if (isTalariaPlugin(mod.plugin)) {
    return mod.plugin;
  }
  for (const value of Object.values(mod)) {
    if (isTalariaPlugin(value)) {
      return value;
    }
  }
  return null;
}

function resolvePackageEntry(pkgDir: string): string | null {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  const candidates: string[] = [];

  if (existsSync(pkgJsonPath)) {
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
      main?: unknown;
      exports?: Record<string, unknown>;
    };
    const rootExport = pkgJson.exports?.["."];
    if (typeof rootExport === "string") {
      candidates.push(rootExport);
    } else if (rootExport && typeof rootExport === "object") {
      const exp = rootExport as Record<string, unknown>;
      for (const key of ["import", "default", "development"]) {
        if (typeof exp[key] === "string") {
          candidates.push(exp[key]);
        }
      }
    }
    if (typeof pkgJson.main === "string") {
      candidates.push(pkgJson.main);
    }
  }

  candidates.push("./dist/index.js", "./index.mjs", "./index.js", "./src/index.ts", "./index.ts");

  for (const rel of candidates) {
    const resolved = path.resolve(pkgDir, rel);
    if (existsSync(resolved) && statSync(resolved).isFile()) {
      return resolved;
    }
  }
  return null;
}

function discoverPluginEntries(pluginsDir: string): string[] {
  if (!existsSync(pluginsDir)) {
    return [];
  }
  const entries: string[] = [];

  const scan = (dir: string, depth: number): void => {
    if (depth > 3) return;
    const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      if (dirent.name === "node_modules" || dirent.name === "dist" || dirent.name.startsWith(".")) {
        continue;
      }
      const childDir = path.join(dir, dirent.name);
      const entry = resolvePackageEntry(childDir);
      if (entry) {
        entries.push(entry);
        continue;
      }
      scan(childDir, depth + 1);
    }
  };

  scan(pluginsDir, 0);
  return entries;
}

function validateField(key: string, spec: ParamFieldSpec, raw: unknown): unknown {
  const value = raw === undefined ? spec.defaultValue : raw;
  if (value === undefined && spec.required) {
    throw new TypeError(`Missing required parameter '${key}'`);
  }

  switch (spec.type) {
    case "integer": {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        throw new TypeError(`Parameter '${key}' must be an integer, got: ${String(value)}`);
      }
      if (spec.min !== undefined && value < spec.min) {
        throw new RangeError(`Parameter '${key}' must be >= ${spec.min}, got: ${value}`);
      }
      if (spec.max !== undefined && value > spec.max) {
        throw new RangeError(`Parameter '${key}' must be <= ${spec.max}, got: ${value}`);
      }
      return value;
    }
    case "decimal": {
      const dec = assertDecimalStr(value);
      if (spec.min !== undefined && cmpDec(dec, assertDecimalStr(spec.min)) < 0) {
        throw new RangeError(`Parameter '${key}' must be >= ${spec.min}, got: ${dec}`);
      }
      if (spec.max !== undefined && cmpDec(dec, assertDecimalStr(spec.max)) > 0) {
        throw new RangeError(`Parameter '${key}' must be <= ${spec.max}, got: ${dec}`);
      }
      return dec;
    }
    case "boolean": {
      if (typeof value !== "boolean") {
        throw new TypeError(`Parameter '${key}' must be a boolean, got: ${String(value)}`);
      }
      return value;
    }
    case "string": {
      if (typeof value !== "string") {
        throw new TypeError(`Parameter '${key}' must be a string, got: ${String(value)}`);
      }
      return value;
    }
    case "enum": {
      if (typeof value !== "string" || !spec.options.includes(value)) {
        throw new RangeError(
          `Parameter '${key}' must be one of [${spec.options.join(", ")}], got: ${String(value)}`,
        );
      }
      return value;
    }
  }
}

export class PluginRegistry {
  private readonly plugins = new Map<string, RegisteredPluginEntry>();
  private pluginsDir: string | undefined;

  constructor(options: PluginRegistryOptions = {}) {
    this.pluginsDir = options.pluginsDir ? path.resolve(options.pluginsDir) : undefined;
  }

  getPluginsDir(): string | undefined {
    return this.pluginsDir;
  }

  setPluginsDir(pluginsDir: string | undefined): void {
    this.pluginsDir = pluginsDir ? path.resolve(pluginsDir) : undefined;
  }

  registerPlugin<TParams = Record<string, unknown>, TOutput extends PluginComputedResult = PluginComputedResult>(
    plugin: TalariaPlugin<TParams, TOutput>,
  ): void {
    if (!isTalariaPlugin(plugin)) {
      throw new TypeError("Invalid TalariaPlugin instance");
    }
    this.plugins.set(plugin.manifest.id, {
      plugin: plugin as unknown as TalariaPlugin<Record<string, unknown>, PluginComputedResult>,
      origin: "manual",
    });
  }

  unregisterPlugin(pluginId: string): boolean {
    return this.plugins.delete(pluginId);
  }

  get(pluginId: string): TalariaPlugin<Record<string, unknown>, PluginComputedResult> | undefined {
    return this.plugins.get(pluginId)?.plugin;
  }

  getManifest(pluginId: string): PluginManifest | undefined {
    return this.plugins.get(pluginId)?.plugin.manifest;
  }

  list(): readonly TalariaPlugin<Record<string, unknown>, PluginComputedResult>[] {
    return Array.from(this.plugins.values())
      .map((entry) => entry.plugin)
      .sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  }

  validateParams(
    pluginId: string,
    params: Readonly<Record<string, unknown>> = {},
  ): Record<string, unknown> {
    const plugin = this.get(pluginId);
    if (!plugin) {
      throw new Error(`Unknown plugin: ${pluginId}`);
    }

    const schema = plugin.manifest.paramsSchema;
    for (const key of Object.keys(params)) {
      if (!(key in schema)) {
        throw new TypeError(`Unknown parameter '${key}' for plugin '${pluginId}'`);
      }
    }

    const resolved: Record<string, unknown> = {};
    for (const [key, spec] of Object.entries(schema)) {
      resolved[key] = validateField(key, spec, params[key]);
    }
    plugin.validateParams?.(resolved);
    return resolved;
  }

  async reload(pluginsDir?: string): Promise<PluginReloadSummary> {
    const targetDir = pluginsDir ? path.resolve(pluginsDir) : this.pluginsDir;
    if (!targetDir) {
      return { loaded: [], removed: [] };
    }
    this.pluginsDir = targetDir;

    const entryFiles = discoverPluginEntries(targetDir);
    const loadedIds: string[] = [];
    const discoveredIds = new Set<string>();

    for (const entryPath of entryFiles) {
      const mtimeMs = Math.trunc(statSync(entryPath).mtimeMs);
      const url = `${pathToFileURL(entryPath).href}?v=${mtimeMs}`;
      const mod = (await import(url)) as Record<string, unknown>;
      const plugin = extractPluginFromModule(mod);
      if (!plugin) {
        continue;
      }
      discoveredIds.add(plugin.manifest.id);
      this.plugins.set(plugin.manifest.id, {
        plugin,
        origin: "dir",
        entryPath,
      });
      loadedIds.push(plugin.manifest.id);
    }

    const removedIds: string[] = [];
    for (const [id, entry] of this.plugins.entries()) {
      if (entry.origin === "dir" && !discoveredIds.has(id)) {
        this.plugins.delete(id);
        removedIds.push(id);
      }
    }

    return {
      loaded: loadedIds,
      removed: removedIds,
    };
  }
}
