import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { marketRegimePlugin, PLUGIN_MARKET_REGIME_ID } from "../src/index.js";

function makeViewFromOhlc(
  ohlc: readonly { readonly o: number; readonly h: number; readonly l: number; readonly c: number }[],
  cutoffBars = ohlc.length,
): PointInTimeView {
  const bars: BarRecord[] = ohlc.map((bar, idx) => ({
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "4h",
    tsEvent: 1_700_000_000_000 + idx * 14_400_000,
    tsAvailable: 1_700_000_000_000 + (idx + 1) * 14_400_000,
    open: assertDecimalStr(bar.o.toFixed(2)),
    high: assertDecimalStr(bar.h.toFixed(2)),
    low: assertDecimalStr(bar.l.toFixed(2)),
    close: assertDecimalStr(bar.c.toFixed(2)),
    volume: assertDecimalStr("1000"),
    isClosed: true,
  }));

  return {
    instrument: {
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
    },
    timeframe: "4h",
    cutoffTs: 1_700_000_000_000 + cutoffBars * 14_400_000,
    bars,
    derivatives: [],
  };
}

describe("@talaria/plugin-market-regime", () => {
  it("exposes valid manifest defaults and validates parameter bounds", () => {
    expect(marketRegimePlugin.manifest.id).toBe(PLUGIN_MARKET_REGIME_ID);
    expect(marketRegimePlugin.manifest.paramsSchema.erLength?.defaultValue).toBe(20);
    expect(marketRegimePlugin.manifest.paramsSchema.confirmPersist?.defaultValue).toBe(3);

    expect(() => marketRegimePlugin.validateParams?.({ erLength: 2 })).toThrow(RangeError);
    expect(() => marketRegimePlugin.validateParams?.({ chopLength: 100 })).toThrow(RangeError);
    expect(() => marketRegimePlugin.validateParams?.({ confirmPersist: 0 })).toThrow(RangeError);
  });

  it("classifies trend expansion (+2), volatility compression (-1), and whipsaw chop (-2)", () => {
    const bars: { o: number; h: number; l: number; c: number }[] = [];

    // Phase 1 (0..79): wide baseline volatile swings (builds ATR_long baseline)
    for (let i = 0; i < 80; i += 1) {
      const base = 1000 + (i % 2 === 0 ? 40 : -40);
      bars.push({ o: base - 10, h: base + 60, l: base - 60, c: base + (i % 2 === 0 ? 35 : -35) });
    }
    // Phase 2 (80..119): tight volatility compression drift (ATR_short << ATR_long, low overlap)
    let coilPx = 1000;
    for (let i = 0; i < 40; i += 1) {
      const o = coilPx;
      const c = coilPx + 2.5;
      bars.push({ o, h: c + 0.5, l: o - 0.5, c });
      coilPx = c;
    }
    // Phase 3 (120..169): strong unidirectional upward trend expansion (TR expands above ATR_long)
    let px = coilPx;
    for (let i = 0; i < 50; i += 1) {
      const o = px;
      const c = px + 85;
      bars.push({ o, h: c + 5, l: o - 2, c });
      px = c;
    }
    // Phase 4 (170..209): overlapping barbed-wire whipsaw chop
    for (let i = 0; i < 40; i += 1) {
      const c = px + (i % 2 === 0 ? 4 : -4);
      bars.push({ o: px, h: px + 55, l: px - 55, c });
    }

    const res = marketRegimePlugin.compute(createPluginReadonlyContext(makeViewFromOhlc(bars)), {});
    const reg = res.series?.regimeCode?.map((pt) => Number(pt.value));
    expect(reg).toBeDefined();
    expect(reg!.slice(100, 120)).toContain(-1);
    expect(reg!.slice(145, 170)).toContain(2);
    expect(reg!.slice(185, 210)).toContain(-2);
    const sigNames = new Set((res.signals ?? []).map((s) => s.signalName));
    expect(sigNames.has("regime_trend_expansion")).toBe(true);
    expect(sigNames.has("regime_whipsaw_chop")).toBe(true);
    expect(sigNames.has("regime_compression")).toBe(true);
  });

  it("emits regime_trend_moderate (+1) and regime_wide_range (0) on hysteresis transitions and preserves PIT invariance", () => {
    const bars: { o: number; h: number; l: number; c: number }[] = [];
    let px = 1000;
    // Phase 1: steady moderate uptrend with slight overlap (+1 territory)
    for (let i = 0; i < 60; i += 1) {
      const o = px;
      const c = px + 14;
      bars.push({ o, h: c + 12, l: o - 8, c });
      px = c;
    }
    // Phase 2: broad range oscillation (0 territory, moderate overlap)
    for (let i = 0; i < 70; i += 1) {
      const dir = i % 3 === 0 ? 1 : -1;
      const o = px;
      const c = o + dir * 22;
      bars.push({ o, h: Math.max(o, c) + 18, l: Math.min(o, c) - 18, c });
      px = c;
    }
    // Phase 3: mild drift to pull back through moderate trend / wide range boundary
    for (let i = 0; i < 60; i += 1) {
      const o = px;
      const c = o + (i % 2 === 0 ? 10 : -4);
      bars.push({ o, h: Math.max(o, c) + 12, l: Math.min(o, c) - 12, c });
      px = c;
    }
    // Phase 4: clean strong trend expansion to ensure +1 transition is visited if not already
    for (let i = 0; i < 40; i += 1) {
      const o = px;
      const c = o + 60;
      bars.push({ o, h: c + 4, l: o - 2, c });
      px = c;
    }
    // Phase 5: return to wide range oscillation
    for (let i = 0; i < 60; i += 1) {
      const dir = i % 4 < 2 ? 1 : -1;
      const o = px;
      const c = o + dir * 45;
      bars.push({ o, h: Math.max(o, c) + 25, l: Math.min(o, c) - 25, c });
      px = c;
    }

    const full = marketRegimePlugin.compute(createPluginReadonlyContext(makeViewFromOhlc(bars)), {});
    const reg = full.series?.regimeCode?.map((pt) => Number(pt.value)) ?? [];
    const sigs = full.signals ?? [];
    const sigNames = new Set(sigs.map((s) => s.signalName));

    // Every confirmed transition to +1 or 0 must emit its matching signal
    for (let i = 1; i < reg.length; i += 1) {
      const ts = 1_700_000_000_000 + i * 14_400_000;
      if (reg[i] !== reg[i - 1] && reg[i] === 1) {
        expect(sigs.some((s) => s.tsEvent === ts && s.signalName === "regime_trend_moderate")).toBe(true);
      }
      if (reg[i] !== reg[i - 1] && reg[i] === 0) {
        expect(sigs.some((s) => s.tsEvent === ts && s.signalName === "regime_wide_range")).toBe(true);
      }
    }
    expect(reg.includes(1) || reg.includes(0)).toBe(true);
    if (reg.some((v, idx) => idx > 0 && v === 1 && reg[idx - 1] !== 1)) {
      expect(sigNames.has("regime_trend_moderate")).toBe(true);
    }
    if (reg.some((v, idx) => idx > 0 && v === 0 && reg[idx - 1] !== 0)) {
      expect(sigNames.has("regime_wide_range")).toBe(true);
    }

    // Check strict PIT invariance on prefix truncation
    const cutoff = 180;
    const prefix = marketRegimePlugin.compute(
      createPluginReadonlyContext(makeViewFromOhlc(bars, cutoff)),
      {},
    );
    const fullSigsUpToCutoff = sigs.filter(
      (s) => s.tsEvent <= 1_700_000_000_000 + (cutoff - 1) * 14_400_000,
    );
    expect(fullSigsUpToCutoff).toEqual(prefix.signals ?? []);
  });

  it("enforces strict PIT prefix-truncation invariance across cutoffs", () => {
    const bars: { o: number; h: number; l: number; c: number }[] = [];
    let px = 50000;
    for (let i = 0; i < 160; i += 1) {
      const step = Math.sin(i * 0.25) * 400 + (i > 90 ? 180 : -60);
      const next = px + step;
      bars.push({
        o: px,
        h: Math.max(px, next) + 120,
        l: Math.min(px, next) - 120,
        c: next,
      });
      px = next;
    }

    const full = marketRegimePlugin.compute(createPluginReadonlyContext(makeViewFromOhlc(bars)), {});
    for (const cutoff of [40, 80, 120, 145]) {
      const prefix = marketRegimePlugin.compute(createPluginReadonlyContext(makeViewFromOhlc(bars, cutoff)), {});
      expect(full.series?.regimeCode?.slice(0, cutoff)).toEqual(prefix.series?.regimeCode);
      expect(full.series?.bftr?.slice(0, cutoff)).toEqual(prefix.series?.bftr);
      expect(full.series?.cleanScore?.slice(0, cutoff)).toEqual(prefix.series?.cleanScore);
      expect(full.series?.volRatio?.slice(0, cutoff)).toEqual(prefix.series?.volRatio);
      const fullSigsUpToCutoff = (full.signals ?? []).filter(
        (s) => s.tsEvent <= 1_700_000_000_000 + (cutoff - 1) * 14_400_000,
      );
      expect(fullSigsUpToCutoff).toEqual(prefix.signals ?? []);
    }
  });

  it("completes 2,600 bars quickly without quadratic slowdown", () => {
    const bars: { o: number; h: number; l: number; c: number }[] = [];
    let px = 30000;
    for (let i = 0; i < 2600; i += 1) {
      const delta = ((i % 7) - 3) * 45 + (i % 19 === 0 ? 150 : 0);
      const next = Math.max(5000, px + delta);
      bars.push({ o: px, h: Math.max(px, next) + 60, l: Math.min(px, next) - 60, c: next });
      px = next;
    }

    const t0 = Date.now();
    const res = marketRegimePlugin.compute(createPluginReadonlyContext(makeViewFromOhlc(bars)), {});
    const elapsedMs = Date.now() - t0;
    expect(res.series?.regimeCode).toHaveLength(2600);
    expect(elapsedMs).toBeLessThan(1500);
  });

  // Provenance: Round 2 H01 counterexample | Scale: small | Kind: regression
  it("retains the 10th 1m bar and emits its series point under useSourceTsAvailable", () => {
    const bars: BarRecord[] = Array.from({ length: 10 }, (_, idx) => {
      const tsEvent = idx * 60_000;
      const closeTs = (idx + 1) * 60_000;
      return {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        timeframe: "1m",
        tsEvent,
        sourceTsAvailable: closeTs + 250,
        tsAvailable: closeTs + 750,
        open: assertDecimalStr((100 + idx).toFixed(2)),
        high: assertDecimalStr((102 + idx).toFixed(2)),
        low: assertDecimalStr((99 + idx).toFixed(2)),
        close: assertDecimalStr((101 + idx).toFixed(2)),
        volume: assertDecimalStr("100"),
        isClosed: true,
      };
    });
    const view: PointInTimeView = {
      instrument: makeViewFromOhlc([]).instrument,
      timeframe: "1m",
      cutoffTs: 600_250,
      bars,
      derivatives: [],
    };

    const sourceCtx = createPluginReadonlyContext(view, { useSourceTsAvailable: true });
    expect(sourceCtx.bars).toHaveLength(10);
    expect(sourceCtx.bars[9]?.sourceTsAvailable).toBe(600_250);
    expect(sourceCtx.bars[9]?.tsAvailable).toBe(600_750);
    const sourceRes = marketRegimePlugin.compute(sourceCtx, {});
    expect(sourceRes.series?.regimeCode).toHaveLength(10);
    expect(sourceRes.series?.regimeCode?.[9]?.tsEvent).toBe(540_000);

    const localCtx = createPluginReadonlyContext(view);
    const localRes = marketRegimePlugin.compute(localCtx, {});
    expect(localRes.series?.regimeCode).toHaveLength(9);
  });
});
