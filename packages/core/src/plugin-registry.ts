import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  PLUGIN_SIGNAL_DIRECTIONS,
  TIMEFRAMES,
  assertDecimalStr,
  cmpDec,
  type PluginOrigin,
} from "@talaria/types";
import type {
  ParamFieldSpec,
  PluginComputedResult,
  PluginManifest,
  TalariaPlugin,
} from "@talaria/plugin-sdk";
import {
  getClassicAdaptedPlugins,
  isClassicPlugin,
} from "./classic-adapter.js";
import {
  loadPluginFromTypeScriptSource,
  runStaticPurityChecks,
} from "./plugin-validator.js";

export const USER_PLUGIN_META_FILE = ".talaria-plugin-meta.json" as const;

export interface PluginRegistryOptions {
  readonly pluginsDir?: string;
  readonly userPluginsDir?: string;
  readonly includeClassic?: boolean;
}

export interface PluginReloadSummary {
  readonly loaded: readonly string[];
  readonly removed: readonly string[];
  readonly builtinCount: number;
  readonly userCount: number;
}

export interface PluginRegistryEntryMetadata {
  readonly origin: PluginOrigin;
  readonly removable: boolean;
  readonly entryPath?: string;
  readonly packageDir?: string;
}

interface UserPluginSidecarMeta {
  readonly pluginId: string;
  readonly origin: "HUMAN" | "AI";
  readonly createdTs: number;
  readonly updatedTs: number;
  readonly entryFile?: string;
}

interface RegisteredPluginEntry {
  readonly plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>;
  readonly loadKind: "manual" | "builtin_dir" | "user_dir" | "classic";
  readonly origin: PluginOrigin;
  readonly removable: boolean;
  readonly entryPath?: string;
  readonly packageDir?: string;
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

function resolveUserPluginPackageDir(userPluginsRoot: string, entryPath: string): string {
  const rel = path.relative(userPluginsRoot, entryPath);
  const firstSegment = rel.split(path.sep)[0];
  if (!firstSegment || firstSegment.startsWith("..")) {
    return path.dirname(entryPath);
  }
  return path.join(userPluginsRoot, firstSegment);
}

function readUserPluginMeta(packageDir: string): UserPluginSidecarMeta | null {
  const metaPath = path.join(packageDir, USER_PLUGIN_META_FILE);
  if (!existsSync(metaPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<UserPluginSidecarMeta>;
    if (
      typeof parsed.pluginId === "string" &&
      (parsed.origin === "HUMAN" || parsed.origin === "AI")
    ) {
      return {
        pluginId: parsed.pluginId,
        origin: parsed.origin,
        createdTs: typeof parsed.createdTs === "number" ? parsed.createdTs : 0,
        updatedTs: typeof parsed.updatedTs === "number" ? parsed.updatedTs : 0,
        ...(typeof parsed.entryFile === "string" ? { entryFile: parsed.entryFile } : {}),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function sanitizePluginDirSlug(pluginId: string): string {
  return pluginId.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

export class PluginRegistry {
  private readonly plugins = new Map<string, RegisteredPluginEntry>();
  private pluginsDir: string | undefined;
  private userPluginsDir: string | undefined;

  constructor(options: PluginRegistryOptions = {}) {
    this.pluginsDir = options.pluginsDir ? path.resolve(options.pluginsDir) : undefined;
    this.userPluginsDir = options.userPluginsDir
      ? path.resolve(options.userPluginsDir)
      : undefined;
    if (options.includeClassic) {
      this.registerClassicPlugins();
    }
  }

  /**
   * Idempotently mounts all single-symbol `@talaria/classic-indicators` studies
   * under `classic.<type>` IDs as BUILTIN plugins.
   */
  registerClassicPlugins(): readonly string[] {
    const added: string[] = [];
    for (const plugin of getClassicAdaptedPlugins()) {
      if (!this.plugins.has(plugin.manifest.id)) {
        this.plugins.set(plugin.manifest.id, {
          plugin,
          loadKind: "classic",
          origin: "BUILTIN",
          removable: false,
        });
        added.push(plugin.manifest.id);
      }
    }
    return added;
  }

  isClassicPlugin(pluginId: string): boolean {
    const entry = this.plugins.get(pluginId);
    return entry ? isClassicPlugin(entry.plugin) : false;
  }

  getPluginsDir(): string | undefined {
    return this.pluginsDir;
  }

  setPluginsDir(pluginsDir: string | undefined): void {
    this.pluginsDir = pluginsDir ? path.resolve(pluginsDir) : undefined;
  }

  getUserPluginsDir(): string | undefined {
    return this.userPluginsDir;
  }

  setUserPluginsDir(userPluginsDir: string | undefined): void {
    this.userPluginsDir = userPluginsDir ? path.resolve(userPluginsDir) : undefined;
  }

  getBuiltinIds(): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const [id, entry] of this.plugins.entries()) {
      if (entry.origin === "BUILTIN") {
        ids.add(id);
      }
    }
    return ids;
  }

  getMetadata(pluginId: string): PluginRegistryEntryMetadata | undefined {
    const entry = this.plugins.get(pluginId);
    if (!entry) return undefined;
    return {
      origin: entry.origin,
      removable: entry.removable,
      ...(entry.entryPath !== undefined ? { entryPath: entry.entryPath } : {}),
      ...(entry.packageDir !== undefined ? { packageDir: entry.packageDir } : {}),
    };
  }

  listWithMetadata(): ReadonlyArray<{
    readonly plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>;
    readonly origin: PluginOrigin;
    readonly removable: boolean;
  }> {
    return Array.from(this.plugins.values())
      .map((entry) => ({
        plugin: entry.plugin,
        origin: entry.origin,
        removable: entry.removable,
      }))
      .sort((a, b) => a.plugin.manifest.id.localeCompare(b.plugin.manifest.id));
  }

  registerPlugin<TParams = Record<string, unknown>, TOutput extends PluginComputedResult = PluginComputedResult>(
    plugin: TalariaPlugin<TParams, TOutput>,
    origin: PluginOrigin = "BUILTIN",
  ): void {
    if (!isTalariaPlugin(plugin)) {
      throw new TypeError("Invalid TalariaPlugin instance");
    }
    this.plugins.set(plugin.manifest.id, {
      plugin: plugin as unknown as TalariaPlugin<Record<string, unknown>, PluginComputedResult>,
      loadKind: "manual",
      origin,
      removable: origin !== "BUILTIN",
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

  saveUserPluginFiles(input: {
    readonly pluginId: string;
    readonly version: string;
    readonly source: string;
    readonly origin: "HUMAN" | "AI";
    readonly nowTs: number;
  }): { readonly packageDir: string; readonly entryPath: string } {
    if (!this.userPluginsDir) {
      throw new Error("Isolated userPluginsDir is not configured");
    }
    mkdirSync(this.userPluginsDir, { recursive: true });
    const existing = this.plugins.get(input.pluginId);
    const slug = sanitizePluginDirSlug(input.pluginId);
    const packageDir = existing?.packageDir && existing.loadKind === "user_dir"
      ? existing.packageDir
      : path.join(this.userPluginsDir, slug);
    const srcDir = path.join(packageDir, "src");
    mkdirSync(srcDir, { recursive: true });

    const prevMeta = readUserPluginMeta(packageDir);
    const createdTs = prevMeta?.createdTs && prevMeta.createdTs > 0 ? prevMeta.createdTs : input.nowTs;
    const entryPath = path.join(srcDir, "index.ts");

    writeFileSync(entryPath, input.source, "utf8");
    writeFileSync(
      path.join(packageDir, "package.json"),
      `${JSON.stringify(
        {
          name: `@talaria-user/${slug}`,
          version: input.version,
          private: true,
          type: "module",
          main: "./src/index.ts",
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const meta: UserPluginSidecarMeta = {
      pluginId: input.pluginId,
      origin: input.origin,
      createdTs,
      updatedTs: input.nowTs,
      entryFile: "src/index.ts",
    };
    writeFileSync(
      path.join(packageDir, USER_PLUGIN_META_FILE),
      `${JSON.stringify(meta, null, 2)}\n`,
      "utf8",
    );
    return { packageDir, entryPath };
  }

  archiveUserPluginDir(
    pluginId: string,
    nowTs: number,
  ): { readonly archived: boolean; readonly archivedPath?: string; readonly origin?: PluginOrigin } {
    if (!this.userPluginsDir) {
      return { archived: false };
    }
    const existing = this.plugins.get(pluginId);
    const candidateDir =
      existing?.packageDir && existing.loadKind === "user_dir"
        ? existing.packageDir
        : path.join(this.userPluginsDir, sanitizePluginDirSlug(pluginId));
    if (!existsSync(candidateDir)) {
      return { archived: false };
    }
    const trashDir = path.join(this.userPluginsDir, ".trash");
    mkdirSync(trashDir, { recursive: true });
    const archivedPath = path.join(
      trashDir,
      `${sanitizePluginDirSlug(pluginId)}-${nowTs}`,
    );
    renameSync(candidateDir, archivedPath);
    return {
      archived: true,
      archivedPath,
      ...(existing ? { origin: existing.origin } : {}),
    };
  }

  async reload(pluginsDir?: string, userPluginsDir?: string): Promise<PluginReloadSummary> {
    const targetBuiltinDir = pluginsDir ? path.resolve(pluginsDir) : this.pluginsDir;
    const targetUserDir = userPluginsDir ? path.resolve(userPluginsDir) : this.userPluginsDir;
    if (pluginsDir) {
      this.pluginsDir = targetBuiltinDir;
    }
    if (userPluginsDir) {
      this.userPluginsDir = targetUserDir;
    }
    if (!targetBuiltinDir && !targetUserDir) {
      return { loaded: [], removed: [], builtinCount: 0, userCount: 0 };
    }

    const loadedIds: string[] = [];
    const discoveredIds = new Set<string>();
    const builtinIds = new Set<string>();
    let builtinCount = 0;
    let userCount = 0;

    if (targetBuiltinDir) {
      const entryFiles = discoverPluginEntries(targetBuiltinDir);
      for (const entryPath of entryFiles) {
        const mtimeMs = Math.trunc(statSync(entryPath).mtimeMs);
        const url = `${pathToFileURL(entryPath).href}?v=${mtimeMs}`;
        const mod = (await import(url)) as Record<string, unknown>;
        const plugin = extractPluginFromModule(mod);
        if (!plugin) {
          continue;
        }
        discoveredIds.add(plugin.manifest.id);
        builtinIds.add(plugin.manifest.id);
        this.plugins.set(plugin.manifest.id, {
          plugin,
          loadKind: "builtin_dir",
          origin: "BUILTIN",
          removable: false,
          entryPath,
        });
        loadedIds.push(plugin.manifest.id);
        builtinCount += 1;
      }
    }

    if (targetUserDir) {
      const userEntries = discoverPluginEntries(targetUserDir);
      for (const entryPath of userEntries) {
        try {
          const source = readFileSync(entryPath, "utf8");
          const purityIssues = runStaticPurityChecks(source);
          if (purityIssues.length > 0) {
            continue;
          }
          const loaded = loadPluginFromTypeScriptSource(source);
          const plugin = loaded.plugin;
          if (!isTalariaPlugin(plugin)) {
            continue;
          }
          // Protect built-in plugins and manual built-in registrations from user shadowing
          const existing = this.plugins.get(plugin.manifest.id);
          if (builtinIds.has(plugin.manifest.id) || existing?.origin === "BUILTIN") {
            continue;
          }
          const packageDir = resolveUserPluginPackageDir(targetUserDir, entryPath);
          const meta = readUserPluginMeta(packageDir);
          const origin: PluginOrigin = meta?.origin ?? "HUMAN";
          discoveredIds.add(plugin.manifest.id);
          this.plugins.set(plugin.manifest.id, {
            plugin,
            loadKind: "user_dir",
            origin,
            removable: true,
            entryPath,
            packageDir,
          });
          loadedIds.push(plugin.manifest.id);
          userCount += 1;
        } catch {
          // Skip invalid user plugin entry without crashing reload
          continue;
        }
      }
    }

    const removedIds: string[] = [];
    for (const [id, entry] of this.plugins.entries()) {
      if (
        (entry.loadKind === "builtin_dir" || entry.loadKind === "user_dir") &&
        !discoveredIds.has(id)
      ) {
        this.plugins.delete(id);
        removedIds.push(id);
      }
    }

    return {
      loaded: loadedIds,
      removed: removedIds,
      builtinCount,
      userCount,
    };
  }
}
