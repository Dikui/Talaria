import { evaluateIndicatorOperatorFromStrings } from "@talaria/classic-indicators";
import {
  resolveAlertSource,
  type AlertRule,
  type DataFoundationPort,
  type DecimalStr,
  type IndicatorAlertCondition,
  type IndicatorOperand,
  type MarketTickEvent,
  type PointInTimeView,
  type SnapshotPluginContextEntry,
  type Timeframe,
} from "@talaria/types";
import {
  createPluginReadonlyContext,
  resolveEffectivePluginDataRequirements,
  type PluginComputedResult,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";
import { isClassicPlugin } from "./classic-adapter.js";
import type { PluginRegistry } from "./plugin-registry.js";

export interface IndicatorRuleEvaluationMatch {
  readonly matched: boolean;
  readonly message: string;
  readonly pluginId?: string;
  readonly triggeredEntries: readonly SnapshotPluginContextEntry[];
}

export type AttachExtraTimeframeBarsFn = (
  baseView: PointInTimeView,
  instrumentId: string,
  cutoffTs: number,
  limitBars: number,
  extraTimeframesSet: ReadonlySet<Timeframe>,
  strictCutoff?: boolean,
) => Promise<PointInTimeView>;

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

function seriesInstanceCacheKey(pluginId: string, params: Readonly<Record<string, unknown>>): string {
  return `${pluginId}::${stableJsonKey(params)}`;
}

function describeOperand(operand: IndicatorOperand): string {
  switch (operand.kind) {
    case "constant":
      return operand.value;
    case "price":
      return `price.${operand.field}`;
    case "series":
      return `${operand.pluginId}.${operand.seriesKey}`;
  }
}

interface ComputedSeriesPair {
  readonly prev: DecimalStr | null;
  readonly curr: DecimalStr | null;
}

interface ValidatedSeriesSpec {
  readonly key: string;
  readonly plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>;
  readonly validatedParams: Record<string, unknown>;
}

/**
 * Evaluates all active `indicator_condition` AlertRules strictly on closed PIT bars
 * (`on_bar_close`) using rule-owned independent `params` and 9-decimal rounding comparison.
 * Never reads `CoreStateStore` plugin/chart configs so UI edits never affect active alert rules.
 */
export async function evaluateIndicatorAlertRules(input: {
  readonly rules: readonly AlertRule[];
  readonly tick: MarketTickEvent;
  readonly registry: PluginRegistry;
  readonly dataFoundation: DataFoundationPort;
  readonly attachExtraTimeframeBars: AttachExtraTimeframeBarsFn;
  readonly defaultLimitBars: number;
}): Promise<ReadonlyMap<string, IndicatorRuleEvaluationMatch>> {
  const results = new Map<string, IndicatorRuleEvaluationMatch>();
  const indicatorRules = input.rules.filter(
    (rule): rule is AlertRule & { readonly condition: IndicatorAlertCondition } =>
      rule.condition.kind === "indicator_condition",
  );

  if (indicatorRules.length === 0 || !input.tick.isBarClosed) {
    return results;
  }

  // Deduplicate unique (pluginId, params) computations across all rules while staying
  // strictly isolated from CoreStateStore plugin configs.
  const specByKey = new Map<string, ValidatedSeriesSpec>();
  const failedSpecKeys = new Set<string>();

  const registerSeriesOperand = (operand: IndicatorOperand): void => {
    if (operand.kind !== "series") return;
    const key = seriesInstanceCacheKey(operand.pluginId, operand.params);
    if (specByKey.has(key) || failedSpecKeys.has(key)) return;
    const plugin = input.registry.get(operand.pluginId);
    if (!plugin) {
      failedSpecKeys.add(key);
      return;
    }
    try {
      const validatedParams = input.registry.validateParams(operand.pluginId, operand.params);
      specByKey.set(key, { key, plugin, validatedParams });
    } catch {
      failedSpecKeys.add(key);
    }
  };

  for (const rule of indicatorRules) {
    registerSeriesOperand(rule.condition.lhs);
    registerSeriesOperand(rule.condition.rhs);
  }

  const extraTimeframesSet = new Set<Timeframe>();
  let needDerivatives = false;
  let needLiquidations = false;
  let needOrderBook = false;
  const computableSpecs: ValidatedSeriesSpec[] = [];

  for (const spec of specByKey.values()) {
    try {
      const reqs = resolveEffectivePluginDataRequirements(
        spec.plugin,
        spec.validatedParams,
        input.tick.timeframe,
      );
      for (const extraTf of reqs?.extraTimeframes ?? []) {
        if (extraTf !== input.tick.timeframe) {
          extraTimeframesSet.add(extraTf);
        }
      }
      if (reqs === undefined) {
        needDerivatives = true;
        needLiquidations = true;
        needOrderBook = true;
      } else {
        if ((reqs.derivativeKinds?.length ?? 0) > 0) {
          needDerivatives = true;
        }
        if (reqs.microstructureKinds?.includes("liquidations")) {
          needLiquidations = true;
        }
        if (reqs.microstructureKinds?.includes("orderbook_summary")) {
          needOrderBook = true;
        }
      }
      computableSpecs.push(spec);
    } catch {
      failedSpecKeys.add(spec.key);
    }
  }

  const baseView = await input.dataFoundation.queryPit({
    instrumentId: input.tick.instrumentId,
    timeframe: input.tick.timeframe,
    cutoffTs: input.tick.tsAvailable,
    limitBars: input.defaultLimitBars,
    includeDerivatives: needDerivatives,
    includeLiquidations: needLiquidations,
    includeOrderBookSummaries: needOrderBook,
    strictCutoff: true,
  });

  // If the closed tick bar has not yet been mirrored into a test fake's store,
  // include it only if it is genuinely closed and within cutoffTs.
  const hasTickBarInBase = baseView.bars.some((b) => b.tsEvent === input.tick.tsEvent);
  const viewWithTick =
    !hasTickBarInBase &&
    input.tick.bar.isClosed &&
    input.tick.bar.tsAvailable <= input.tick.tsAvailable &&
    (baseView.bars.length === 0 ||
      input.tick.tsEvent > baseView.bars[baseView.bars.length - 1]!.tsEvent)
      ? { ...baseView, bars: [...baseView.bars, input.tick.bar] }
      : baseView;

  const view = await input.attachExtraTimeframeBars(
    viewWithTick,
    input.tick.instrumentId,
    input.tick.tsAvailable,
    input.defaultLimitBars,
    extraTimeframesSet,
    true,
  );
  const ctx = createPluginReadonlyContext(view);

  const currIdx = ctx.bars.findIndex((b) => b.tsEvent === input.tick.tsEvent);
  if (currIdx < 0) {
    return results;
  }
  const currBar = ctx.bars[currIdx]!;
  const prevBar = currIdx > 0 ? ctx.bars[currIdx - 1] : undefined;

  // Map: specKey -> seriesKey -> { prev, curr }
  const computedBySpecKey = new Map<string, ReadonlyMap<string, ComputedSeriesPair>>();
  for (const spec of computableSpecs) {
    try {
      const computed = spec.plugin.compute(ctx, spec.validatedParams);
      const seriesValues = new Map<string, ComputedSeriesPair>();
      for (const [seriesKey, points] of Object.entries(computed.series ?? {})) {
        let prevVal: DecimalStr | null = null;
        let currVal: DecimalStr | null = null;
        for (const pt of points) {
          if (prevBar !== undefined && pt.tsEvent === prevBar.tsEvent) {
            prevVal = pt.value;
          } else if (pt.tsEvent === currBar.tsEvent) {
            currVal = pt.value;
          }
        }
        seriesValues.set(seriesKey, { prev: prevVal, curr: currVal });
      }
      computedBySpecKey.set(spec.key, seriesValues);
    } catch {
      failedSpecKeys.add(spec.key);
    }
  }

  const resolveOperandValues = (
    operand: IndicatorOperand,
  ): { readonly ok: boolean; readonly prev: string | null; readonly curr: string | null } => {
    switch (operand.kind) {
      case "constant":
        return { ok: true, prev: operand.value, curr: operand.value };
      case "price":
        return {
          ok: true,
          prev: prevBar ? prevBar[operand.field] : null,
          curr: currBar[operand.field],
        };
      case "series": {
        const key = seriesInstanceCacheKey(operand.pluginId, operand.params);
        if (failedSpecKeys.has(key)) {
          return { ok: false, prev: null, curr: null };
        }
        const seriesMap = computedBySpecKey.get(key);
        const pair = seriesMap?.get(operand.seriesKey);
        if (!pair) {
          return { ok: false, prev: null, curr: null };
        }
        return { ok: true, prev: pair.prev, curr: pair.curr };
      }
    }
  };

  const buildTriggeredEntry = (
    operand: IndicatorOperand,
    instanceId: string,
    rule: AlertRule,
  ): SnapshotPluginContextEntry | null => {
    if (operand.kind !== "series") return null;
    const key = seriesInstanceCacheKey(operand.pluginId, operand.params);
    const spec = specByKey.get(key);
    if (!spec) return null;
    const isClassic = isClassicPlugin(spec.plugin);
    return {
      pluginId: spec.plugin.manifest.id,
      instanceId,
      version: spec.plugin.manifest.version,
      enabled: true,
      params: spec.validatedParams,
      ...(isClassic ? { classic: true } : {}),
      displayName: spec.plugin.manifest.displayName,
      source: resolveAlertSource(rule),
    };
  };

  for (const rule of indicatorRules) {
    const cond = rule.condition;
    const lhsVals = resolveOperandValues(cond.lhs);
    const rhsVals = resolveOperandValues(cond.rhs);
    if (!lhsVals.ok || !rhsVals.ok) {
      results.set(rule.alertId, {
        matched: false,
        message: "",
        triggeredEntries: [],
      });
      continue;
    }

    const matched = evaluateIndicatorOperatorFromStrings(
      cond.op,
      lhsVals.prev,
      rhsVals.prev,
      lhsVals.curr,
      rhsVals.curr,
    );
    if (!matched) {
      results.set(rule.alertId, {
        matched: false,
        message: "",
        triggeredEntries: [],
      });
      continue;
    }

    const triggeredEntries: SnapshotPluginContextEntry[] = [];
    const lhsEntry = buildTriggeredEntry(cond.lhs, `alert:${rule.alertId}:lhs`, rule);
    if (lhsEntry) triggeredEntries.push(lhsEntry);
    const rhsEntry = buildTriggeredEntry(cond.rhs, `alert:${rule.alertId}:rhs`, rule);
    if (rhsEntry) triggeredEntries.push(rhsEntry);

    const primaryPluginId =
      cond.lhs.kind === "series"
        ? cond.lhs.pluginId
        : cond.rhs.kind === "series"
          ? cond.rhs.pluginId
          : undefined;

    results.set(rule.alertId, {
      matched: true,
      message: `Indicator condition triggered: ${describeOperand(cond.lhs)} ${cond.op} ${describeOperand(cond.rhs)} (lhs=${lhsVals.curr}, rhs=${rhsVals.curr})`,
      ...(primaryPluginId !== undefined ? { pluginId: primaryPluginId } : {}),
      triggeredEntries,
    });
  }

  return results;
}
