/**
 * Tests for ResearchScanner VenueDataCapability & local per-kind coverage guard.
 * Provenance: Ticket 04 (tiered-data-storage-and-venue-capabilities), ADR-0006.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DERIVATIVE_KINDS,
  assertDecimalStr,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
} from "@talaria/types";
import {
  BINANCE_EXCHANGE_MARKETS,
  TalariaDataFoundation,
} from "@talaria/data-foundation";
import { createResearchScanner, runResearchCli } from "../src/index.js";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const BINANCE_OI_START_TS = Date.UTC(2020, 8, 1, 0, 0, 0); // 2020-09-01T00:00:00Z
const PLUGINS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../plugins",
);

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-research-cov-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeHourlyBar(
  instrumentId: string,
  tsEvent: number,
  price = "10000",
  withTakerBuy = false,
): BarRecord {
  return {
    instrumentId,
    timeframe: "1h",
    tsEvent,
    tsAvailable: tsEvent + HOUR_MS,
    open: assertDecimalStr(price),
    high: assertDecimalStr(String(Number(price) + 50)),
    low: assertDecimalStr(String(Number(price) - 50)),
    close: assertDecimalStr(price),
    volume: assertDecimalStr("200"),
    ...(withTakerBuy ? { takerBuyVolume: assertDecimalStr("120") } : {}),
    isClosed: true,
  };
}

function makeDeriv(
  instrumentId: string,
  kind: DerivativeKind,
  tsEvent: number,
  value = "10000",
): DerivativeRecord {
  return {
    instrumentId,
    kind,
    tsEvent,
    tsAvailable: tsEvent + 5_000,
    value: assertDecimalStr(value),
  };
}

describe("Research Tool Coverage Guard (Ticket 04)", () => {
  it("warns on Binance open_interest before 2020-09-01 and passes cleanly when window >= 2020-09-01", async () => {
    const dataDir = makeTempDir();
    const startTs = Date.UTC(2020, 7, 29, 0, 0, 0); // 2020-08-29
    const endTs = Date.UTC(2020, 8, 2, 12, 0, 0); // 2020-09-02 12:00

    const writer = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 1000,
      now: () => endTs + HOUR_MS,
    });

    const stepMs = 4 * HOUR_MS;
    for (let ts = startTs; ts <= endTs; ts += stepMs) {
      await writer.ingestBar({
        ...makeHourlyBar("BINANCE:BTC-USDT-PERP", ts, "11500", true),
        timeframe: "4h",
        tsAvailable: ts + stepMs,
      });
      if (ts >= BINANCE_OI_START_TS) {
        await writer.ingestDerivative(
          makeDeriv("BINANCE:BTC-USDT-PERP", "open_interest", ts, "50000"),
        );
      }
    }
    await writer.flushColdStore();
    await writer.close();

    const scanner = createResearchScanner({
      dataDir,
      pluginsDir: PLUGINS_DIR,
      now: () => endTs + stepMs,
    });

    // Scan window straddling 2020-09-01 must emit both venue history bound and local partial coverage warnings
    const preReport = await scanner.scan({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "4h",
      startTs,
      endTs,
      pluginIds: ["structure.liquidation-clusters"],
      warmupBars: 5,
      horizonBars: 2,
    });

    expect(
      preReport.warnings.some(
        (w) =>
          w.code === "VENUE_DERIVATIVE_HISTORY_BOUND" &&
          w.dataKind === "open_interest" &&
          w.venue === "binance" &&
          w.venueEarliestTs === BINANCE_OI_START_TS &&
          w.pluginIds.includes("structure.liquidation-clusters"),
      ),
    ).toBe(true);
    expect(
      preReport.warnings.some(
        (w) =>
          w.code === "PARTIAL_DERIVATIVE_COVERAGE" &&
          w.dataKind === "open_interest" &&
          w.localEarliestTs === BINANCE_OI_START_TS,
      ),
    ).toBe(true);

    // Scan window starting at 2020-09-01 where OI is fully archived produces zero warnings
    const postReport = await scanner.scan({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "4h",
      startTs: BINANCE_OI_START_TS,
      endTs,
      pluginIds: ["structure.liquidation-clusters"],
      warmupBars: 5,
      horizonBars: 2,
    });
    expect(postReport.warnings).toEqual([]);

    await scanner.close();
  }, 15_000);

  it("warns on OKX taker_buy_volume/taker_sell_volume older than 5 days while Binance bar-level takerBuyVolume needs no warning", async () => {
    const dataDir = makeTempDir();
    const refNowTs = Date.UTC(2026, 11, 10, 0, 0, 0);
    const startTs = refNowTs - 10 * DAY_MS;
    const fiveDaysAgo = refNowTs - 5 * DAY_MS;

    const writer = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 2000,
      now: () => refNowTs,
    });

    // Seed 10 days of 4h bars on BOTH OKX (no bar takerBuyVolume) and BINANCE (bar takerBuyVolume present)
    // and taker_buy_volume/taker_sell_volume on OKX only for the recent 5 days
    const stepMs = 4 * HOUR_MS;
    for (let ts = startTs; ts <= refNowTs; ts += stepMs) {
      await writer.ingestBar({
        ...makeHourlyBar("OKX:BTC-USDT-PERP", ts, "95000", false),
        timeframe: "4h",
        tsAvailable: ts + stepMs,
      });
      await writer.ingestBar({
        ...makeHourlyBar("BINANCE:BTC-USDT-PERP", ts, "95000", true),
        timeframe: "4h",
        tsAvailable: ts + stepMs,
      });
      if (ts >= fiveDaysAgo) {
        await writer.ingestDerivative(makeDeriv("OKX:BTC-USDT-PERP", "taker_buy_volume", ts, "300"));
        await writer.ingestDerivative(makeDeriv("OKX:BTC-USDT-PERP", "taker_sell_volume", ts, "250"));
      }
      // Seed full 10d taker_buy_volume & taker_sell_volume on BINANCE to verify cross-venue isolation
      await writer.ingestDerivative(
        makeDeriv("BINANCE:BTC-USDT-PERP", "taker_buy_volume", ts, "900"),
      );
      await writer.ingestDerivative(
        makeDeriv("BINANCE:BTC-USDT-PERP", "taker_sell_volume", ts, "800"),
      );
    }
    await writer.flushColdStore();
    await writer.close();

    const scanner = createResearchScanner({
      dataDir,
      pluginsDir: PLUGINS_DIR,
      now: () => refNowTs,
    });

    // OKX scan across [now - 10d .. now - 6d] with indicator.orderflow-cvd -> must warn, never borrow Binance
    const okxOldReport = await scanner.scan({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "4h",
      startTs,
      endTs: refNowTs - 6 * DAY_MS,
      pluginIds: ["indicator.orderflow-cvd"],
      warmupBars: 5,
      horizonBars: 2,
      referenceTs: refNowTs,
    });

    expect(
      okxOldReport.warnings.some(
        (w) =>
          w.code === "VENUE_DERIVATIVE_LOOKBACK_BOUND" &&
          w.dataKind === "taker_buy_volume" &&
          w.venue === "okx" &&
          w.venueMaxLookbackDays === 5,
      ),
    ).toBe(true);
    expect(
      okxOldReport.warnings.some(
        (w) =>
          w.code === "PARTIAL_DERIVATIVE_COVERAGE" &&
          w.dataKind === "taker_buy_volume" &&
          w.localEarliestTs === fiveDaysAgo,
      ),
    ).toBe(true);
    expect(
      okxOldReport.warnings.some(
        (w) =>
          w.code === "VENUE_DERIVATIVE_LOOKBACK_BOUND" &&
          w.dataKind === "taker_sell_volume" &&
          w.venueMaxLookbackDays === 5,
      ),
    ).toBe(true);

    // OKX scan within recent 5d produces zero warnings
    const okxRecentReport = await scanner.scan({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "4h",
      startTs: fiveDaysAgo,
      endTs: refNowTs,
      pluginIds: ["indicator.orderflow-cvd"],
      warmupBars: 5,
      horizonBars: 2,
      referenceTs: refNowTs,
    });
    expect(okxRecentReport.warnings).toEqual([]);

    // Binance 10d scan with bar-level takerBuyVolume produces zero warnings
    const binanceReport = await scanner.scan({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "4h",
      startTs,
      endTs: refNowTs,
      pluginIds: ["indicator.orderflow-cvd"],
      warmupBars: 5,
      horizonBars: 2,
      referenceTs: refNowTs,
    });
    expect(binanceReport.warnings).toEqual([]);

    await scanner.close();
  });

  it("never borrows open_interest or other derivatives cross-venue when OKX is missing local OI", async () => {
    const dataDir = makeTempDir();
    const refNowTs = Date.UTC(2026, 11, 10, 0, 0, 0);
    const startTs = refNowTs - 10 * DAY_MS;

    const writer = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 1000,
      now: () => refNowTs,
    });

    const stepMs = DAY_MS;
    for (let ts = startTs; ts <= refNowTs; ts += stepMs) {
      await writer.ingestBar({
        ...makeHourlyBar("BINANCE:BTC-USDT-PERP", ts, "95000", true),
        timeframe: "1d",
        tsAvailable: ts + stepMs,
      });
      await writer.ingestBar({
        ...makeHourlyBar("OKX:BTC-USDT-PERP", ts, "95000", false),
        timeframe: "1d",
        tsAvailable: ts + stepMs,
      });
      // Full derivatives on BINANCE only; OKX has zero open_interest
      for (const kind of DERIVATIVE_KINDS) {
        await writer.ingestDerivative(makeDeriv("BINANCE:BTC-USDT-PERP", kind, ts, "12000"));
      }
    }
    await writer.flushColdStore();
    await writer.close();

    const scanner = createResearchScanner({
      dataDir,
      pluginsDir: PLUGINS_DIR,
      now: () => refNowTs,
    });

    const okxReport = await scanner.scan({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1d",
      startTs,
      endTs: refNowTs,
      pluginIds: ["indicator.perp-derivatives"],
      warmupBars: 4,
      horizonBars: 2,
      referenceTs: refNowTs,
    });

    const missingKinds = okxReport.warnings
      .filter((w) => w.code === "MISSING_LOCAL_DERIVATIVE")
      .map((w) => w.dataKind);
    expect(missingKinds).toContain("open_interest");
    expect(missingKinds).toContain("funding_rate");
    expect(missingKinds).toContain("top_long_short_position_ratio");
    expect(okxReport.warnings.every((w) => w.venue === "okx")).toBe(true);

    // Same window on Binance has all derivatives -> 0 warnings
    const binanceReport = await scanner.scan({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1d",
      startTs,
      endTs: refNowTs,
      pluginIds: ["indicator.perp-derivatives"],
      warmupBars: 4,
      horizonBars: 2,
      referenceTs: refNowTs,
    });
    expect(binanceReport.warnings).toEqual([]);

    await scanner.close();
  });

  it("warns on unarchived ViewingCache scans, spot instruments with perp plugins, and realtime-only microstructure gaps", async () => {
    const dataDir = makeTempDir();
    const baseTs = Date.UTC(2026, 11, 10, 0, 0, 0);

    const writer = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 500,
      now: () => baseTs + 10 * 60_000,
    });

    // Spot instrument with bars only
    const binanceBtcSpot = BINANCE_EXCHANGE_MARKETS.find(
      (m) => m.instrumentId === "BINANCE:BTC-USDT-SPOT",
    )!;
    writer.registerInstrument(binanceBtcSpot);
    for (let i = 0; i < 6; i += 1) {
      const ts = baseTs + i * HOUR_MS;
      await writer.ingestBar(makeHourlyBar("BINANCE:BTC-USDT-SPOT", ts, "95000", true));
    }

    // Archived perp with bars + partial microstructure (only last bar has ob/liq)
    for (let i = 0; i < 6; i += 1) {
      const ts = baseTs + i * HOUR_MS;
      await writer.ingestBar(makeHourlyBar("BINANCE:ETH-USDT-PERP", ts, "3200", true));
    }
    const lastOb: OrderBookSummaryRecord = {
      instrumentId: "BINANCE:ETH-USDT-PERP",
      tsEvent: baseTs + 5 * HOUR_MS + 10_000,
      tsAvailable: baseTs + 5 * HOUR_MS + 10_200,
      bestBid: assertDecimalStr("3199"),
      bestAsk: assertDecimalStr("3201"),
      spreadBps: assertDecimalStr("6.2"),
      bidDepth05Pct: assertDecimalStr("500000"),
      askDepth05Pct: assertDecimalStr("450000"),
      obi05Pct: assertDecimalStr("0.05"),
      bidDepth20Pct: assertDecimalStr("1000000"),
      askDepth20Pct: assertDecimalStr("950000"),
      obi20Pct: assertDecimalStr("0.03"),
      wallBandPct: assertDecimalStr("0.05"),
      bidWallPrice: assertDecimalStr("3190"),
      bidWallNotional: assertDecimalStr("800000"),
      askWallPrice: assertDecimalStr("3210"),
      askWallNotional: assertDecimalStr("750000"),
    };
    const lastLiq: LiquidationRecord = {
      instrumentId: "BINANCE:ETH-USDT-PERP",
      tsEvent: baseTs + 5 * HOUR_MS + 20_000,
      tsAvailable: baseTs + 5 * HOUR_MS + 20_100,
      side: "long",
      price: assertDecimalStr("3195"),
      qty: assertDecimalStr("50"),
      notional: assertDecimalStr("159750"),
      source: "ws",
      eventId: "liq-last",
    };
    await writer.ingestOrderBookSummary(lastOb);
    await writer.ingestLiquidation(lastLiq);
    await writer.close();

    // Unarchived OKX:SOL-USDT-PERP in ViewingCache only (via ensureRecentHistory)
    const viewingWriter = new TalariaDataFoundation({
      dataDir,
      now: () => baseTs + 6 * HOUR_MS,
      feed: {
        async fetchHistoricalBars(inst, tf) {
          return [
            {
              instrumentId: inst.instrumentId,
              timeframe: tf,
              tsEvent: baseTs,
              tsAvailable: baseTs + HOUR_MS,
              open: assertDecimalStr("200"),
              high: assertDecimalStr("205"),
              low: assertDecimalStr("198"),
              close: assertDecimalStr("203"),
              volume: assertDecimalStr("1000"),
              isClosed: true,
            },
          ];
        },
        async fetchHistoricalDerivatives() {
          return [];
        },
        async *streamBars() {},
        async *streamDerivatives() {},
      },
    });
    viewingWriter.registerInstrument({
      instrumentId: "OKX:SOL-USDT-PERP",
      venue: "okx",
      symbol: "SOL/USDT:USDT",
      baseAsset: "SOL",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.01"),
      qtyStep: assertDecimalStr("0.01"),
      priceScale: 2,
      qtyScale: 2,
      active: true,
    });
    await viewingWriter.ensureRecentHistory("OKX:SOL-USDT-PERP", "1h", 10);
    await viewingWriter.close();

    const scanner = createResearchScanner({
      dataDir,
      pluginsDir: PLUGINS_DIR,
      now: () => baseTs + 6 * HOUR_MS,
    });

    // 1. Spot instrument + perp plugin -> VENUE_DERIVATIVE_UNAVAILABLE
    const spotReport = await scanner.scan({
      instrumentId: "BINANCE:BTC-USDT-SPOT",
      timeframe: "1h",
      startTs: baseTs,
      endTs: baseTs + 5 * HOUR_MS,
      pluginIds: ["structure.liquidation-clusters"],
      warmupBars: 2,
    });
    expect(
      spotReport.warnings.some(
        (w) => w.code === "VENUE_DERIVATIVE_UNAVAILABLE" && w.dataKind === "open_interest",
      ),
    ).toBe(true);

    // 2. Partial microstructure -> REALTIME_ONLY_MICROSTRUCTURE for both liquidations & orderbook_summary
    const microReport = await scanner.scan({
      instrumentId: "BINANCE:ETH-USDT-PERP",
      timeframe: "1h",
      startTs: baseTs,
      endTs: baseTs + 5 * HOUR_MS,
      pluginIds: ["indicator.liquidation-flow", "indicator.orderbook-liquidity"],
      warmupBars: 2,
    });
    expect(
      microReport.warnings.some(
        (w) => w.code === "REALTIME_ONLY_MICROSTRUCTURE" && w.dataKind === "liquidations",
      ),
    ).toBe(true);
    expect(
      microReport.warnings.some(
        (w) => w.code === "REALTIME_ONLY_MICROSTRUCTURE" && w.dataKind === "orderbook_summary",
      ),
    ).toBe(true);

    // 3. Unarchived OKX:SOL-USDT-PERP -> UNARCHIVED_INSTRUMENT
    const unarchivedReport = await scanner.scan({
      instrumentId: "OKX:SOL-USDT-PERP",
      timeframe: "1h",
      startTs: baseTs,
      endTs: baseTs,
      pluginIds: ["indicator.ema"],
      warmupBars: 1,
    });
    expect(unarchivedReport.warnings.some((w) => w.code === "UNARCHIVED_INSTRUMENT")).toBe(true);

    await scanner.close();

    // 4. CLI summary output includes coverage warnings cleanly
    let summaryOut = "";
    let summaryErr = "";
    const cliCode = await runResearchCli(
      [
        "scan",
        "--data-dir",
        dataDir,
        "--plugins-dir",
        PLUGINS_DIR,
        "--instrument",
        "BINANCE:BTC-USDT-SPOT",
        "--timeframe",
        "1h",
        "--from",
        String(baseTs),
        "--to",
        String(baseTs + 5 * HOUR_MS),
        "--plugins",
        "structure.liquidation-clusters",
        "--format",
        "summary",
      ],
      {
        stdout: (c) => {
          summaryOut += c;
        },
        stderr: (c) => {
          summaryErr += c;
        },
      },
    );
    expect(cliCode).toBe(0);
    expect(summaryErr).toBe("");
    expect(summaryOut).toContain("Coverage warnings:");
    expect(summaryOut).toContain("VENUE_DERIVATIVE_UNAVAILABLE");
  });
});
