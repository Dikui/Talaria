import {
  BarRecordSchema,
  DerivativeRecordSchema,
  addDec,
  assertDecimalStr,
  maxDec,
  minDec,
  roundToTick,
  subDec,
  type BarRecord,
  type DecimalStr,
  type DerivativeRecord,
  type MarketTickEvent,
  type Timeframe,
} from "@talaria/types";
import type { FixtureFeedPayload } from "@talaria/data-foundation";

export const DEMO_BASE_TS = 1_700_000_000_000;

export interface DemoFixturesBundle {
  readonly payload: FixtureFeedPayload;
  readonly cutoffTs: number;
  readonly lastBtcBarTs: number;
  readonly lastBtcClose: DecimalStr;
}

const BTC_OFFSETS = [
  "0.0",
  "40.0",
  "75.0",
  "30.0",
  "90.0",
  "140.0",
  "110.0",
  "60.0",
  "20.0",
  "-30.0",
  "-70.0",
  "-20.0",
  "35.0",
  "95.0",
  "160.0",
  "210.0",
  "185.0",
  "140.0",
  "190.0",
  "250.0",
  "300.0",
  "270.0",
  "220.0",
  "170.0",
  "215.0",
  "280.0",
  "330.0",
  "310.0",
  "260.0",
  "295.0",
];

function generateBarSeries(params: {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly intervalMs: number;
  readonly baseTs: number;
  readonly basePrice: DecimalStr;
  readonly priceTick: DecimalStr;
  readonly spread: DecimalStr;
  readonly count: number;
}): { readonly bars: readonly BarRecord[]; readonly lastClose: DecimalStr; readonly lastTs: number } {
  const bars: BarRecord[] = [];
  let prevClose = params.basePrice;

  for (let i = 0; i < params.count; i += 1) {
    const tsEvent = params.baseTs + i * params.intervalMs;
    const tsAvailable = tsEvent + params.intervalMs;
    const offset = assertDecimalStr(BTC_OFFSETS[i % BTC_OFFSETS.length]!);
    const close = roundToTick(addDec(params.basePrice, offset), params.priceTick, "nearest");
    const open = prevClose;
    const high = roundToTick(addDec(maxDec(open, close), params.spread), params.priceTick, "ceil");
    const low = roundToTick(subDec(minDec(open, close), params.spread), params.priceTick, "floor");

    bars.push(
      BarRecordSchema.parse({
        instrumentId: params.instrumentId,
        timeframe: params.timeframe,
        tsEvent,
        tsAvailable,
        open,
        high,
        low,
        close,
        volume: assertDecimalStr("12.500"),
        isClosed: true,
      }),
    );
    prevClose = close;
  }

  return {
    bars,
    lastClose: prevClose,
    lastTs: params.baseTs + (params.count - 1) * params.intervalMs,
  };
}

/**
 * Generates deterministic offline bar & derivative fixtures for `--demo-fixtures` mode.
 */
export function buildDefaultDemoFixtures(baseTs: number = DEMO_BASE_TS): DemoFixturesBundle {
  const btc1m = generateBarSeries({
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
    intervalMs: 60_000,
    baseTs,
    basePrice: assertDecimalStr("50000.0"),
    priceTick: assertDecimalStr("0.1"),
    spread: assertDecimalStr("25.0"),
    count: 30,
  });

  const btc15m = generateBarSeries({
    instrumentId: "BTC-USDT-PERP",
    timeframe: "15m",
    intervalMs: 15 * 60_000,
    baseTs,
    basePrice: assertDecimalStr("49800.0"),
    priceTick: assertDecimalStr("0.1"),
    spread: assertDecimalStr("80.0"),
    count: 10,
  });

  const eth1m = generateBarSeries({
    instrumentId: "ETH-USDT-PERP",
    timeframe: "1m",
    intervalMs: 60_000,
    baseTs,
    basePrice: assertDecimalStr("3000.00"),
    priceTick: assertDecimalStr("0.01"),
    spread: assertDecimalStr("4.50"),
    count: 30,
  });

  const derivatives: DerivativeRecord[] = [];
  for (let i = 0; i < 6; i += 1) {
    const tsEvent = baseTs + i * 5 * 60_000;
    const tsAvailable = tsEvent + 60_000;
    derivatives.push(
      DerivativeRecordSchema.parse({
        instrumentId: "BTC-USDT-PERP",
        kind: "mark_price",
        tsEvent,
        tsAvailable,
        value: assertDecimalStr(btc1m.bars[i * 5]?.close ?? "50000.0"),
      }),
      DerivativeRecordSchema.parse({
        instrumentId: "BTC-USDT-PERP",
        kind: "funding_rate",
        tsEvent,
        tsAvailable,
        value: assertDecimalStr("0.0001"),
        nextFundingTs: baseTs + 8 * 3_600_000,
      }),
      DerivativeRecordSchema.parse({
        instrumentId: "BTC-USDT-PERP",
        kind: "open_interest",
        tsEvent,
        tsAvailable,
        value: assertDecimalStr("12500.000"),
      }),
    );
  }

  const cutoffTs = btc1m.lastTs + 60_000;
  return {
    payload: {
      bars: [...btc1m.bars, ...btc15m.bars, ...eth1m.bars],
      derivatives,
    },
    cutoffTs,
    lastBtcBarTs: btc1m.lastTs,
    lastBtcClose: btc1m.lastClose,
  };
}

/**
 * Generates a deterministic intra-bar or closed tick for periodic demo fixture streaming.
 */
export function buildDemoTick(
  step: number,
  baseBarTs: number,
  anchorClose: DecimalStr,
): MarketTickEvent {
  const barIndex = Math.floor(step / 3) + 1;
  const subStep = step % 3;
  const tsEvent = baseBarTs + barIndex * 60_000;
  const isClosed = subStep === 2;
  const tsAvailable = tsEvent + (subStep + 1) * 20_000;
  const delta = assertDecimalStr(subStep === 0 ? "15.0" : subStep === 1 ? "35.0" : "25.0");
  const close = roundToTick(addDec(anchorClose, delta), assertDecimalStr("0.1"), "nearest");
  const high = roundToTick(addDec(close, assertDecimalStr("20.0")), assertDecimalStr("0.1"), "ceil");
  const low = roundToTick(subDec(anchorClose, assertDecimalStr("15.0")), assertDecimalStr("0.1"), "floor");

  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent,
    tsAvailable,
    isBarClosed: isClosed,
    bar: BarRecordSchema.parse({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent,
      tsAvailable,
      open: anchorClose,
      high,
      low,
      close,
      volume: assertDecimalStr("4.200"),
      isClosed,
    }),
  };
}
