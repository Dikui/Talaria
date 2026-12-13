/**
 * Unit, linear/log ratio, Golden Pocket, signal, and non-repainting tests
 * for @talaria/plugin-auto-fibonacci.
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import {
  AUTO_FIBONACCI_MANIFEST,
  PLUGIN_AUTO_FIBONACCI_ID,
  autoFibonacciPlugin,
  type AutoFibonacciParams,
} from "../src/index.js";

const BASE_TS = 1_700_000_000_000;
const STEP_MS = 3_600_000;

function makeBars(
  candles: readonly [string, string, string, string][],
  tsOverrides?: Readonly<Record<number, { readonly tsAvailable?: number; readonly isClosed?: boolean }>>,
): BarRecord[] {
  return candles.map(([open, high, low, close], idx) => {
    const tsEvent = BASE_TS + idx * STEP_MS;
    const ov = tsOverrides?.[idx];
    return {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent,
      tsAvailable: ov?.tsAvailable ?? tsEvent + STEP_MS,
      open: assertDecimalStr(open),
      high: assertDecimalStr(high),
      low: assertDecimalStr(low),
      close: assertDecimalStr(close),
      volume: assertDecimalStr("100"),
      isClosed: ov?.isClosed ?? true,
    };
  });
}

function makeView(bars: readonly BarRecord[], cutoffTs?: number): PointInTimeView {
  const closed = bars.filter((b) => b.isClosed);
  const resolvedCutoff =
    cutoffTs ?? closed[closed.length - 1]?.tsAvailable ?? BASE_TS + STEP_MS;
  return {
    instrument: {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.01"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 2,
      qtyScale: 3,
      active: true,
    },
    timeframe: "1h",
    cutoffTs: resolvedCutoff,
    bars,
    derivatives: [],
  };
}

function runPlugin(bars: readonly BarRecord[], params: AutoFibonacciParams = {}, cutoffTs?: number) {
  return autoFibonacciPlugin.compute(
    createPluginReadonlyContext(makeView(bars, cutoffTs)),
    params,
  );
}

describe("@talaria/plugin-auto-fibonacci", () => {
  it("validates manifest and parameters", () => {
    expect(AUTO_FIBONACCI_MANIFEST.id).toBe(PLUGIN_AUTO_FIBONACCI_ID);
    expect(AUTO_FIBONACCI_MANIFEST.kind).toBe("structure");
    expect(Object.keys(AUTO_FIBONACCI_MANIFEST.signalsSchema ?? {}).sort()).toEqual([
      "fib_extension_reached_bearish",
      "fib_extension_reached_bullish",
      "fib_golden_pocket_touch_bearish",
      "fib_golden_pocket_touch_bullish",
      "fib_level_bounce_bearish",
      "fib_level_bounce_bullish",
    ]);

    expect(() => autoFibonacciPlugin.validateParams?.({})).not.toThrow();
    expect(() => autoFibonacciPlugin.validateParams?.({ swingLeft: 0 })).toThrow(RangeError);
    expect(() =>
      autoFibonacciPlugin.validateParams?.({ minSwingAtrMult: assertDecimalStr("-1") }),
    ).toThrow(RangeError);
    expect(() =>
      autoFibonacciPlugin.validateParams?.({ direction: "sideways" as "auto" }),
    ).toThrow(RangeError);
  });

  it("computes bullish & bearish retracements, extensions, and Golden Pocket in linear vs log scale", () => {
    // Bullish impulse: swing low = 100 at bar 3, swing high = 400 at bar 8
    const bullCandles: [string, string, string, string][] = [
      ["108", "112", "105", "109"], // 0
      ["109", "111", "104", "106"], // 1
      ["106", "108", "102", "103"], // 2
      ["103", "106", "100", "105"], // 3: swing low = 100
      ["105", "160", "104", "155"], // 4
      ["155", "220", "150", "210"], // 5: confirms low=100
      ["210", "280", "205", "275"], // 6
      ["275", "350", "270", "345"], // 7
      ["345", "400", "340", "390"], // 8: swing high = 400
      ["390", "392", "360", "365"], // 9
      ["365", "370", "340", "350"], // 10: confirms high=400
    ];
    const bullBars = makeBars(bullCandles);

    const linearOut = runPlugin(bullBars, {
      swingLeft: 2,
      swingRight: 2,
      minSwingAtrMult: assertDecimalStr("1"),
      direction: "auto",
      priceScaleMode: "linear",
      enableExtensions: true,
      goldenPocketMode: "classic_618_65",
    });

    // 7 retracements + 4 extensions + 1 golden pocket zone = 12 overlays
    expect(linearOut.overlays).toHaveLength(12);
    const gp = linearOut.overlays!.find((o) => o.metadata?.role === "golden_pocket")!;
    expect(gp).toBeDefined();
    expect(gp.kind).toBe("zone");
    expect(gp.metadata?.direction).toBe("bullish");
    expect(gp.metadata?.anchorLowPrice).toBe("100");
    expect(gp.metadata?.anchorHighPrice).toBe("400");
    expect(gp.metadata?.sampleStartTs).toBe(bullBars[0]!.tsEvent);
    expect(gp.metadata?.sampleEndTs).toBe(bullBars[bullBars.length - 1]!.tsEvent);
    // Bullish linear 0.618 = 400 - 300*0.618 = 214.6; 0.65 = 400 - 300*0.65 = 205
    expect(gp.geometry).toMatchObject({
      kind: "zone",
      lowerPrice: "205",
      upperPrice: "214.6",
      startTs: bullBars[8]!.tsEvent,
    });

    const ret50 = linearOut.overlays!.find(
      (o) => o.metadata?.role === "retracement" && o.metadata?.ratio === "0.5",
    )!;
    expect(ret50.geometry).toMatchObject({ kind: "key_level", price: "250" });

    const ext1618 = linearOut.overlays!.find(
      (o) => o.metadata?.role === "extension" && o.metadata?.ratio === "1.618",
    )!;
    // 100 + 300 * 1.618 = 585.4
    expect(ext1618.geometry).toMatchObject({ kind: "key_level", price: "585.4" });

    // Log scale: 0.5 retracement between 100 and 400 = sqrt(100 * 400) = 200!
    const logOut = runPlugin(bullBars, {
      swingLeft: 2,
      swingRight: 2,
      minSwingAtrMult: assertDecimalStr("1"),
      priceScaleMode: "log",
      enableExtensions: false,
      goldenPocketMode: "wide_618_786",
    });
    expect(logOut.overlays).toHaveLength(8); // 7 retracements + 1 GP, no extensions
    const logRet50 = logOut.overlays!.find(
      (o) => o.metadata?.role === "retracement" && o.metadata?.ratio === "0.5",
    )!;
    expect(logRet50.geometry.kind === "key_level" && Number(logRet50.geometry.price)).toBeCloseTo(
      200,
      5,
    );
    const wideGp = logOut.overlays!.find((o) => o.metadata?.role === "golden_pocket")!;
    expect(wideGp.metadata?.ratio).toBe("0.618-0.786");

    // Bearish impulse: swing high = 400 at bar 3, swing low = 100 at bar 8
    const bearCandles: [string, string, string, string][] = [
      ["390", "394", "385", "388"], // 0
      ["388", "392", "384", "389"], // 1
      ["389", "396", "388", "394"], // 2
      ["394", "400", "390", "392"], // 3: swing high = 400
      ["392", "393", "330", "335"], // 4
      ["335", "340", "270", "275"], // 5: confirms high=400
      ["275", "280", "210", "215"], // 6
      ["215", "220", "150", "155"], // 7
      ["155", "160", "100", "110"], // 8: swing low = 100
      ["110", "140", "108", "135"], // 9
      ["135", "150", "130", "145"], // 10: confirms low=100
    ];
    const bearOut = runPlugin(makeBars(bearCandles), {
      swingLeft: 2,
      swingRight: 2,
      minSwingAtrMult: assertDecimalStr("1"),
      direction: "bearish",
      priceScaleMode: "linear",
      enableExtensions: true,
    });
    const bearGp = bearOut.overlays!.find((o) => o.metadata?.role === "golden_pocket")!;
    expect(bearGp.metadata?.direction).toBe("bearish");
    // Bearish 0.618 = 100 + 300*0.618 = 285.4; 0.65 = 100 + 300*0.65 = 295
    expect(bearGp.geometry).toMatchObject({
      kind: "zone",
      lowerPrice: "285.4",
      upperPrice: "295",
    });
    // Bearish 1.618 extension = 400 - 300*1.618 = -85.4 -> skipped cleanly because <= 0!
    // Bearish 1.272 extension = 400 - 300*1.272 = 18.4 -> kept!
    const bearExts = bearOut.overlays!.filter((o) => o.metadata?.role === "extension");
    expect(bearExts.map((e) => e.metadata?.ratio)).toEqual(["1.272"]);
  });

  it("does not repaint unconfirmed swings in the trailing swingRight bars and enforces minSwingAtrMult", () => {
    const candles: [string, string, string, string][] = [
      ["108", "112", "105", "109"], // 0
      ["109", "111", "104", "106"], // 1
      ["106", "108", "102", "103"], // 2
      ["103", "106", "100", "105"], // 3: L1=100
      ["105", "160", "104", "155"], // 4
      ["155", "220", "150", "210"], // 5
      ["210", "280", "205", "275"], // 6
      ["275", "350", "270", "345"], // 7
      ["345", "400", "340", "390"], // 8: H1=400
      ["390", "392", "360", "365"], // 9
      ["365", "370", "340", "350"], // 10: confirms H1
      ["350", "650", "348", "640"], // 11: huge unconfirmed peak! Only 1 right bar after it
      ["640", "645", "610", "620"], // 12
    ];
    const bars = makeBars(candles);

    const res = runPlugin(bars, {
      swingLeft: 2,
      swingRight: 2,
      minSwingAtrMult: assertDecimalStr("1"),
    });
    const gp = res.overlays!.find((o) => o.metadata?.role === "golden_pocket")!;
    // Must still anchor on confirmed H1=400, NOT the unconfirmed 650 spike at bar 11
    expect(gp.metadata?.anchorHighPrice).toBe("400");

    // Extremely high minSwingAtrMult filters out small swings cleanly
    const filteredOut = runPlugin(bars, {
      swingLeft: 2,
      swingRight: 2,
      minSwingAtrMult: assertDecimalStr("20"),
    });
    expect(filteredOut.overlays).toEqual([]);
  });

  it("emits golden pocket touch, retracement bounce, and non-duplicate first-reach extension signals", () => {
    const baseBull: [string, string, string, string][] = [
      ["108", "112", "105", "109"], // 0
      ["109", "111", "104", "106"], // 1
      ["106", "108", "102", "103"], // 2
      ["103", "106", "100", "105"], // 3: L=100
      ["105", "160", "104", "155"], // 4
      ["155", "220", "150", "210"], // 5
      ["210", "280", "205", "275"], // 6
      ["275", "350", "270", "345"], // 7
      ["345", "400", "340", "390"], // 8: H=400
      ["390", "392", "360", "365"], // 9
      ["365", "370", "340", "350"], // 10: confirms H=400; 0.618=214.6, 0.65=205
    ];

    // Bar 11 dips into Golden Pocket [205, 214.6] and closes bullishly at 220 (>= 214.6)
    const gpBounceBars = makeBars([
      ...baseBull,
      ["218", "225", "207", "220"],
    ]);
    const gpRes = runPlugin(gpBounceBars, {
      swingLeft: 2,
      swingRight: 2,
      minSwingAtrMult: assertDecimalStr("1"),
    });
    expect(
      gpRes.signals?.some((s) => s.signalName === "fib_golden_pocket_touch_bullish"),
    ).toBe(true);
    expect(
      gpRes.signals?.some((s) => s.signalName === "fib_level_bounce_bullish"),
    ).toBe(true);

    // Bar 11 hits 1.272 extension (100 + 300*1.272 = 481.6) for the first time -> emits
    const extHit1Bars = makeBars([
      ...baseBull,
      ["350", "490", "348", "485"],
    ]);
    const extRes1 = runPlugin(extHit1Bars, {
      swingLeft: 2,
      swingRight: 2,
      minSwingAtrMult: assertDecimalStr("1"),
    });
    const ext1 = extRes1.signals?.filter((s) => s.signalName === "fib_extension_reached_bullish") ?? [];
    expect(ext1).toHaveLength(1);
    expect(ext1[0]!.metadata?.ratio).toBe("1.272");

    // Bar 12 stays around 485 -> 1.272 already reached on bar 11, must NOT re-emit!
    const extHit2Bars = makeBars([
      ...baseBull,
      ["350", "490", "348", "485"],
      ["485", "492", "478", "488"],
    ]);
    const extRes2 = runPlugin(extHit2Bars, {
      swingLeft: 2,
      swingRight: 2,
      minSwingAtrMult: assertDecimalStr("1"),
    });
    expect(
      extRes2.signals?.some(
        (s) => s.signalName === "fib_extension_reached_bullish" && s.metadata?.ratio === "1.272",
      ),
    ).toBe(false);
  });

  it("handles zero-volatility (high == low), short sequences, and unclosed/future PIT bars safely", () => {
    expect(runPlugin([])).toEqual({ overlays: [], signals: [] });
    expect(runPlugin(makeBars([["100", "105", "99", "102"]]))).toEqual({
      overlays: [],
      signals: [],
    });

    const flatBars = makeBars(
      Array.from({ length: 20 }, () => ["100", "100", "100", "100"]),
    );
    expect(
      runPlugin(flatBars, {
        swingLeft: 2,
        swingRight: 2,
        minSwingAtrMult: assertDecimalStr("0"),
      }),
    ).toEqual({ overlays: [], signals: [] });

    const cleanBars = makeBars([
      ["108", "112", "105", "109"],
      ["109", "111", "104", "106"],
      ["106", "108", "102", "103"],
      ["103", "106", "100", "105"],
      ["105", "160", "104", "155"],
      ["155", "220", "150", "210"],
      ["210", "280", "205", "275"],
      ["275", "350", "270", "345"],
      ["345", "400", "340", "390"],
      ["390", "392", "360", "365"],
      ["365", "370", "340", "350"],
    ]);
    const cutoff = cleanBars[10]!.tsAvailable;
    const polluted = [
      ...cleanBars,
      {
        ...cleanBars[10]!,
        tsEvent: cleanBars[10]!.tsEvent + STEP_MS,
        tsAvailable: cutoff,
        high: assertDecimalStr("9999"),
        isClosed: false,
      },
      {
        ...cleanBars[10]!,
        tsEvent: cleanBars[10]!.tsEvent + 2 * STEP_MS,
        tsAvailable: cutoff + STEP_MS,
        low: assertDecimalStr("1"),
        isClosed: true,
      },
    ];
    expect(runPlugin(polluted, { swingLeft: 2, swingRight: 2 }, cutoff)).toEqual(
      runPlugin(cleanBars, { swingLeft: 2, swingRight: 2 }, cutoff),
    );
  });
});
