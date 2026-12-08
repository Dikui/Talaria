import { assertDecimalStr, cmpDec } from "@talaria/types";
import type {
  ChartOverlayPrimitive,
  PluginComputedResult,
  PluginManifest,
  PluginReadonlyContext,
  TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_SWING_KEY_LEVEL_ID = "structure.swing-key-level" as const;

export interface SwingKeyLevelParams {
  readonly confirmBars?: number;
  readonly maxLevels?: number;
}

const DEFAULT_CONFIRM_BARS = 3;
const DEFAULT_MAX_LEVELS = 12;
const MIN_CONFIRM_BARS = 1;
const MAX_CONFIRM_BARS = 50;
const MIN_MAX_LEVELS = 1;
const MAX_MAX_LEVELS = 100;

export const SWING_KEY_LEVEL_MANIFEST: PluginManifest = {
  id: PLUGIN_SWING_KEY_LEVEL_ID,
  version: "0.1.0",
  kind: "structure",
  displayName: "Swing Key Levels",
  description:
    "Lookahead-free confirmed swing high and swing low horizontal key levels.",
  paramsSchema: {
    confirmBars: {
      type: "integer",
      label: "Confirmation Bars",
      description: "Number of closed bars required on each side of a pivot.",
      defaultValue: DEFAULT_CONFIRM_BARS,
      min: MIN_CONFIRM_BARS,
      max: MAX_CONFIRM_BARS,
    },
    maxLevels: {
      type: "integer",
      label: "Max Levels",
      description: "Maximum number of most recent confirmed key levels to return.",
      defaultValue: DEFAULT_MAX_LEVELS,
      min: MIN_MAX_LEVELS,
      max: MAX_MAX_LEVELS,
    },
  },
  dataRequirements: {},
};

function validateIntParam(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got: ${value}`);
  }
}

export const swingKeyLevelPlugin: TalariaPlugin<SwingKeyLevelParams, PluginComputedResult> = {
  manifest: SWING_KEY_LEVEL_MANIFEST,

  compute(ctx: PluginReadonlyContext, params: SwingKeyLevelParams = {}): PluginComputedResult {
    const confirmBars = params.confirmBars ?? DEFAULT_CONFIRM_BARS;
    const maxLevels = params.maxLevels ?? DEFAULT_MAX_LEVELS;
    validateIntParam("confirmBars", confirmBars, MIN_CONFIRM_BARS, MAX_CONFIRM_BARS);
    validateIntParam("maxLevels", maxLevels, MIN_MAX_LEVELS, MAX_MAX_LEVELS);

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    const overlays: ChartOverlayPrimitive[] = [];

    for (let i = confirmBars; i + confirmBars < bars.length; i += 1) {
      const pivot = bars[i]!;
      const pivotHigh = assertDecimalStr(pivot.high);
      const pivotLow = assertDecimalStr(pivot.low);

      let isSwingHigh = true;
      let isSwingLow = true;

      for (let offset = -confirmBars; offset <= confirmBars; offset += 1) {
        if (offset === 0) continue;
        const neighbor = bars[i + offset]!;
        if (isSwingHigh && cmpDec(pivotHigh, assertDecimalStr(neighbor.high)) <= 0) {
          isSwingHigh = false;
        }
        if (isSwingLow && cmpDec(pivotLow, assertDecimalStr(neighbor.low)) >= 0) {
          isSwingLow = false;
        }
        if (!isSwingHigh && !isSwingLow) {
          break;
        }
      }

      if (isSwingHigh) {
        overlays.push({
          key: `swing-high:${ctx.instrument.instrumentId}:${ctx.timeframe}:${pivot.tsEvent}`,
          kind: "key_level",
          title: `Swing High (${pivotHigh})`,
          timeframe: ctx.timeframe,
          geometry: {
            kind: "key_level",
            price: pivotHigh,
            startTs: pivot.tsEvent,
          },
        });
      }

      if (isSwingLow) {
        overlays.push({
          key: `swing-low:${ctx.instrument.instrumentId}:${ctx.timeframe}:${pivot.tsEvent}`,
          kind: "key_level",
          title: `Swing Low (${pivotLow})`,
          timeframe: ctx.timeframe,
          geometry: {
            kind: "key_level",
            price: pivotLow,
            startTs: pivot.tsEvent,
          },
        });
      }
    }

    const bounded = overlays.length > maxLevels ? overlays.slice(-maxLevels) : overlays;
    return { overlays: bounded };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = swingKeyLevelPlugin;
export default swingKeyLevelPlugin;
