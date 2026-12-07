/**
 * Long-term regression tests verifying:
 * 1. Standard indicators (ema, rsi, macd, atr, vwap) match independent TA-Lib / TradingView reference math (< 1e-8).
 * 2. All plugins discovered in `plugins/` have zero lookahead / unclosed-bar / HTF-in-progress leakage across checkpoints.
 * 3. Non-repainting structure plugins (bos-choch, swing-key-level) preserve overlay keys and geometries across prefixes.
 * 4. All signal plugins satisfy per-bar causal replay without future leakage.
 *
 * Scale: medium | Kind: spec
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DecimalStr,
  type DerivativeRecord,
  type Instrument,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
  type PointInTimeView,
  type Timeframe,
} from "@talaria/types";
import { PluginRegistry } from "@talaria/core";
import {
  computeBarCloseTs,
  createPluginReadonlyContext,
  type PluginComputedResult,
} from "@talaria/plugin-sdk";

const BASE_TS = 1_700_006_400_000; // 2023-11-15T00:00:00.000Z (UTC midnight)
const TF_15M = 900_000;
const TF_1H = 3_600_000;
const TF_4H = 14_400_000;
const TF_1D = 86_400_000;

const PERP_INSTRUMENT: Instrument = {
  instrumentId: "binance_usdm:BTC/USDT:USDT",
  venue: "binance_usdm",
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

function dec(n: number, digits = 2): DecimalStr {
  return assertDecimalStr(n.toFixed(digits));
}

interface SyntheticMarketData {
  readonly bars15m: readonly BarRecord[];
  readonly bars1h: readonly BarRecord[];
  readonly bars4h: readonly BarRecord[];
  readonly bars1d: readonly BarRecord[];
  readonly derivatives: readonly DerivativeRecord[];
  readonly liquidations: readonly LiquidationRecord[];
  readonly orderBookSummaries: readonly OrderBookSummaryRecord[];
}

function aggregateBars(
  baseBars: readonly BarRecord[],
  tf: Timeframe,
  tfMs: number,
): BarRecord[] {
  const buckets = new Map<number, BarRecord[]>();
  for (const b of baseBars) {
    const bucketTs = Math.floor(b.tsEvent / tfMs) * tfMs;
    const list = buckets.get(bucketTs) ?? [];
    list.push(b);
    buckets.set(bucketTs, list);
  }
  const expectedCount = tfMs / TF_15M;
  const result: BarRecord[] = [];
  for (const [tsEvent, list] of Array.from(buckets.entries()).sort(([a], [b]) => a - b)) {
    if (list.length < expectedCount) continue;
    let high = Number(list[0]!.high);
    let low = Number(list[0]!.low);
    let vol = 0;
    let takerBuy = 0;
    for (const item of list) {
      high = Math.max(high, Number(item.high));
      low = Math.min(low, Number(item.low));
      vol += Number(item.volume);
      takerBuy += Number(item.takerBuyVolume ?? "0");
    }
    const closeTs = tsEvent + tfMs;
    result.push({
      instrumentId: PERP_INSTRUMENT.instrumentId,
      timeframe: tf,
      tsEvent,
      tsAvailable: closeTs,
      open: list[0]!.open,
      high: dec(high, 1),
      low: dec(low, 1),
      close: list[list.length - 1]!.close,
      volume: dec(vol, 3),
      takerBuyVolume: dec(takerBuy, 3),
      isClosed: true,
    });
  }
  return result;
}

function buildSyntheticMarketData(barCount = 360): SyntheticMarketData {
  const bars15m: BarRecord[] = [];
  const derivatives: DerivativeRecord[] = [];
  const liquidations: LiquidationRecord[] = [];
  const orderBookSummaries: OrderBookSummaryRecord[] = [];

  let prevClose = 40000;
  let prevOi = 1_000_000_000;

  for (let i = 0; i < barCount; i += 1) {
    const tsEvent = BASE_TS + i * TF_15M;
    const tsClose = tsEvent + TF_15M;

    const wave1 = Math.sin(i * 0.23) * 320;
    const wave2 = Math.cos(i * 0.071) * 580;
    const trend = i < 120 ? i * 8 : i < 240 ? 960 - (i - 120) * 10 : -240 + (i - 240) * 14;
    const impulse = i % 37 === 10 ? 450 : i % 41 === 19 ? -420 : 0;
    const close = Math.max(20000, Math.round((40000 + wave1 + wave2 + trend + impulse) * 10) / 10);
    const open = i === 0 ? 39950 : prevClose;
    const wickUp = 40 + ((i * 17) % 130);
    const wickDown = 35 + ((i * 23) % 125);
    const high = Math.round((Math.max(open, close) + wickUp) * 10) / 10;
    const low = Math.round((Math.min(open, close) - wickDown) * 10) / 10;
    const volume = 100 + ((i * 29) % 400);
    const buyRatio = close >= open ? 0.62 : 0.38;
    const takerBuyVolume = Math.round(volume * buyRatio * 1000) / 1000;
    prevClose = close;

    bars15m.push({
      instrumentId: PERP_INSTRUMENT.instrumentId,
      timeframe: "15m",
      tsEvent,
      tsAvailable: tsClose,
      open: dec(open, 1),
      high: dec(high, 1),
      low: dec(low, 1),
      close: dec(close, 1),
      volume: dec(volume, 3),
      takerBuyVolume: dec(takerBuyVolume, 3),
      isClosed: true,
    });

    const derivTs = tsClose - 60_000;
    const oi = Math.round(prevOi * (1 + Math.sin(i * 0.31) * 0.025));
    prevOi = oi;
    derivatives.push(
      {
        instrumentId: PERP_INSTRUMENT.instrumentId,
        kind: "open_interest",
        tsEvent: derivTs,
        tsAvailable: derivTs + 500,
        value: dec(oi / close, 3),
      },
      {
        instrumentId: PERP_INSTRUMENT.instrumentId,
        kind: "open_interest_value",
        tsEvent: derivTs,
        tsAvailable: derivTs + 500,
        value: dec(oi, 2),
      },
      {
        instrumentId: PERP_INSTRUMENT.instrumentId,
        kind: "mark_price",
        tsEvent: derivTs,
        tsAvailable: derivTs + 500,
        value: dec(close + Math.sin(i * 0.5) * 12, 1),
      },
      {
        instrumentId: PERP_INSTRUMENT.instrumentId,
        kind: "index_price",
        tsEvent: derivTs,
        tsAvailable: derivTs + 500,
        value: dec(close, 1),
      },
      {
        instrumentId: PERP_INSTRUMENT.instrumentId,
        kind: "top_long_short_position_ratio",
        tsEvent: derivTs,
        tsAvailable: derivTs + 500,
        value: dec(1.1 + Math.sin(i * 0.19) * 0.4, 4),
      },
    );

    if (tsEvent % (8 * TF_1H) === 0) {
      derivatives.push({
        instrumentId: PERP_INSTRUMENT.instrumentId,
        kind: "funding_rate",
        tsEvent,
        tsAvailable: tsEvent + 500,
        value: dec(Math.sin(i * 0.1) * 0.0006, 6),
      });
    }

    if (i % 15 === 3) {
      const side = i % 30 === 3 ? "long" : "short";
      const notional = 600_000 + (i % 5) * 150_000;
      const liqPrice = side === "long" ? low : high;
      liquidations.push({
        instrumentId: PERP_INSTRUMENT.instrumentId,
        tsEvent: tsEvent + 300_000,
        tsAvailable: tsEvent + 300_200,
        side,
        price: dec(liqPrice, 1),
        qty: dec(notional / liqPrice, 3),
        notional: dec(notional, 2),
        source: "ws",
        eventId: `liq-${i}`,
      });
    }

    for (let m = 12; m <= 14; m += 1) {
      const obTs = tsEvent + m * 60_000;
      const bidDepth05 = 1_500_000 - (i % 20 === 0 && m === 14 ? 900_000 : 0);
      const askDepth05 = 1_400_000;
      orderBookSummaries.push({
        instrumentId: PERP_INSTRUMENT.instrumentId,
        tsEvent: obTs,
        tsAvailable: obTs + 200,
        bestBid: dec(close - 0.5, 1),
        bestAsk: dec(close + 0.5, 1),
        spreadBps: dec(i % 25 === 0 ? 12.5 : 0.25, 2),
        bidDepth05Pct: dec(bidDepth05, 2),
        askDepth05Pct: dec(askDepth05, 2),
        obi05Pct: dec((bidDepth05 - askDepth05) / (bidDepth05 + askDepth05), 4),
        bidDepth20Pct: dec(4_000_000, 2),
        askDepth20Pct: dec(3_800_000, 2),
        obi20Pct: dec(0.0256, 4),
        wallBandPct: assertDecimalStr("0.05"),
        bidWallPrice: dec(Math.floor(close / 100) * 100, 1),
        bidWallNotional: dec(2_500_000, 2),
        askWallPrice: dec(Math.ceil(close / 100) * 100, 1),
        askWallNotional: dec(2_200_000, 2),
      });
    }
  }

  return {
    bars15m,
    bars1h: aggregateBars(bars15m, "1h", TF_1H),
    bars4h: aggregateBars(bars15m, "4h", TF_4H),
    bars1d: aggregateBars(bars15m, "1d", TF_1D),
    derivatives,
    liquidations,
    orderBookSummaries,
  };
}

function makeView(data: SyntheticMarketData, cutoffTs: number, injectFutureLeak = false): PointInTimeView {
  const bars = injectFutureLeak
    ? [
        ...data.bars15m,
        {
          ...data.bars15m[data.bars15m.length - 1]!,
          tsEvent: BASE_TS + data.bars15m.length * TF_15M,
          tsAvailable: cutoffTs,
          close: assertDecimalStr("99999.9"),
          high: assertDecimalStr("99999.9"),
          low: assertDecimalStr("10000.0"),
          isClosed: false,
        },
        {
          ...data.bars15m[data.bars15m.length - 1]!,
          tsEvent: BASE_TS + (data.bars15m.length + 1) * TF_15M,
          tsAvailable: cutoffTs + 1,
          close: assertDecimalStr("11111.1"),
          isClosed: true,
        },
      ]
    : data.bars15m.filter((b) => b.tsAvailable <= cutoffTs);

  const filterByTs = <T extends { readonly tsAvailable: number }>(arr: readonly T[]) =>
    injectFutureLeak ? arr : arr.filter((x) => x.tsAvailable <= cutoffTs);

  const makeExtra = (tfBars: readonly BarRecord[], tf: Timeframe): BarRecord[] => {
    const valid = tfBars.filter((b) => b.tsAvailable <= cutoffTs);
    if (!injectFutureLeak) return valid;
    const lastValidTs =
      valid.length > 0 ? valid[valid.length - 1]!.tsEvent : BASE_TS - computeBarCloseTs(0, tf);
    const inProgressOpen = valid.length > 0 ? computeBarCloseTs(lastValidTs, tf) : BASE_TS;
    if (computeBarCloseTs(inProgressOpen, tf) > cutoffTs) {
      return [
        ...valid,
        {
          instrumentId: PERP_INSTRUMENT.instrumentId,
          timeframe: tf,
          tsEvent: inProgressOpen,
          tsAvailable: cutoffTs,
          open: assertDecimalStr("40000.0"),
          high: assertDecimalStr("88888.8"),
          low: assertDecimalStr("12345.6"),
          close: assertDecimalStr("77777.7"),
          volume: assertDecimalStr("9999"),
          isClosed: true,
        },
      ];
    }
    return valid;
  };

  return {
    instrument: PERP_INSTRUMENT,
    timeframe: "15m",
    cutoffTs,
    bars,
    derivatives: filterByTs(data.derivatives),
    liquidations: filterByTs(data.liquidations),
    orderBookSummaries: filterByTs(data.orderBookSummaries),
    extraTimeframeBars: {
      "1h": makeExtra(data.bars1h, "1h"),
      "4h": makeExtra(data.bars4h, "4h"),
      "1d": makeExtra(data.bars1d, "1d"),
    },
  };
}

// ============================================================================
// Independent Reference Implementations (TA-Lib / TradingView Pine v5)
// ============================================================================

function refEmaSmaSeed(values: readonly number[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  const k = 2 / (period + 1);
  let sum = 0;
  let ema = 0;
  for (let i = 0; i < values.length; i += 1) {
    if (i < period - 1) {
      sum += values[i]!;
      out.push(null);
    } else if (i === period - 1) {
      sum += values[i]!;
      ema = sum / period;
      out.push(ema);
    } else {
      ema = (values[i]! - ema) * k + ema;
      out.push(ema);
    }
  }
  return out;
}

function refRsiWilder(closes: readonly number[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  if (closes.length === 0) return out;
  out.push(null);
  let sumGain = 0;
  let sumLoss = 0;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i < closes.length; i += 1) {
    const diff = closes[i]! - closes[i - 1]!;
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    if (i < period) {
      sumGain += g;
      sumLoss += l;
      out.push(null);
    } else if (i === period) {
      sumGain += g;
      sumLoss += l;
      avgGain = sumGain / period;
      avgLoss = sumLoss / period;
      out.push(avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss));
    } else {
      avgGain = (avgGain * (period - 1) + g) / period;
      avgLoss = (avgLoss * (period - 1) + l) / period;
      out.push(avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss));
    }
  }
  return out;
}

function refTradingViewMacd(
  closes: readonly number[],
  fast: number,
  slow: number,
  signal: number,
): { macd: (number | null)[]; signal: (number | null)[]; hist: (number | null)[] } {
  const fastEma = refEmaSmaSeed(closes, fast);
  const slowEma = refEmaSmaSeed(closes, slow);
  const macdLine = closes.map((_, i) =>
    fastEma[i] !== null && slowEma[i] !== null ? fastEma[i]! - slowEma[i]! : null,
  );
  const validMacd = macdLine.slice(slow - 1).map((v) => v!);
  const sigValid = refEmaSmaSeed(validMacd, signal);
  const signalLine: (number | null)[] = Array(slow - 1).fill(null).concat(sigValid);
  const histLine = macdLine.map((m, i) =>
    m !== null && signalLine[i] !== null ? m - signalLine[i]! : null,
  );
  return { macd: macdLine, signal: signalLine, hist: histLine };
}

function refTradingViewAtr(bars: readonly BarRecord[], period: number): (number | null)[] {
  const trs: number[] = [];
  for (let i = 0; i < bars.length; i += 1) {
    const h = Number(bars[i]!.high);
    const l = Number(bars[i]!.low);
    if (i === 0) {
      trs.push(h - l);
    } else {
      const pc = Number(bars[i - 1]!.close);
      trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    }
  }
  const out: (number | null)[] = [];
  let sum = 0;
  let atr = 0;
  for (let i = 0; i < trs.length; i += 1) {
    if (i < period - 1) {
      sum += trs[i]!;
      out.push(null);
    } else if (i === period - 1) {
      sum += trs[i]!;
      atr = sum / period;
      out.push(atr);
    } else {
      atr = (atr * (period - 1) + trs[i]!) / period;
      out.push(atr);
    }
  }
  return out;
}

function refVwapUtcDay(bars: readonly BarRecord[]): (number | null)[] {
  const out: (number | null)[] = [];
  let sumTpV = 0;
  let sumV = 0;
  let prevDay = -1;
  for (const b of bars) {
    const day = Math.floor(b.tsEvent / 86_400_000);
    if (prevDay !== -1 && day !== prevDay) {
      sumTpV = 0;
      sumV = 0;
    }
    prevDay = day;
    const tp = (Number(b.high) + Number(b.low) + Number(b.close)) / 3;
    const v = Number(b.volume);
    sumTpV += tp * v;
    sumV += v;
    out.push(sumV === 0 ? null : sumTpV / sumV);
  }
  return out;
}

function assertSeriesMatchesReference(
  actualPoints: readonly { readonly value: DecimalStr | null }[],
  refValues: readonly (number | null)[],
  expectedLeadingNulls: number,
): void {
  expect(actualPoints).toHaveLength(refValues.length);
  let leadingNulls = 0;
  while (leadingNulls < actualPoints.length && actualPoints[leadingNulls]!.value === null) {
    leadingNulls += 1;
  }
  expect(leadingNulls).toBe(expectedLeadingNulls);

  let maxAbsDiff = 0;
  for (let i = 0; i < actualPoints.length; i += 1) {
    const a = actualPoints[i]!.value;
    const r = refValues[i]!;
    if (a === null || r === null) {
      expect(a).toBeNull();
      expect(r).toBeNull();
    } else {
      const diff = Math.abs(Number(a) - r);
      if (diff > maxAbsDiff) maxAbsDiff = diff;
    }
  }
  expect(maxAbsDiff).toBeLessThan(1e-8);
}

describe("Plugin Reference Comparison & All-Plugin PIT Invariance", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pluginsDir = path.resolve(here, "../../../plugins");
  const registry = new PluginRegistry({ pluginsDir });
  await registry.reload();

  const data = buildSyntheticMarketData(360);
  const endCutoffTs = data.bars15m[data.bars15m.length - 1]!.tsAvailable;

  it("matches independent TA-Lib and TradingView references within 1e-8 for all 5 standard indicators", () => {
    const ctx = createPluginReadonlyContext(makeView(data, endCutoffTs));
    const closes = data.bars15m.map((b) => Number(b.close));

    const emaPlugin = registry.get("indicator.ema")!;
    const rsiPlugin = registry.get("indicator.rsi")!;
    const macdPlugin = registry.get("indicator.macd")!;
    const atrPlugin = registry.get("indicator.atr")!;
    const vwapPlugin = registry.get("indicator.vwap")!;

    assertSeriesMatchesReference(
      emaPlugin.compute(ctx, { period: 20 }).series!.ema!,
      refEmaSmaSeed(closes, 20),
      19,
    );
    assertSeriesMatchesReference(
      rsiPlugin.compute(ctx, { period: 14 }).series!.rsi!,
      refRsiWilder(closes, 14),
      14,
    );

    const macdOut = macdPlugin.compute(ctx, { fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }).series!;
    const tvMacd = refTradingViewMacd(closes, 12, 26, 9);
    assertSeriesMatchesReference(macdOut.macd!, tvMacd.macd, 25);
    assertSeriesMatchesReference(macdOut.signal!, tvMacd.signal, 33);
    assertSeriesMatchesReference(macdOut.histogram!, tvMacd.hist, 33);

    assertSeriesMatchesReference(
      atrPlugin.compute(ctx, { period: 14 }).series!.atr!,
      refTradingViewAtr(data.bars15m, 14),
      13,
    );
    assertSeriesMatchesReference(
      vwapPlugin.compute(ctx, { resetMode: "utc_day" }).series!.vwap!,
      refVwapUtcDay(data.bars15m),
      0,
    );
  });

  it("enforces prefix-truncation & zero future-leak invariance across all discovered plugins", () => {
    const plugins = registry.list();
    expect(plugins.length).toBeGreaterThanOrEqual(19);

    const fullCtx = createPluginReadonlyContext(makeView(data, endCutoffTs));
    const fullResults = new Map<string, PluginComputedResult>();
    for (const plugin of plugins) {
      const params = registry.validateParams(plugin.manifest.id, {});
      fullResults.set(plugin.manifest.id, plugin.compute(fullCtx, params));
    }

    const nonRepaintingFullOverlays = new Map<string, Map<string, unknown>>();
    for (const [id, maxKey] of [
      ["structure.bos-choch", { maxEvents: 100 }],
      ["structure.swing-key-level", { maxLevels: 100 }],
    ] as const) {
      const p = registry.get(id)!;
      const out = p.compute(fullCtx, maxKey);
      nonRepaintingFullOverlays.set(
        id,
        new Map((out.overlays ?? []).map((o) => [o.key, o])),
      );
    }

    const checkpoints = [40, 80, 120, 160, 200, 240, 280, 320, 359];
    for (const idx of checkpoints) {
      const cutoffTs = data.bars15m[idx]!.tsAvailable;
      const prefixCtx = createPluginReadonlyContext(makeView(data, cutoffTs, false));
      const leakyCtx = createPluginReadonlyContext(makeView(data, cutoffTs, true));

      for (const plugin of plugins) {
        const id = plugin.manifest.id;
        const params = registry.validateParams(id, {});
        const prefixOut = plugin.compute(prefixCtx, params);
        const leakyOut = plugin.compute(leakyCtx, params);

        expect(leakyOut, `${id} leaked future/unclosed data at idx=${idx}`).toEqual(prefixOut);

        const fullOut = fullResults.get(id)!;
        for (const [seriesName, pPoints] of Object.entries(prefixOut.series ?? {})) {
          const fullMap = new Map(
            (fullOut.series?.[seriesName] ?? []).map((pt) => [pt.tsEvent, pt.value]),
          );
          for (const pt of pPoints) {
            expect(fullMap.get(pt.tsEvent), `${id}.${seriesName} at ts=${pt.tsEvent}`).toBe(
              pt.value,
            );
          }
        }
      }

      // Non-repainting structure check (note: fvg, confluence-band, liquidation-clusters, and
      // orderbook-liquidity intentionally update/retire overlays as market state evolves and are excluded).
      for (const [id, overrideParams] of [
        ["structure.bos-choch", { maxEvents: 100 }],
        ["structure.swing-key-level", { maxLevels: 100 }],
      ] as const) {
        const p = registry.get(id)!;
        const pOut = p.compute(prefixCtx, overrideParams);
        const fullMap = nonRepaintingFullOverlays.get(id)!;
        for (const ov of pOut.overlays ?? []) {
          expect(fullMap.get(ov.key), `${id} repainted overlay ${ov.key} at idx=${idx}`).toEqual(ov);
        }
      }
    }
  });

  it("verifies per-bar causal replay and zero future leakage across all signal plugins", { timeout: 15_000 }, () => {
    const signalPlugins = registry.list().filter((p) => p.manifest.kind === "signal");
    expect(signalPlugins.length).toBeGreaterThanOrEqual(5);

    const anyNeedsDeriv = signalPlugins.some((p) => (p.manifest.dataRequirements?.derivativeKinds?.length ?? 0) > 0);
    const anyNeedsLiq = signalPlugins.some((p) => p.manifest.dataRequirements?.microstructureKinds?.includes("liquidations"));
    const anyNeedsOb = signalPlugins.some((p) => p.manifest.dataRequirements?.microstructureKinds?.includes("orderbook_summary"));

    for (let i = 0; i < data.bars15m.length; i += 1) {
      const bar = data.bars15m[i]!;
      const cutoffTs = bar.tsAvailable;
      const basePrefix = makeView(data, cutoffTs, false);
      const baseLeaky = makeView(data, cutoffTs, true);
      const prefixCtx = createPluginReadonlyContext({
        ...basePrefix,
        ...(anyNeedsDeriv ? {} : { derivatives: [] }),
        ...(anyNeedsLiq ? {} : { liquidations: [] }),
        ...(anyNeedsOb ? {} : { orderBookSummaries: [] }),
      });
      const leakyCtx = createPluginReadonlyContext({
        ...baseLeaky,
        ...(anyNeedsDeriv ? {} : { derivatives: [] }),
        ...(anyNeedsLiq ? {} : { liquidations: [] }),
        ...(anyNeedsOb ? {} : { orderBookSummaries: [] }),
      });

      for (const sp of signalPlugins) {
        const params = registry.validateParams(sp.manifest.id, {});
        const prefixOut = sp.compute(prefixCtx, params);
        const leakyOut = sp.compute(leakyCtx, params);
        expect(leakyOut, `${sp.manifest.id} leaked at bar ${i}`).toEqual(prefixOut);
        for (const sig of prefixOut.signals ?? []) {
          expect(sig.tsEvent).toBeLessThanOrEqual(bar.tsEvent);
        }
      }
    }
  });
});
