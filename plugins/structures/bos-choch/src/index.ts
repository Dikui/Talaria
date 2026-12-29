import { assertDecimalStr, cmpDec, type DecimalStr } from "@talaria/types";
import {
  observeBosFollowThrough,
  detectMarketStructureBreaks,
  isBarVisibleInContext,
  type ChartOverlayPrimitive,
  type MarketStructureBreak,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_BOS_CHOCH_ID = "structure.bos-choch" as const;

export interface BosChochParams {
  readonly confirmBars?: number;
  readonly maxEvents?: number;
  readonly showFollowThrough?: boolean;
}

const DEFAULT_CONFIRM_BARS = 3;
const DEFAULT_MAX_EVENTS = 20;
const MIN_CONFIRM_BARS = 1;
const MAX_CONFIRM_BARS = 50;
const MIN_MAX_EVENTS = 1;
const MAX_MAX_EVENTS = 100;

export const BOS_CHOCH_MANIFEST: PluginManifest = {
  id: PLUGIN_BOS_CHOCH_ID,
  version: "0.2.0",
  kind: "structure",
  displayName: "BOS / CHoCH",
  description:
    "Lookahead-free Break of Structure (BOS) and Change of Character (CHoCH) derived from confirmed swing pivots.",
  paramsSchema: {
    confirmBars: {
      type: "integer",
      label: "Confirmation Bars",
      description: "Number of closed bars required on each side of a swing pivot.",
      defaultValue: DEFAULT_CONFIRM_BARS,
      min: MIN_CONFIRM_BARS,
      max: MAX_CONFIRM_BARS,
    },
    showFollowThrough: {
      type: "boolean",
      label: "Show 3-bar BOS follow-through",
      description: "Annotate the next three closes against the original level and previous close. No extra signals.",
      defaultValue: false,
    },
    maxEvents: {
      type: "integer",
      label: "Max Events",
      description: "Maximum number of most recent structure break overlays to display.",
      defaultValue: DEFAULT_MAX_EVENTS,
      min: MIN_MAX_EVENTS,
      max: MAX_MAX_EVENTS,
    },
  },
  signalsSchema: {
    bos_bullish: {
      label: "Bullish BOS",
      direction: "bullish",
      description:
        "Latest closed bar closes above a confirmed swing high in bullish or neutral structure.",
    },
    bos_bearish: {
      label: "Bearish BOS",
      direction: "bearish",
      description:
        "Latest closed bar closes below a confirmed swing low in bearish or neutral structure.",
    },
    choch_bullish: {
      label: "Bullish CHoCH",
      direction: "bullish",
      description:
        "Latest closed bar closes above a confirmed swing high, reversing bearish structure.",
    },
    choch_bearish: {
      label: "Bearish CHoCH",
      direction: "bearish",
      description:
        "Latest closed bar closes below a confirmed swing low, reversing bullish structure.",
    },
  },
  dataRequirements: {},
};

function validateIntParam(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got: ${value}`);
  }
}

function resolveAndValidateParams(params: BosChochParams = {}): {
  readonly confirmBars: number;
  readonly maxEvents: number;
} {
  if (params.showFollowThrough !== undefined && typeof params.showFollowThrough !== "boolean") {
    throw new TypeError("showFollowThrough must be boolean");
  }
  const confirmBars = params.confirmBars ?? DEFAULT_CONFIRM_BARS;
  const maxEvents = params.maxEvents ?? DEFAULT_MAX_EVENTS;
  validateIntParam("confirmBars", confirmBars, MIN_CONFIRM_BARS, MAX_CONFIRM_BARS);
  validateIntParam("maxEvents", maxEvents, MIN_MAX_EVENTS, MAX_MAX_EVENTS);
  return { confirmBars, maxEvents };
}

function formatBreakTitle(evt: MarketStructureBreak): string {
  const dirLabel = evt.direction === "bullish" ? "Bullish" : "Bearish";
  const kindLabel = evt.breakKind === "bos" ? "BOS" : "CHoCH";
  return `${dirLabel} ${kindLabel} (${evt.levelPrice})`;
}

function buildBreakOverlayKey(
  instrumentId: string,
  timeframe: string,
  evt: MarketStructureBreak,
): string {
  return `bos-choch:${evt.breakKind}-${evt.direction}:${instrumentId}:${timeframe}:${evt.pivotTs}:${evt.breakTs}`;
}

function buildBreakSignalName(
  evt: MarketStructureBreak,
): "bos_bullish" | "bos_bearish" | "choch_bullish" | "choch_bearish" {
  return `${evt.breakKind}_${evt.direction}`;
}

const ZERO = assertDecimalStr("0");

function signed(value: DecimalStr): string {
  return cmpDec(value, ZERO) > 0 ? `+${value}` : value;
}

export { observeBosFollowThrough };

export const bosChochPlugin: TalariaPlugin<BosChochParams, PluginComputedResult> = {
  manifest: BOS_CHOCH_MANIFEST,

  validateParams(params: BosChochParams = {}): void {
    resolveAndValidateParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: BosChochParams = {}): PluginComputedResult {
    const { confirmBars, maxEvents } = resolveAndValidateParams(params);

    const visibleClosedBars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (visibleClosedBars.length === 0) {
      return { overlays: [], signals: [] };
    }

    const breaks = detectMarketStructureBreaks(visibleClosedBars, confirmBars);
    const recentBreaks = breaks.length > maxEvents ? breaks.slice(-maxEvents) : breaks;

    const overlays: ChartOverlayPrimitive[] = recentBreaks.map((evt) => ({
      key: buildBreakOverlayKey(ctx.instrument.instrumentId, ctx.timeframe, evt),
      kind: "trendline",
      title: formatBreakTitle(evt),
      timeframe: ctx.timeframe,
      geometry: {
        kind: "trendline",
        start: { ts: evt.pivotTs, price: evt.levelPrice },
        end: { ts: evt.breakTs, price: evt.levelPrice },
        extendRight: false,
      },
    }));

    if (params.showFollowThrough) {
      for (const event of recentBreaks) {
        const key = buildBreakOverlayKey(ctx.instrument.instrumentId, ctx.timeframe, event);
        const observations = observeBosFollowThrough(visibleClosedBars, event, ctx.instrument.priceTick);
        for (const point of observations) {
          const text = `${point.step} ${point.state}`;
          overlays.push({
            key: `${key}:follow:${point.step}`,
            kind: "annotation",
            timeframe: ctx.timeframe,
            title: [
              formatBreakTitle(event),
              text,
              `boundary ${signed(point.boundary)}`,
              `body ${signed(point.body)}`,
              `progress ${signed(point.progress)}`,
              `retest ${signed(point.retestTicks)} ticks`,
            ].join(" · "),
            geometry: { kind: "annotation", anchor: { ts: point.tsEvent, price: point.extreme }, text },
          });
        }
      }
    }

    const latestBarTs = visibleClosedBars.reduce(
      (maxTs, bar) => (bar.tsEvent > maxTs ? bar.tsEvent : maxTs),
      visibleClosedBars[0]!.tsEvent,
    );
    const signals: PluginSignalEmission[] = [];
    for (const evt of breaks) {
      if (evt.breakTs !== latestBarTs) {
        continue;
      }
      const structureKey = buildBreakOverlayKey(ctx.instrument.instrumentId, ctx.timeframe, evt);
      signals.push({
        signalName: buildBreakSignalName(evt),
        tsEvent: latestBarTs,
        price: evt.breakClose,
        direction: evt.direction,
        metadata: {
          structureKind: "trendline",
          structureKey,
          breakKind: evt.breakKind,
          levelPrice: evt.levelPrice,
        },
      });
    }

    return { overlays, signals };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = bosChochPlugin;
export default bosChochPlugin;
