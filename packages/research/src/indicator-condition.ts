import { evaluateIndicatorOperatorFromStrings } from "@talaria/classic-indicators";
import type { ClassicAdaptedPlugin, PluginRegistry } from "@talaria/core";
import type {
  PluginComputedResult,
  PluginKind,
  PluginReadonlyContext,
  TalariaPlugin,
} from "@talaria/plugin-sdk";
import {
  IndicatorAlertConditionSchema,
  type BarRecord,
  type IndicatorAlertCondition,
  type IndicatorOperand,
} from "@talaria/types";

export const FALLBACK_INDICATOR_CONDITION_PLUGIN_ID = "indicator_condition" as const;

export interface ValidatedConditionSeriesSpec {
  readonly specKey: string;
  readonly plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>;
  readonly params: Record<string, unknown>;
}

export interface ResolvedConditionEntry {
  readonly condition: IndicatorAlertCondition;
  readonly conditionKey: string;
  readonly title: string;
  readonly primaryPluginId: string;
  readonly primaryPluginKind: PluginKind;
  readonly lhsSpecKey?: string;
  readonly rhsSpecKey?: string;
}

export interface ResolvedIndicatorConditionsPlan {
  readonly entries: readonly ResolvedConditionEntry[];
  readonly uniqueSeriesSpecs: readonly ValidatedConditionSeriesSpec[];
}

export interface MatchedIndicatorCondition {
  readonly entry: ResolvedConditionEntry;
  readonly lhsCurr: string | null;
  readonly rhsCurr: string | null;
}

function stableJsonKey(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonKey(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `{${keys
      .filter((k) => rec[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableJsonKey(rec[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Computes a deterministic cache key for a `(pluginId, params)` execution instance
 * so multiple parameterizations of the same indicator never collide.
 */
export function seriesInstanceCacheKey(
  pluginId: string,
  params: Readonly<Record<string, unknown>>,
): string {
  return `${pluginId}::${stableJsonKey(params)}`;
}

/**
 * Formats a concise human-readable label for an `IndicatorOperand`.
 */
export function describeIndicatorOperand(operand: IndicatorOperand): string {
  switch (operand.kind) {
    case "constant":
      return operand.value;
    case "price":
      return `price.${operand.field}`;
    case "series":
      return `${operand.pluginId}.${operand.seriesKey}`;
  }
}

function formatCanonicalOperand(
  operand: IndicatorOperand,
  validatedParams?: Readonly<Record<string, unknown>>,
): string {
  switch (operand.kind) {
    case "constant":
      return operand.value;
    case "price":
      return `price.${operand.field}`;
    case "series":
      return `${operand.pluginId}.${operand.seriesKey}(${stableJsonKey(validatedParams ?? operand.params)})`;
  }
}

function validateSeriesOperand(
  registry: PluginRegistry,
  operand: Extract<IndicatorOperand, { readonly kind: "series" }>,
  specMap: Map<string, ValidatedConditionSeriesSpec>,
): ValidatedConditionSeriesSpec {
  const plugin = registry.get(operand.pluginId);
  if (!plugin) {
    throw new Error(`Unknown plugin: ${operand.pluginId}`);
  }
  const validatedParams = registry.validateParams(operand.pluginId, operand.params);
  const classicPlugin = plugin as Partial<ClassicAdaptedPlugin>;
  const seriesSchema =
    typeof classicPlugin.resolveSeriesSchema === "function"
      ? classicPlugin.resolveSeriesSchema(validatedParams)
      : plugin.manifest.seriesSchema;

  if (
    seriesSchema !== undefined &&
    Object.keys(seriesSchema).length > 0 &&
    !(operand.seriesKey in seriesSchema)
  ) {
    throw new Error(
      `Unknown seriesKey '${operand.seriesKey}' for plugin '${operand.pluginId}'`,
    );
  }

  const specKey = seriesInstanceCacheKey(operand.pluginId, validatedParams);
  let existing = specMap.get(specKey);
  if (!existing) {
    existing = { specKey, plugin, params: validatedParams };
    specMap.set(specKey, existing);
  }
  return existing;
}

/**
 * Validates and compiles `indicatorConditions` into a deduplicated execution plan
 * where every series operand owns its independent validated parameter snapshot.
 */
export function resolveIndicatorConditionsPlan(
  registry: PluginRegistry,
  rawConditions: readonly IndicatorAlertCondition[] = [],
): ResolvedIndicatorConditionsPlan {
  const specMap = new Map<string, ValidatedConditionSeriesSpec>();
  const seenKeys = new Map<string, number>();
  const entries: ResolvedConditionEntry[] = [];

  for (const raw of rawConditions) {
    const condition = IndicatorAlertConditionSchema.parse(raw);
    const lhsSpec =
      condition.lhs.kind === "series"
        ? validateSeriesOperand(registry, condition.lhs, specMap)
        : undefined;
    const rhsSpec =
      condition.rhs.kind === "series"
        ? validateSeriesOperand(registry, condition.rhs, specMap)
        : undefined;

    const lhsCanonical = formatCanonicalOperand(condition.lhs, lhsSpec?.params);
    const rhsCanonical = formatCanonicalOperand(condition.rhs, rhsSpec?.params);
    const baseKey = `indicator_condition:${lhsCanonical}:${condition.op}:${rhsCanonical}`;
    const dupCount = seenKeys.get(baseKey) ?? 0;
    seenKeys.set(baseKey, dupCount + 1);
    const conditionKey = dupCount === 0 ? baseKey : `${baseKey}#${dupCount + 1}`;

    const primarySpec = lhsSpec ?? rhsSpec;
    const primaryPluginId = primarySpec
      ? primarySpec.plugin.manifest.id
      : FALLBACK_INDICATOR_CONDITION_PLUGIN_ID;
    const primaryPluginKind: PluginKind = primarySpec
      ? primarySpec.plugin.manifest.kind
      : "indicator";

    entries.push({
      condition,
      conditionKey,
      title: `${lhsCanonical} ${condition.op} ${rhsCanonical}`,
      primaryPluginId,
      primaryPluginKind,
      ...(lhsSpec !== undefined ? { lhsSpecKey: lhsSpec.specKey } : {}),
      ...(rhsSpec !== undefined ? { rhsSpecKey: rhsSpec.specKey } : {}),
    });
  }

  return {
    entries,
    uniqueSeriesSpecs: Array.from(specMap.values()),
  };
}

function resolveSeriesPairValues(
  computed: PluginComputedResult,
  seriesKey: string,
  currTsEvent: number,
  prevTsEvent: number | undefined,
): { readonly prev: string | null; readonly curr: string | null } {
  const points = computed.series?.[seriesKey];
  if (!points) {
    return { prev: null, curr: null };
  }
  let prev: string | null = null;
  let curr: string | null = null;
  for (const pt of points) {
    if (prevTsEvent !== undefined && pt.tsEvent === prevTsEvent) {
      prev = pt.value;
    } else if (pt.tsEvent === currTsEvent) {
      curr = pt.value;
    }
  }
  return { prev, curr };
}

function resolveOperandBarValues(
  operand: IndicatorOperand,
  specKey: string | undefined,
  currBar: BarRecord,
  prevBar: BarRecord | undefined,
  computedCache: ReadonlyMap<string, PluginComputedResult>,
): { readonly prev: string | null; readonly curr: string | null } {
  switch (operand.kind) {
    case "constant":
      return { prev: operand.value, curr: operand.value };
    case "price":
      return {
        prev: prevBar ? prevBar[operand.field] : null,
        curr: currBar[operand.field],
      };
    case "series": {
      if (!specKey) {
        return { prev: null, curr: null };
      }
      const computed = computedCache.get(specKey);
      if (!computed) {
        return { prev: null, curr: null };
      }
      return resolveSeriesPairValues(
        computed,
        operand.seriesKey,
        currBar.tsEvent,
        prevBar?.tsEvent,
      );
  }
}
}

/**
 * Evaluates all resolved `indicator_condition` rules strictly `on_bar_close` for a
 * single closed PIT bar using the shared 9-decimal comparison & crossing engine.
 */
export function evaluateIndicatorConditionsOnBar(input: {
  readonly plan: ResolvedIndicatorConditionsPlan;
  readonly ctx: PluginReadonlyContext;
  readonly currBar: BarRecord;
  readonly prevBar: BarRecord | undefined;
  readonly computedCache: Map<string, PluginComputedResult>;
}): MatchedIndicatorCondition[] {
  const { plan, ctx, currBar, prevBar, computedCache } = input;
  if (plan.entries.length === 0 || !currBar.isClosed) {
    return [];
  }

  for (const spec of plan.uniqueSeriesSpecs) {
    if (!computedCache.has(spec.specKey)) {
      computedCache.set(spec.specKey, spec.plugin.compute(ctx, spec.params));
    }
  }

  const matched: MatchedIndicatorCondition[] = [];
  for (const entry of plan.entries) {
    const lhsVals = resolveOperandBarValues(
      entry.condition.lhs,
      entry.lhsSpecKey,
      currBar,
      prevBar,
      computedCache,
    );
    const rhsVals = resolveOperandBarValues(
      entry.condition.rhs,
      entry.rhsSpecKey,
      currBar,
      prevBar,
      computedCache,
    );

    const isHit = evaluateIndicatorOperatorFromStrings(
      entry.condition.op,
      lhsVals.prev,
      rhsVals.prev,
      lhsVals.curr,
      rhsVals.curr,
    );
    if (isHit) {
      matched.push({
        entry,
        lhsCurr: lhsVals.curr,
        rhsCurr: rhsVals.curr,
      });
    }
  }
  return matched;
}
