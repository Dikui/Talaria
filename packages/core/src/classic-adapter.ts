import {
  classicSpecs,
  describeClassicInputs,
  describeClassicSeriesSchema,
  evaluateClassicSpecFromStrings,
  resolveClassicMessageText,
  type ClassicIndicatorSpec,
  type StringBarInput,
} from "@talaria/classic-indicators";
import { assertDecimalStr, type BarRecord, type PluginSeriesRenderMeta } from "@talaria/types";
import type {
  ChartOverlayPrimitive,
  ParamFieldSpec,
  PluginComputedResult,
  PluginManifest,
  PluginReadonlyContext,
  PluginSeriesPoint,
  PluginSeriesSpec,
  TalariaPlugin,
} from "@talaria/plugin-sdk";

export const CLASSIC_PLUGIN_ID_PREFIX = "classic." as const;
export const CLASSIC_ADAPTER_VERSION = "0.1.0" as const;

/**
 * Physical exceptions per ADR-0011:
 * - `volume`: objective market data fact (市场数据), not a derived study
 * - `vpvr`: viewport-coupled visual tool (headless daemon has no screen zoom viewport)
 * - `correlation-coefficient` / `correlation-log`: dual-symbol exception until cross-symbol core feeds exist
 */
export const EXCLUDED_CLASSIC_SPEC_TYPES = new Set<string>([
  "volume",
  "vpvr",
  "correlation-coefficient",
  "correlation-log",
]);

/**
 * Classic studies classified as `kind: "structure"` in Deterministic Core.
 * All remaining single-symbol classic studies are classified as `kind: "indicator"`.
 */
export const CLASSIC_STRUCTURE_SPEC_TYPES = new Set<string>([
  "pivot-points",
  "52-week-high-low",
  "zigzag",
  "williams-fractal",
]);

export type ClassicAdaptedManifest = PluginManifest & {
  readonly classic: true;
};

export interface ClassicAdaptedPlugin
  extends TalariaPlugin<Record<string, unknown>, PluginComputedResult> {
  readonly manifest: ClassicAdaptedManifest;
  readonly classicSpec: ClassicIndicatorSpec;
  resolveSeriesSchema(params?: Readonly<Record<string, unknown>>): Readonly<Record<string, PluginSeriesRenderMeta>>;
}

export function toClassicPluginId(specType: string): string {
  return `${CLASSIC_PLUGIN_ID_PREFIX}${specType}`;
}

export function fromClassicPluginId(pluginId: string): string | null {
  if (!pluginId.startsWith(CLASSIC_PLUGIN_ID_PREFIX)) {
    return null;
  }
  const specType = pluginId.slice(CLASSIC_PLUGIN_ID_PREFIX.length);
  return specType.length > 0 ? specType : null;
}

export function isClassicPluginId(pluginId: string): boolean {
  return pluginId.startsWith(CLASSIC_PLUGIN_ID_PREFIX);
}

export function isClassicPlugin(
  plugin: Pick<TalariaPlugin<Record<string, unknown>, PluginComputedResult>, "manifest">,
): boolean {
  const manifestWithClassic = plugin.manifest as { readonly classic?: boolean; readonly id: string };
  return manifestWithClassic.classic === true || isClassicPluginId(manifestWithClassic.id);
}

export function isExcludedClassicSpecType(specType: string): boolean {
  return EXCLUDED_CLASSIC_SPEC_TYPES.has(specType);
}

function buildParamsSchema(spec: ClassicIndicatorSpec): Readonly<Record<string, ParamFieldSpec>> {
  const descriptors = describeClassicInputs(spec);
  const schema: Record<string, ParamFieldSpec> = {};
  for (const desc of descriptors) {
    switch (desc.kind) {
      case "integer":
        schema[desc.key] = {
          type: "integer",
          label: desc.label,
          ...(desc.description !== undefined ? { description: desc.description } : {}),
          defaultValue: desc.defaultValue as number,
          ...(desc.minInt !== undefined ? { min: desc.minInt } : {}),
          ...(desc.maxInt !== undefined ? { max: desc.maxInt } : {}),
        };
        break;
      case "decimal":
        schema[desc.key] = {
          type: "decimal",
          label: desc.label,
          ...(desc.description !== undefined ? { description: desc.description } : {}),
          defaultValue: assertDecimalStr(desc.defaultValue),
          ...(desc.minDec !== undefined ? { min: assertDecimalStr(desc.minDec) } : {}),
          ...(desc.maxDec !== undefined ? { max: assertDecimalStr(desc.maxDec) } : {}),
        };
        break;
      case "boolean":
        schema[desc.key] = {
          type: "boolean",
          label: desc.label,
          ...(desc.description !== undefined ? { description: desc.description } : {}),
          defaultValue: Boolean(desc.defaultValue),
        };
        break;
      case "enum":
        schema[desc.key] = {
          type: "enum",
          label: desc.label,
          ...(desc.description !== undefined ? { description: desc.description } : {}),
          defaultValue: String(desc.defaultValue),
          options: desc.options ?? [],
        };
        break;
      case "string":
        schema[desc.key] = {
          type: "string",
          label: desc.label,
          ...(desc.description !== undefined ? { description: desc.description } : {}),
          defaultValue: String(desc.defaultValue),
        };
        break;
    }
  }
  return schema;
}

function toPluginSeriesSchema(
  raw: ReturnType<typeof describeClassicSeriesSchema>,
): Record<string, PluginSeriesSpec> {
  const schema: Record<string, PluginSeriesSpec> = {};
  for (const [key, entry] of Object.entries(raw)) {
    schema[key] = {
      label: entry.label,
      pane: entry.pane,
      ...(entry.style !== undefined ? { style: entry.style } : {}),
    };
  }
  return schema;
}

/**
 * Wraps a single-symbol `ClassicIndicatorSpec` into a lazy, PIT-pure `TalariaPlugin`.
 */
export function createClassicIndicatorPlugin(spec: ClassicIndicatorSpec): ClassicAdaptedPlugin {
  if (isExcludedClassicSpecType(spec.type)) {
    throw new Error(`Classic indicator '${spec.type}' is excluded by ADR-0011 physical exceptions`);
  }

  const pluginId = toClassicPluginId(spec.type);
  const displayName = resolveClassicMessageText(spec.title);
  const kind = CLASSIC_STRUCTURE_SPEC_TYPES.has(spec.type) ? "structure" : "indicator";
  const paramsSchema = buildParamsSchema(spec);
  const defaultSeriesSchema = toPluginSeriesSchema(describeClassicSeriesSchema(spec));

  const manifest: ClassicAdaptedManifest = {
    id: pluginId,
    version: CLASSIC_ADAPTER_VERSION,
    kind,
    displayName,
    classic: true,
    paramsSchema,
    ...(Object.keys(defaultSeriesSchema).length > 0 ? { seriesSchema: defaultSeriesSchema } : {}),
    dataRequirements: {},
  };

  return {
    manifest,
    classicSpec: spec,

    resolveSeriesSchema(
      params: Readonly<Record<string, unknown>> = {},
    ): Readonly<Record<string, PluginSeriesRenderMeta>> {
      return toPluginSeriesSchema(describeClassicSeriesSchema(spec, params));
    },

    compute(
      ctx: PluginReadonlyContext,
      params: Record<string, unknown> = {},
    ): PluginComputedResult {
      // Strictly evaluate on closed PIT bars only; never read unclosed forming bars.
      const closedBars: readonly BarRecord[] = ctx.bars
        .filter(
          (bar) =>
            bar.isClosed &&
            (ctx.useSourceTsAvailable
              ? (bar.sourceTsAvailable ?? bar.tsAvailable)
              : bar.tsAvailable) <= ctx.cutoffTs,
        )
        .slice()
        .sort((a, b) => a.tsEvent - b.tsEvent);

      if (closedBars.length === 0) {
        return { series: {}, overlays: [] };
      }

      const barByTs = new Map<number, BarRecord>();
      const stringBars: StringBarInput[] = [];
      for (const bar of closedBars) {
        barByTs.set(bar.tsEvent, bar);
        stringBars.push({
          time: bar.tsEvent,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
        });
      }

      const evaluated = evaluateClassicSpecFromStrings(spec, stringBars, params);
      const series: Record<string, readonly PluginSeriesPoint[]> = {};
      for (const plot of evaluated.plots) {
        const points: PluginSeriesPoint[] = new Array<PluginSeriesPoint>(closedBars.length);
        for (let i = 0; i < closedBars.length; i += 1) {
          const val = plot.values[i] ?? null;
          points[i] = {
            tsEvent: closedBars[i]!.tsEvent,
            value: val !== null ? assertDecimalStr(val) : null,
          };
        }
        series[plot.key] = points;
      }

      const overlays: ChartOverlayPrimitive[] = [];
      for (const poly of evaluated.polylines) {
        for (let i = 1; i < poly.points.length; i += 1) {
          const a = poly.points[i - 1]!;
          const b = poly.points[i]!;
          const startTs = a.xloc === "bar_time" ? a.x : closedBars[a.x]?.tsEvent;
          const endTs = b.xloc === "bar_time" ? b.x : closedBars[b.x]?.tsEvent;
          if (startTs === undefined || endTs === undefined) continue;
          overlays.push({
            key: poly.points.length === 2 ? poly.key : `${poly.key}:${i}`,
            kind: "trendline",
            title: `${displayName} (${poly.key})`,
            timeframe: ctx.timeframe,
            geometry: {
              kind: "trendline",
              start: { ts: startTs, price: assertDecimalStr(a.price) },
              end: { ts: endTs, price: assertDecimalStr(b.price) },
              extendRight: false,
            },
          });
        }
      }

      for (const marker of evaluated.markers) {
        const bar = barByTs.get(marker.time);
        if (!bar) continue;
        const priceStr =
          marker.position === "aboveBar"
            ? bar.high
            : marker.position === "belowBar"
              ? bar.low
              : bar.close;
        const labelText =
          marker.text ?? (marker.position === "aboveBar" ? "Fractal High" : "Fractal Low");
        overlays.push({
          key: `${spec.type}:${marker.position}:${marker.time}`,
          kind: "annotation",
          title: labelText,
          timeframe: ctx.timeframe,
          geometry: {
            kind: "annotation",
            anchor: {
              ts: marker.time,
              price: assertDecimalStr(priceStr),
            },
            text: labelText,
          },
        });
      }

      return {
        ...(Object.keys(series).length > 0 ? { series } : {}),
        ...(overlays.length > 0 ? { overlays } : {}),
      };
    },

    describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
      return output.overlays ?? [];
    },
  };
}

let cachedClassicPlugins: readonly ClassicAdaptedPlugin[] | null = null;

/**
 * Returns the cached list of all single-symbol classic indicator plugins (~102 studies),
 * excluding `volume`, `vpvr`, `correlation-coefficient`, and `correlation-log`.
 */
export function getClassicAdaptedPlugins(): readonly ClassicAdaptedPlugin[] {
  if (cachedClassicPlugins === null) {
    cachedClassicPlugins = classicSpecs
      .filter((spec) => !isExcludedClassicSpecType(spec.type))
      .map((spec) => createClassicIndicatorPlugin(spec));
  }
  return cachedClassicPlugins;
}
