import {
  BarRecordSchema,
  DerivativeRecordSchema,
  TIMEFRAMES,
  addDec,
  assertDecimalStr,
  divDec,
  maxDec,
  minDec,
  mulDec,
  roundToTick,
  subDec,
  type BarRecord,
  type DecimalStr,
  type DerivativeRecord,
  type Instrument,
  type MarketTickEvent,
  type Timeframe,
} from "@talaria/types";
import {
  BINANCE_EXCHANGE_MARKETS,
  OKX_EXCHANGE_MARKETS,
  timeframeToMs,
  type FixtureFeedPayload,
} from "@talaria/data-foundation";

export const DEMO_BASE_TS = 1_700_000_000_000;
const DEMO_BAR_COUNT = 60;

const MARKET_BASE_PRICES: Readonly<Record<string, DecimalStr>> = {
  BTC: assertDecimalStr("50000"),
  ETH: assertDecimalStr("3000"),
  SOL: assertDecimalStr("145"),
  BNB: assertDecimalStr("610"),
  XRP: assertDecimalStr("1.45"),
  DOGE: assertDecimalStr("0.185"),
  ADA: assertDecimalStr("0.72"),
  AVAX: assertDecimalStr("36.5"),
  LINK: assertDecimalStr("18.2"),
  SUI: assertDecimalStr("3.15"),
  DOT: assertDecimalStr("6.8"),
  NEAR: assertDecimalStr("5.4"),
  LTC: assertDecimalStr("88"),
  APT: assertDecimalStr("9.2"),
  ARB: assertDecimalStr("0.95"),
  OP: assertDecimalStr("1.85"),
  FIL: assertDecimalStr("4.8"),
  ATOM: assertDecimalStr("7.5"),
  UNI: assertDecimalStr("10.4"),
  AAVE: assertDecimalStr("165"),
};

const TIMEFRAME_SCALE: Readonly<Record<Timeframe, DecimalStr>> = {
  "1m": assertDecimalStr("1"),
  "3m": assertDecimalStr("1.4"),
  "5m": assertDecimalStr("1.8"),
  "15m": assertDecimalStr("2.6"),
  "30m": assertDecimalStr("3.4"),
  "1h": assertDecimalStr("4.5"),
  "2h": assertDecimalStr("6"),
  "4h": assertDecimalStr("8.5"),
  "6h": assertDecimalStr("10"),
  "8h": assertDecimalStr("11.5"),
  "12h": assertDecimalStr("14"),
  "1d": assertDecimalStr("18"),
  "3d": assertDecimalStr("26"),
  "1w": assertDecimalStr("38"),
  "1M": assertDecimalStr("60"),
};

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
  readonly cutoffTs: number;
  readonly basePrice: DecimalStr;
  readonly priceTick: DecimalStr;
  readonly baseSpread: DecimalStr;
  readonly offsetMultiplier?: DecimalStr;
  readonly volume: DecimalStr;
  readonly count: number;
}): { readonly bars: readonly BarRecord[]; readonly lastClose: DecimalStr; readonly lastTs: number } {
  const intervalMs = timeframeToMs(params.timeframe);
  const startTs = params.cutoffTs - params.count * intervalMs;
  const scale = TIMEFRAME_SCALE[params.timeframe];
  const spread = mulDec(params.baseSpread, scale);
  const bars: BarRecord[] = [];
  let prevClose = params.basePrice;

  for (let i = 0; i < params.count; i += 1) {
    const tsEvent = startTs + i * intervalMs;
    const tsAvailable = tsEvent + intervalMs;
    const rawOffset = assertDecimalStr(BTC_OFFSETS[i % BTC_OFFSETS.length]!);
    const unitOffset = params.offsetMultiplier
      ? mulDec(rawOffset, params.offsetMultiplier)
      : rawOffset;
    const scaledOffset = mulDec(unitOffset, scale);
    const close = roundToTick(addDec(params.basePrice, scaledOffset), params.priceTick, "nearest");
    const open = prevClose;
    const high = roundToTick(addDec(maxDec(open, close), spread), params.priceTick, "ceil");
    const low = roundToTick(subDec(minDec(open, close), spread), params.priceTick, "floor");
    const buyRatio = assertDecimalStr(i % 3 === 1 ? "0.45" : "0.56");
    const takerBuyVolume = mulDec(params.volume, buyRatio);
    const quoteVolume = mulDec(close, params.volume);
    const takerBuyQuoteVolume = mulDec(close, takerBuyVolume);

    bars.push({
      instrumentId: params.instrumentId,
      timeframe: params.timeframe,
      tsEvent,
      tsAvailable,
      open,
      high,
      low,
      close,
      volume: params.volume,
      quoteVolume,
      takerBuyVolume,
      takerBuyQuoteVolume,
      isClosed: true,
    });
    prevClose = close;
  }

  return {
    bars,
    lastClose: prevClose,
    lastTs: startTs + (params.count - 1) * intervalMs,
  };
}

function generateInstrumentDemoBars(
  instrument: Instrument,
  timeframe: Timeframe,
  cutoffTs: number,
  count: number = DEMO_BAR_COUNT,
): readonly BarRecord[] {
  const rawBasePrice = MARKET_BASE_PRICES[instrument.baseAsset] ?? assertDecimalStr("100");
  const basePrice =
    instrument.contractType === "spot"
      ? roundToTick(
          mulDec(rawBasePrice, assertDecimalStr("0.9992")),
          instrument.priceTick,
          "nearest",
        )
      : rawBasePrice;
  const refBtcPrice = assertDecimalStr("50000");
  const offsetMultiplier = divDec(basePrice, refBtcPrice);
  const rawSpread = mulDec(basePrice, assertDecimalStr("0.0005"));
  const roundedSpread = roundToTick(rawSpread, instrument.priceTick, "ceil");
  const baseSpread = maxDec(roundedSpread, instrument.priceTick);
  const volume =
    instrument.qtyStep === assertDecimalStr("1")
      ? assertDecimalStr("25000")
      : assertDecimalStr("120");

  return generateBarSeries({
    instrumentId: instrument.instrumentId,
    timeframe,
    cutoffTs,
    basePrice,
    priceTick: instrument.priceTick,
    baseSpread,
    offsetMultiplier,
    volume,
    count,
  }).bars;
}

/**
 * Generates deterministic offline bar & derivative fixtures across all 15 `TIMEFRAMES`
 * plus an on-demand fallback generator for all discoverable exchange markets in `--demo-fixtures` mode.
 */
export function buildDefaultDemoFixtures(baseTs: number = DEMO_BASE_TS): DemoFixturesBundle {
  const cutoffTs = baseTs + 30 * 60_000;
  const allBars: BarRecord[] = [];
  let btc1m: { readonly bars: readonly BarRecord[]; readonly lastClose: DecimalStr; readonly lastTs: number } | null = null;

  const btcBasePrice = assertDecimalStr("50000.0");
  const btcTick = assertDecimalStr("0.1");
  const btcSpread = assertDecimalStr("25.0");
  const btcVolume = assertDecimalStr("12.500");

  const ethBasePrice = assertDecimalStr("3000.00");
  const ethTick = assertDecimalStr("0.01");
  const ethSpread = assertDecimalStr("1.50");
  const ethOffsetMult = assertDecimalStr("0.06");
  const ethVolume = assertDecimalStr("85.000");

  for (const tf of TIMEFRAMES) {
    for (const id of ["OKX:BTC-USDT-PERP", "BTC-USDT-PERP"] as const) {
      const btcSeries = generateBarSeries({
        instrumentId: id,
        timeframe: tf,
        cutoffTs,
        basePrice: btcBasePrice,
        priceTick: btcTick,
        baseSpread: btcSpread,
        volume: btcVolume,
        count: DEMO_BAR_COUNT,
      });
      allBars.push(...btcSeries.bars);
      if (tf === "1m" && id === "BTC-USDT-PERP") {
        btc1m = btcSeries;
      }
    }

    for (const id of ["OKX:ETH-USDT-PERP", "ETH-USDT-PERP"] as const) {
      const ethSeries = generateBarSeries({
        instrumentId: id,
        timeframe: tf,
        cutoffTs,
        basePrice: ethBasePrice,
        priceTick: ethTick,
        baseSpread: ethSpread,
        offsetMultiplier: ethOffsetMult,
        volume: ethVolume,
        count: DEMO_BAR_COUNT,
      });
      allBars.push(...ethSeries.bars);
    }
  }

  const btc1mSeries = btc1m!;
  const derivatives: DerivativeRecord[] = [];
  const nextFundingTs = baseTs + 8 * 3_600_000;
  for (let i = 0; i < 12; i += 1) {
    const barIdx = Math.min(btc1mSeries.bars.length - 1, i * 5 + 4);
    const sampleBar = btc1mSeries.bars[barIdx]!;
    const tsEvent = sampleBar.tsEvent;
    const tsAvailable = tsEvent + 60_000;
    const btcMark = sampleBar.close;
    const btcIndex = roundToTick(subDec(btcMark, assertDecimalStr("12.0")), btcTick, "nearest");
    const ethMark = roundToTick(mulDec(btcMark, assertDecimalStr("0.06")), ethTick, "nearest");
    const ethIndex = roundToTick(subDec(ethMark, assertDecimalStr("0.75")), ethTick, "nearest");
    const oiQty = addDec(assertDecimalStr("12500.000"), assertDecimalStr(String(i * 180)));
    const oiUsd = mulDec(oiQty, btcMark);
    const lsRatio = assertDecimalStr((1.12 + (i % 4) * 0.04).toFixed(2));
    const accRatio = assertDecimalStr((1.05 + (i % 3) * 0.03).toFixed(2));
    const takerBuy = assertDecimalStr(String(480 + i * 25));
    const takerSell = assertDecimalStr(String(430 + i * 18));

    for (const target of [
      { id: "OKX:BTC-USDT-PERP", mark: btcMark, index: btcIndex, oi: oiQty, oiVal: oiUsd },
      { id: "BTC-USDT-PERP", mark: btcMark, index: btcIndex, oi: oiQty, oiVal: oiUsd },
      {
        id: "OKX:ETH-USDT-PERP",
        mark: ethMark,
        index: ethIndex,
        oi: assertDecimalStr("84000.000"),
        oiVal: mulDec(assertDecimalStr("84000.000"), ethMark),
      },
    ] as const) {
      derivatives.push(
        DerivativeRecordSchema.parse({
          instrumentId: target.id,
          kind: "mark_price",
          tsEvent,
          tsAvailable,
          value: target.mark,
        }),
        DerivativeRecordSchema.parse({
          instrumentId: target.id,
          kind: "index_price",
          tsEvent,
          tsAvailable,
          value: target.index,
        }),
        DerivativeRecordSchema.parse({
          instrumentId: target.id,
          kind: "premium_index",
          tsEvent,
          tsAvailable,
          value: assertDecimalStr("0.00024"),
        }),
        DerivativeRecordSchema.parse({
          instrumentId: target.id,
          kind: "funding_rate",
          tsEvent,
          tsAvailable,
          value: assertDecimalStr("0.00012"),
          nextFundingTs,
          fundingIntervalHours: 8,
        }),
        DerivativeRecordSchema.parse({
          instrumentId: target.id,
          kind: "open_interest",
          tsEvent,
          tsAvailable,
          value: target.oi,
        }),
        DerivativeRecordSchema.parse({
          instrumentId: target.id,
          kind: "open_interest_value",
          tsEvent,
          tsAvailable,
          value: target.oiVal,
        }),
        DerivativeRecordSchema.parse({
          instrumentId: target.id,
          kind: "taker_buy_volume",
          tsEvent,
          tsAvailable,
          value: takerBuy,
        }),
        DerivativeRecordSchema.parse({
          instrumentId: target.id,
          kind: "taker_sell_volume",
          tsEvent,
          tsAvailable,
          value: takerSell,
        }),
        DerivativeRecordSchema.parse({
          instrumentId: target.id,
          kind: "top_long_short_position_ratio",
          tsEvent,
          tsAvailable,
          value: lsRatio,
        }),
        DerivativeRecordSchema.parse({
          instrumentId: target.id,
          kind: "top_long_short_account_ratio",
          tsEvent,
          tsAvailable,
          value: accRatio,
        }),
        DerivativeRecordSchema.parse({
          instrumentId: target.id,
          kind: "global_long_short_ratio",
          tsEvent,
          tsAvailable,
          value: assertDecimalStr("1.08"),
        }),
      );
    }
  }

  return {
    payload: {
      bars: allBars,
      derivatives,
      discoverableInstruments: [...OKX_EXCHANGE_MARKETS, ...BINANCE_EXCHANGE_MARKETS],
      fallbackBarGenerator: (instrument, timeframe) =>
        generateInstrumentDemoBars(instrument, timeframe, cutoffTs, DEMO_BAR_COUNT),
    },
    cutoffTs,
    lastBtcBarTs: btc1mSeries.lastTs,
    lastBtcClose: btc1mSeries.lastClose,
  };
}

/**
 * Generates a deterministic intra-bar or closed tick for periodic demo fixture streaming.
 */
export function buildDemoTick(
  step: number,
  baseBarTs: number,
  anchorClose: DecimalStr,
  instrumentId = "BTC-USDT-PERP",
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
  const volume = assertDecimalStr("4.200");
  const takerBuyVolume = assertDecimalStr("2.450");

  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable,
    isBarClosed: isClosed,
    bar: BarRecordSchema.parse({
      instrumentId,
      timeframe: "1m",
      tsEvent,
      tsAvailable,
      open: anchorClose,
      high,
      low,
      close,
      volume,
      quoteVolume: mulDec(close, volume),
      takerBuyVolume,
      takerBuyQuoteVolume: mulDec(close, takerBuyVolume),
      isClosed,
    }),
  };
}
