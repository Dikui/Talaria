import { describe, expect, it } from "vitest";
import { assertDecimalStr, type Instrument } from "@talaria/types";
import { createDefaultSubAccountConfig, previewSizing } from "../src/execution/index.js";

function makeBtcPerp(): Instrument {
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    venue: "binance",
    symbol: "BTC/USDT:USDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 1,
    qtyScale: 3,
    minQty: assertDecimalStr("0.001"),
    maxQty: assertDecimalStr("1000"),
    minNotional: assertDecimalStr("5"),
    maxLeverage: 125,
    defaultMakerFeeRate: assertDecimalStr("0.0002"),
    defaultTakerFeeRate: assertDecimalStr("0.0005"),
    liquidationFeeRate: assertDecimalStr("0.005"),
    active: true,
  };
}

describe("Position Sizer (previewSizing)", () => {
  it("computes r_unit qty with friction buffer, qtyStep floor, and executes well under 5ms", () => {
    const inst = makeBtcPerp();
    const sub = createDefaultSubAccountConfig("paper-default", 1_700_000_000_000, {
      initialBalance: assertDecimalStr("10000"),
      defaultRUnitPct: assertDecimalStr("1"),
      maxLeverage: 20,
    });

    const t0 = performance.now();
    const decision = previewSizing({
      request: {
        instrumentId: inst.instrumentId,
        direction: "long",
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitPrice: assertDecimalStr("52500"),
        sizingMode: "r_unit",
        leverage: 10,
      },
      instrument: inst,
      accountEquity: assertDecimalStr("10000"),
      subAccount: sub,
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(5);
    expect(Number(decision.qty)).toBeGreaterThan(0);
    // 1% of 10000 = 100$ risk; stop distance 1000 + friction => qty slightly below 0.1
    expect(decision.qty).toBe("0.09");
    expect(Number(decision.riskAmount)).toBeLessThanOrEqual(100);
    expect(Number(decision.estimatedLiquidationPrice)).toBeLessThan(49000);
    expect(Number(decision.netRR)).toBeGreaterThan(2);
    expect(decision.clampedByLeverageRedline).toBe(false);
  });

  it("applies high-volatility dynamic downshift, probeRatio, and composite leverage redline clamping", () => {
    const inst = makeBtcPerp();
    const sub = createDefaultSubAccountConfig("paper-default", 1_700_000_000_000, {
      initialBalance: assertDecimalStr("10000"),
      maxCompositeLeverage: assertDecimalStr("4"),
      highVolPercentileThreshold: assertDecimalStr("80"),
      highVolRiskScale: assertDecimalStr("0.5"),
    });

    const highVolProbe = previewSizing({
      request: {
        instrumentId: inst.instrumentId,
        direction: "long",
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        sizingMode: "r_unit",
        volatilityPercentile: assertDecimalStr("90"),
        probeRatio: assertDecimalStr("0.5"),
      },
      instrument: inst,
      accountEquity: assertDecimalStr("10000"),
      subAccount: sub,
    });

    expect(highVolProbe.volatilityDownshiftFactor).toBe("0.5");
    expect(highVolProbe.probeRatioApplied).toBe("0.5");
    expect(highVolProbe.rUnitPctEffective).toBe("0.5");

    // Composite leverage cap clamp when already holding 18,000 notional under 2x downshifted redline (= 20,000 max)
    const clamped = previewSizing({
      request: {
        instrumentId: inst.instrumentId,
        direction: "long",
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        sizingMode: "fixed_notional",
        fixedNotional: assertDecimalStr("5000"),
        volatilityPercentile: assertDecimalStr("90"),
      },
      instrument: inst,
      accountEquity: assertDecimalStr("10000"),
      subAccount: sub,
      currentOpenNotional: assertDecimalStr("18000"),
    });

    expect(clamped.clampedByLeverageRedline).toBe(true);
    expect(Number(clamped.notional)).toBeLessThanOrEqual(2000);
  });

  it("auto-derives the highest isolated order leverage that keeps liquidation beyond the stop plus buffer", () => {
    const inst = makeBtcPerp();
    const sub = createDefaultSubAccountConfig("paper-default", 1_700_000_000_000, {
      initialBalance: assertDecimalStr("10000"),
      maxLeverage: 75,
      liqSafetyBufferPct: assertDecimalStr("1"),
    });
    const base = {
      instrumentId: inst.instrumentId,
      direction: "long" as const,
      entryPrice: assertDecimalStr("50000"),
      sizingMode: "r_unit" as const,
    };

    // 2% stop: liq must sit at or below 48500 -> 25x (mmr 0.4% + liq fee 0.5% + 1% buffer)
    const wide = previewSizing({
      request: { ...base, stopLossPrice: assertDecimalStr("49000") },
      instrument: inst,
      accountEquity: assertDecimalStr("10000"),
      subAccount: sub,
    });
    expect(wide.leverageMode).toBe("auto");
    expect(wide.appliedLeverage).toBe(25);
    expect(Number(wide.estimatedLiquidationPrice)).toBeLessThanOrEqual(48500);
    // Same R-unit exposure regardless of order leverage: ~0.5x composite contribution
    expect(Number(wide.estimatedLeverage)).toBeLessThan(0.6);
    expect(Number(wide.initialMargin)).toBeCloseTo(Number(wide.notional) / 25, 6);

    // Tighter 1% stop allows higher order leverage (34x), still bounded by the buffer
    const tight = previewSizing({
      request: { ...base, stopLossPrice: assertDecimalStr("49500") },
      instrument: inst,
      accountEquity: assertDecimalStr("10000"),
      subAccount: sub,
    });
    expect(tight.appliedLeverage).toBe(34);
    expect(Number(tight.estimatedLiquidationPrice)).toBeLessThanOrEqual(49000);

    // Short side mirrors the rule
    const short = previewSizing({
      request: { ...base, direction: "short", stopLossPrice: assertDecimalStr("51000") },
      instrument: inst,
      accountEquity: assertDecimalStr("10000"),
      subAccount: sub,
    });
    expect(short.appliedLeverage).toBeGreaterThan(1);
    expect(Number(short.estimatedLiquidationPrice)).toBeGreaterThanOrEqual(51500);

    // Sub-account cap still wins over the derived value
    const capped = previewSizing({
      request: { ...base, stopLossPrice: assertDecimalStr("49500") },
      instrument: inst,
      accountEquity: assertDecimalStr("10000"),
      subAccount: { ...sub, maxLeverage: 20 },
    });
    expect(capped.appliedLeverage).toBe(20);

    // Explicit leverage stays manual (even if unsafe; the risk guard denies it later)
    const manual = previewSizing({
      request: { ...base, stopLossPrice: assertDecimalStr("49000"), leverage: 60 },
      instrument: inst,
      accountEquity: assertDecimalStr("10000"),
      subAccount: sub,
    });
    expect(manual.leverageMode).toBe("manual");
    expect(manual.appliedLeverage).toBe(60);
  });
});
