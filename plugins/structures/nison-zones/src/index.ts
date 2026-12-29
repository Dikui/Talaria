import { Decimal } from "decimal.js";
import { assertDecimalStr, cmpDec, type BarRecord, type DecimalStr } from "@talaria/types";
import {
  isBarVisibleInContext,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_NISON_ZONES_ID = "structure.nison-zones" as const;

export type NisonMarketMode = "continuous_24x7" | "strict_gap";

export interface NisonZonesParams {
  readonly marketMode?: NisonMarketMode;
  readonly enableLongBodyZones?: boolean;
  readonly enableWindows?: boolean;
  readonly bodyLookback?: number;
  readonly longBodyMult?: DecimalStr;
  readonly minBodyRangeRatio?: DecimalStr;
  readonly minAtrMult?: DecimalStr;
  readonly atrLength?: number;
  readonly minWindowPct?: DecimalStr;
  readonly onlyActive?: boolean;
  readonly maxActiveZones?: number;
  readonly maxDormantZones?: number;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const TWO = new FinDecimal("2");
const HUNDRED = new FinDecimal("100");
const MIN_WARMUP_BARS = 5;

const DEFAULT_MARKET_MODE: NisonMarketMode = "continuous_24x7";
const DEFAULT_ENABLE_LONG_BODY_ZONES = true;
const DEFAULT_ENABLE_WINDOWS = false;
const DEFAULT_BODY_LOOKBACK = 20;
const DEFAULT_LONG_BODY_MULT = assertDecimalStr("3.0");
const DEFAULT_MIN_BODY_RANGE_RATIO = assertDecimalStr("0.65");
const DEFAULT_MIN_ATR_MULT = assertDecimalStr("0.8");
const DEFAULT_ATR_LENGTH = 14;
const DEFAULT_MIN_WINDOW_PCT = assertDecimalStr("0.1");
const DEFAULT_ONLY_ACTIVE = false;
const DEFAULT_MAX_ACTIVE_ZONES = 12;
const DEFAULT_MAX_DORMANT_ZONES = 4;

interface ResolvedNisonZonesParams {
  readonly marketMode: NisonMarketMode;
  readonly enableLongBodyZones: boolean;
  readonly enableWindows: boolean;
  readonly bodyLookback: number;
  readonly longBodyMult: InstanceType<typeof FinDecimal>;
  readonly minBodyRangeRatio: InstanceType<typeof FinDecimal>;
  readonly minAtrMult: InstanceType<typeof FinDecimal>;
  readonly atrLength: number;
  readonly minWindowPct: InstanceType<typeof FinDecimal>;
  readonly onlyActive: boolean;
  readonly maxActiveZones: number;
  readonly maxDormantZones: number;
}

interface ZoneEntry {
  readonly id: string;
  readonly kind: "long_white" | "long_black" | "rising_window" | "falling_window";
  readonly direction: "bullish" | "bearish";
  readonly lowerPrice: DecimalStr;
  readonly upperPrice: DecimalStr;
  readonly startTs: number;
  readonly originIndex: number;
  readonly isMercedesWindow: boolean;
  endTs?: number;
  threeBarConfirmed?: boolean;
}

function validateInt(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got: ${value}`);
  }
}

function validateDec(
  name: string,
  raw: DecimalStr,
  minStr: string,
  maxStr: string,
): InstanceType<typeof FinDecimal> {
  const normalized = assertDecimalStr(raw);
  const val = new FinDecimal(normalized);
  if (val.lt(minStr) || val.gt(maxStr)) {
    throw new RangeError(`${name} must be between ${minStr} and ${maxStr}, got: ${normalized}`);
  }
  return val;
}

function resolveParams(params: NisonZonesParams = {}): ResolvedNisonZonesParams {
  const marketMode = params.marketMode ?? DEFAULT_MARKET_MODE;
  if (marketMode !== "continuous_24x7" && marketMode !== "strict_gap") {
    throw new RangeError(`marketMode must be continuous_24x7 or strict_gap, got: ${String(marketMode)}`);
  }
  const enableLongBodyZones = params.enableLongBodyZones ?? DEFAULT_ENABLE_LONG_BODY_ZONES;
  const enableWindows = params.enableWindows ?? DEFAULT_ENABLE_WINDOWS;
  const bodyLookback = params.bodyLookback ?? DEFAULT_BODY_LOOKBACK;
  const atrLength = params.atrLength ?? DEFAULT_ATR_LENGTH;
  const onlyActive = params.onlyActive ?? DEFAULT_ONLY_ACTIVE;
  const maxActiveZones = params.maxActiveZones ?? DEFAULT_MAX_ACTIVE_ZONES;
  const maxDormantZones = params.maxDormantZones ?? DEFAULT_MAX_DORMANT_ZONES;

  validateInt("bodyLookback", bodyLookback, 5, 100);
  validateInt("atrLength", atrLength, 5, 50);
  validateInt("maxActiveZones", maxActiveZones, 1, 50);
  validateInt("maxDormantZones", maxDormantZones, 0, 50);

  const longBodyMult = validateDec(
    "longBodyMult",
    params.longBodyMult ?? DEFAULT_LONG_BODY_MULT,
    "1.5",
    "10",
  );
  const minBodyRangeRatio = validateDec(
    "minBodyRangeRatio",
    params.minBodyRangeRatio ?? DEFAULT_MIN_BODY_RANGE_RATIO,
    "0.3",
    "0.95",
  );
  const minAtrMult = validateDec(
    "minAtrMult",
    params.minAtrMult ?? DEFAULT_MIN_ATR_MULT,
    "0",
    "5",
  );
  const minWindowPct = validateDec(
    "minWindowPct",
    params.minWindowPct ?? DEFAULT_MIN_WINDOW_PCT,
    "0",
    "20",
  );

  return {
    marketMode,
    enableLongBodyZones,
    enableWindows,
    bodyLookback,
    longBodyMult,
    minBodyRangeRatio,
    minAtrMult,
    atrLength,
    minWindowPct,
    onlyActive,
    maxActiveZones,
    maxDormantZones,
  };
}

function formatDec(val: InstanceType<typeof FinDecimal>): DecimalStr {
  return assertDecimalStr(val.isZero() ? "0" : val.toFixed());
}

function computeBarMetrics(bars: readonly BarRecord[]): {
  readonly bodies: readonly InstanceType<typeof FinDecimal>[];
  readonly trueRanges: readonly InstanceType<typeof FinDecimal>[];
} {
  const bodies: InstanceType<typeof FinDecimal>[] = [];
  const trueRanges: InstanceType<typeof FinDecimal>[] = [];

  for (let i = 0; i < bars.length; i += 1) {
    const cur = bars[i]!;
    const o = new FinDecimal(assertDecimalStr(cur.open));
    const h = new FinDecimal(assertDecimalStr(cur.high));
    const l = new FinDecimal(assertDecimalStr(cur.low));
    const c = new FinDecimal(assertDecimalStr(cur.close));

    bodies.push(c.minus(o).abs());
    const hl = h.minus(l);
    if (i === 0) {
      trueRanges.push(hl);
    } else {
      const prevClose = new FinDecimal(assertDecimalStr(bars[i - 1]!.close));
      const hc = h.minus(prevClose).abs();
      const lc = l.minus(prevClose).abs();
      trueRanges.push(Decimal.max(hl, hc, lc));
    }
  }

  return { bodies, trueRanges };
}

function priorMean(
  values: readonly InstanceType<typeof FinDecimal>[],
  index: number,
  lookback: number,
): InstanceType<typeof FinDecimal> | null {
  if (index < MIN_WARMUP_BARS) {
    return null;
  }
  const start = Math.max(0, index - lookback);
  const count = index - start;
  if (count < MIN_WARMUP_BARS) {
    return null;
  }
  let acc = new FinDecimal("0");
  for (let k = start; k < index; k += 1) {
    acc = acc.plus(values[k]!);
  }
  return acc.dividedBy(String(count));
}

export const NISON_ZONES_MANIFEST: PluginManifest = {
  id: PLUGIN_NISON_ZONES_ID,
  version: "0.1.0",
  kind: "structure",
  displayName: "Nison Long-Body Zones & Windows",
  description:
    "Steve Nison long-body 50% midpoint support/resistance zones and optional gap windows, invalidated strictly on closed-bar breach.",
  paramsSchema: {
    marketMode: {
      type: "enum",
      label: "Market Mode",
      description: "continuous_24x7 for crypto perpetuals/spot; strict_gap for stocks/futures with session gaps.",
      defaultValue: DEFAULT_MARKET_MODE,
      options: ["continuous_24x7", "strict_gap"],
    },
    enableLongBodyZones: {
      type: "boolean",
      label: "Long-Body 50% Zones",
      description: "Plot support/resistance zones from long white/black candle midpoints to extremes.",
      defaultValue: DEFAULT_ENABLE_LONG_BODY_ZONES,
    },
    enableWindows: {
      type: "boolean",
      label: "Gap Windows & Three-Windows",
      description: "Plot rising/falling windows (gaps) and track 3-bar/3-window signals (off by default for 24/7 markets).",
      defaultValue: DEFAULT_ENABLE_WINDOWS,
    },
    bodyLookback: {
      type: "integer",
      label: "Body Lookback Bars",
      description: "Number of prior closed bars used to compute average candle body size.",
      defaultValue: DEFAULT_BODY_LOOKBACK,
      min: 5,
      max: 100,
    },
    longBodyMult: {
      type: "decimal",
      label: "Long Body Multiplier",
      description: "Minimum multiple of recent average body required to classify a long white/black candle.",
      defaultValue: DEFAULT_LONG_BODY_MULT,
      min: assertDecimalStr("1.5"),
      max: assertDecimalStr("10"),
    },
    minBodyRangeRatio: {
      type: "decimal",
      label: "Min Body / Range Ratio",
      description: "Minimum body-to-total-range ratio ensuring open and close sit near bar extremes.",
      defaultValue: DEFAULT_MIN_BODY_RANGE_RATIO,
      min: assertDecimalStr("0.3"),
      max: assertDecimalStr("0.95"),
    },
    minAtrMult: {
      type: "decimal",
      label: "Min Body / ATR Multiplier",
      description: "Minimum body size as a multiple of prior ATR to filter dead low-volatility ranges.",
      defaultValue: DEFAULT_MIN_ATR_MULT,
      min: assertDecimalStr("0"),
      max: assertDecimalStr("5"),
    },
    atrLength: {
      type: "integer",
      label: "ATR Length",
      description: "Lookback length for ATR minimum volatility filtering.",
      defaultValue: DEFAULT_ATR_LENGTH,
      min: 5,
      max: 50,
    },
    minWindowPct: {
      type: "decimal",
      label: "Min Window Gap %",
      description: "Minimum gap percentage between adjacent candle shadows for window detection.",
      defaultValue: DEFAULT_MIN_WINDOW_PCT,
      min: assertDecimalStr("0"),
      max: assertDecimalStr("20"),
    },
    onlyActive: {
      type: "boolean",
      label: "Only Active Zones",
      description: "When true, excludes zones already invalidated by a subsequent closed bar.",
      defaultValue: DEFAULT_ONLY_ACTIVE,
    },
    maxActiveZones: {
      type: "integer",
      label: "Max Active Zones",
      description: "Maximum number of most recent active zones kept on the chart.",
      defaultValue: DEFAULT_MAX_ACTIVE_ZONES,
      min: 1,
      max: 50,
    },
    maxDormantZones: {
      type: "integer",
      label: "Max Dormant Zones",
      description: "Maximum number of most recent invalidated zones kept as dormant historical context.",
      defaultValue: DEFAULT_MAX_DORMANT_ZONES,
      min: 0,
      max: 50,
    },
  },
  signalsSchema: {
    long_body_zone_broken_bearish: {
      label: "Long White Zone Broken",
      direction: "bearish",
      description: "A long white candle support zone closed below its bottom extreme.",
    },
    long_body_zone_broken_bullish: {
      label: "Long Black Zone Broken",
      direction: "bullish",
      description: "A long black candle resistance zone closed above its top extreme.",
    },
    window_confirmed_3bar_bullish: {
      label: "Rising Window 3-Bar Confirmed",
      direction: "bullish",
      description: "A rising window stayed unclosed for 3 closed bars, confirming trend continuation.",
    },
    window_confirmed_3bar_bearish: {
      label: "Falling Window 3-Bar Confirmed",
      direction: "bearish",
      description: "A falling window stayed unclosed for 3 closed bars, confirming trend continuation.",
    },
    three_windows_overbought: {
      label: "Three Rising Windows Overbought",
      direction: "bearish",
      description: "Three consecutive unclosed rising windows indicate an extended overbought advance.",
    },
    three_windows_oversold: {
      label: "Three Falling Windows Oversold",
      direction: "bullish",
      description: "Three consecutive unclosed falling windows indicate an extended oversold decline.",
    },
    window_closed_reversal_bullish: {
      label: "Falling Window Closed Bullish",
      direction: "bullish",
      description: "A falling window resistance zone (including 3rd window) was completely closed by a higher close.",
    },
    window_closed_reversal_bearish: {
      label: "Rising Window Closed Bearish",
      direction: "bearish",
      description: "A rising window support zone (including 3rd window) was completely closed by a lower close.",
    },
  },
  dataRequirements: {},
};

export const nisonZonesPlugin: TalariaPlugin<NisonZonesParams, PluginComputedResult> = {
  manifest: NISON_ZONES_MANIFEST,

  validateParams(params: NisonZonesParams = {}): void {
    resolveParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: NisonZonesParams = {}): PluginComputedResult {
    const resolved = resolveParams(params);

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < MIN_WARMUP_BARS + 1) {
      return { overlays: [], signals: [] };
    }

    const { bodies, trueRanges } = computeBarMetrics(bars);
    const allZones: ZoneEntry[] = [];
    const signals: PluginSignalEmission[] = [];

    let consecutiveRisingWindows = 0;
    let consecutiveFallingWindows = 0;

    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const closeStr = assertDecimalStr(bar.close);
      const openDec = new FinDecimal(assertDecimalStr(bar.open));
      const highDec = new FinDecimal(assertDecimalStr(bar.high));
      const lowDec = new FinDecimal(assertDecimalStr(bar.low));
      const closeDec = new FinDecimal(closeStr);
      const bodyDec = bodies[i]!;
      const rangeDec = highDec.minus(lowDec);

      // 1. Check existing active zones for closed-bar invalidation or 3-bar window confirmation
      for (const zone of allZones) {
        if (zone.endTs !== undefined) {
          continue;
        }
        if (zone.kind === "long_white") {
          if (cmpDec(closeStr, zone.lowerPrice) < 0) {
            zone.endTs = bar.tsEvent;
            signals.push({
              signalName: "long_body_zone_broken_bearish",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bearish",
              metadata: {
                patternFamily: "nison_zone",
                confirmationState: "confirmed",
                invalidationPrice: zone.upperPrice,
                trendContext: "neutral",
              },
            });
          }
        } else if (zone.kind === "long_black") {
          if (cmpDec(closeStr, zone.upperPrice) > 0) {
            zone.endTs = bar.tsEvent;
            signals.push({
              signalName: "long_body_zone_broken_bullish",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bullish",
              metadata: {
                patternFamily: "nison_zone",
                confirmationState: "confirmed",
                invalidationPrice: zone.lowerPrice,
                trendContext: "neutral",
              },
            });
          }
        } else if (zone.kind === "rising_window") {
          if (cmpDec(closeStr, zone.lowerPrice) <= 0) {
            zone.endTs = bar.tsEvent;
            consecutiveRisingWindows = 0;
            signals.push({
              signalName: "window_closed_reversal_bearish",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bearish",
              metadata: {
                patternFamily: "nison_zone",
                confirmationState: "confirmed",
                invalidationPrice: zone.upperPrice,
                trendContext: "uptrend",
                ...(zone.isMercedesWindow ? { extraNote: "mercedez_window" } : {}),
              },
            });
          } else if (!zone.threeBarConfirmed && i - zone.originIndex === 3) {
            zone.threeBarConfirmed = true;
            signals.push({
              signalName: "window_confirmed_3bar_bullish",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bullish",
              metadata: {
                patternFamily: "nison_zone",
                confirmationState: "confirmed",
                invalidationPrice: zone.lowerPrice,
                trendContext: "uptrend",
                ...(zone.isMercedesWindow ? { extraNote: "mercedez_window" } : {}),
              },
            });
          }
        } else if (zone.kind === "falling_window") {
          if (cmpDec(closeStr, zone.upperPrice) >= 0) {
            zone.endTs = bar.tsEvent;
            consecutiveFallingWindows = 0;
            signals.push({
              signalName: "window_closed_reversal_bullish",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bullish",
              metadata: {
                patternFamily: "nison_zone",
                confirmationState: "confirmed",
                invalidationPrice: zone.lowerPrice,
                trendContext: "downtrend",
              },
            });
          } else if (!zone.threeBarConfirmed && i - zone.originIndex === 3) {
            zone.threeBarConfirmed = true;
            signals.push({
              signalName: "window_confirmed_3bar_bearish",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bearish",
              metadata: {
                patternFamily: "nison_zone",
                confirmationState: "confirmed",
                invalidationPrice: zone.upperPrice,
                trendContext: "downtrend",
              },
            });
          }
        }
      }

      // 2. Detect new Long White / Long Black Body zones on bar i
      const avgBody = priorMean(bodies, i, resolved.bodyLookback);
      const atrVal = priorMean(trueRanges, i, resolved.atrLength);
      let isLongWhite = false;
      let isLongBlack = false;

      if (avgBody !== null && atrVal !== null && rangeDec.gt("0") && avgBody.gt("0")) {
        const bodyRangeRatio = bodyDec.dividedBy(rangeDec);
        const meetsLength = bodyDec.gte(resolved.longBodyMult.times(avgBody));
        const meetsRatio = bodyRangeRatio.gte(resolved.minBodyRangeRatio);
        const meetsAtr = bodyDec.gte(resolved.minAtrMult.times(atrVal));

        if (meetsLength && meetsRatio && meetsAtr) {
          const midDec = openDec.plus(closeDec).dividedBy(TWO);
          if (closeDec.gt(openDec)) {
            isLongWhite = true;
            if (resolved.enableLongBodyZones) {
              allZones.push({
                id: `nison-long-white:${ctx.instrument.instrumentId}:${ctx.timeframe}:${bar.tsEvent}`,
                kind: "long_white",
                direction: "bullish",
                lowerPrice: assertDecimalStr(bar.low),
                upperPrice: formatDec(midDec),
                startTs: bar.tsEvent,
                originIndex: i,
                isMercedesWindow: false,
              });
            }
          } else if (closeDec.lt(openDec)) {
            isLongBlack = true;
            if (resolved.enableLongBodyZones) {
              allZones.push({
                id: `nison-long-black:${ctx.instrument.instrumentId}:${ctx.timeframe}:${bar.tsEvent}`,
                kind: "long_black",
                direction: "bearish",
                lowerPrice: formatDec(midDec),
                upperPrice: assertDecimalStr(bar.high),
                startTs: bar.tsEvent,
                originIndex: i,
                isMercedesWindow: false,
              });
            }
          }
        }
      }

      // 3. Detect Rising / Falling Windows if enabled
      if (resolved.enableWindows && i > 0) {
        const prev = bars[i - 1]!;
        const prevHigh = new FinDecimal(assertDecimalStr(prev.high));
        const prevLow = new FinDecimal(assertDecimalStr(prev.low));

        if (lowDec.gt(prevHigh) && prevHigh.gt("0")) {
          const gapPct = lowDec.minus(prevHigh).dividedBy(prevHigh).times(HUNDRED);
          if (gapPct.gte(resolved.minWindowPct)) {
            allZones.push({
              id: `nison-rising-window:${ctx.instrument.instrumentId}:${ctx.timeframe}:${bar.tsEvent}`,
              kind: "rising_window",
              direction: "bullish",
              lowerPrice: assertDecimalStr(prev.high),
              upperPrice: assertDecimalStr(bar.low),
              startTs: prev.tsEvent,
              originIndex: i,
              isMercedesWindow: isLongWhite,
            });
            consecutiveRisingWindows += 1;
            consecutiveFallingWindows = 0;
            if (consecutiveRisingWindows === 3) {
              signals.push({
                signalName: "three_windows_overbought",
                tsEvent: bar.tsEvent,
                price: closeStr,
                direction: "bearish",
                metadata: {
                  patternFamily: "nison_zone",
                  confirmationState: "candidate",
                  invalidationPrice: assertDecimalStr(prev.high),
                  trendContext: "uptrend",
                  ...(isLongWhite ? { extraNote: "mercedez_window" } : {}),
                },
              });
            }
          }
        } else if (highDec.lt(prevLow) && prevLow.gt("0")) {
          const gapPct = prevLow.minus(highDec).dividedBy(prevLow).times(HUNDRED);
          if (gapPct.gte(resolved.minWindowPct)) {
            allZones.push({
              id: `nison-falling-window:${ctx.instrument.instrumentId}:${ctx.timeframe}:${bar.tsEvent}`,
              kind: "falling_window",
              direction: "bearish",
              lowerPrice: assertDecimalStr(bar.high),
              upperPrice: assertDecimalStr(prev.low),
              startTs: prev.tsEvent,
              originIndex: i,
              isMercedesWindow: isLongBlack,
            });
            consecutiveFallingWindows += 1;
            consecutiveRisingWindows = 0;
            if (consecutiveFallingWindows === 3) {
              signals.push({
                signalName: "three_windows_oversold",
                tsEvent: bar.tsEvent,
                price: closeStr,
                direction: "bullish",
                metadata: {
                  patternFamily: "nison_zone",
                  confirmationState: "candidate",
                  invalidationPrice: assertDecimalStr(prev.low),
                  trendContext: "downtrend",
                },
              });
            }
          }
        }
      }
    }

    const activeZones = allZones.filter((z) => z.endTs === undefined);
    const boundedActiveZones =
      activeZones.length > resolved.maxActiveZones
        ? activeZones.slice(activeZones.length - resolved.maxActiveZones)
        : activeZones;

    const dormantZones =
      resolved.onlyActive || resolved.maxDormantZones === 0
        ? []
        : allZones
            .filter((z) => z.endTs !== undefined)
            .slice()
            .sort(
              (a, b) =>
                a.endTs! - b.endTs! ||
                a.originIndex - b.originIndex ||
                a.startTs - b.startTs,
            );

    const boundedDormantZones =
      dormantZones.length > resolved.maxDormantZones
        ? dormantZones.slice(dormantZones.length - resolved.maxDormantZones)
        : dormantZones;

    const boundedZones = [...boundedActiveZones, ...boundedDormantZones];

    const overlays: ChartOverlayPrimitive[] = boundedZones.map((zone) => {
      const titlePrefix =
        zone.kind === "long_white"
          ? "Long White 50% Support"
          : zone.kind === "long_black"
          ? "Long Black 50% Resistance"
          : zone.kind === "rising_window"
          ? zone.isMercedesWindow
            ? "Rising Window (Mercedes)"
            : "Rising Window Support"
          : "Falling Window Resistance";

      return {
        key: zone.id,
        kind: "zone",
        title: `${titlePrefix} (${zone.lowerPrice}-${zone.upperPrice})`,
        timeframe: ctx.timeframe,
        geometry: {
          kind: "zone",
          lowerPrice: zone.lowerPrice,
          upperPrice: zone.upperPrice,
          startTs: zone.startTs,
          ...(zone.endTs !== undefined ? { endTs: zone.endTs } : {}),
        },
        ...(zone.endTs !== undefined
          ? {
              lifecycle: {
                level: ctx.timeframe,
                role: "nison-zone",
                status: "dormant" as const,
                reason: "Invalidated by closed bar",
                purposes: [
                  {
                    kind: "observation" as const,
                    description: "Historical broken zone context",
                  },
                ],
              },
            }
          : {}),
      };
    });

    return { overlays, signals };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = nisonZonesPlugin;
