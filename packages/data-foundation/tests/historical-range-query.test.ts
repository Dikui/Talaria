import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr } from "@talaria/types";
import { TalariaDataFoundation } from "../src/index.js";

const tempDirs: string[] = [];
const foundations: TalariaDataFoundation[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-range-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (foundations.length > 0) {
    await foundations.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("TalariaDataFoundation.queryHistoricalRange", () => {
  it("returns primary bars, 1m execution bars, funding_rate, mark_price, and optional orderbook_summary respecting cutoffTs", async () => {
    const dataDir = makeTempDir();
    const df = new TalariaDataFoundation({ dataDir });
    foundations.push(df);

    const instrumentId = "BINANCE:BTC-USDT-PERP";
    await df.promoteToArchivedDataset(instrumentId, "download_job");

    const baseTs = 1_700_000_400_000;
    // Two 15m bars + 15 1m bars inside first 15m bar + future bar after cutoffTs
    await df.ingestBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: baseTs,
      tsAvailable: baseTs + 900_000,
      open: assertDecimalStr("50000.0"),
      high: assertDecimalStr("50200.0"),
      low: assertDecimalStr("49900.0"),
      close: assertDecimalStr("50100.0"),
      volume: assertDecimalStr("120.500"),
      isClosed: true,
    });
    await df.ingestBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: baseTs + 900_000,
      tsAvailable: baseTs + 1_800_000,
      open: assertDecimalStr("50100.0"),
      high: assertDecimalStr("50300.0"),
      low: assertDecimalStr("50000.0"),
      close: assertDecimalStr("50250.0"),
      volume: assertDecimalStr("80.000"),
      isClosed: true,
    });
    await df.ingestBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: baseTs + 1_800_000,
      tsAvailable: baseTs + 3_000_000, // beyond cutoffTs
      open: assertDecimalStr("50250.0"),
      high: assertDecimalStr("51000.0"),
      low: assertDecimalStr("50200.0"),
      close: assertDecimalStr("50900.0"),
      volume: assertDecimalStr("99.000"),
      isClosed: true,
    });

    for (let i = 0; i < 4; i += 1) {
      const ts = baseTs + i * 60_000;
      await df.ingestBar({
        instrumentId,
        timeframe: "1m",
        tsEvent: ts,
        tsAvailable: ts + 60_000,
        open: assertDecimalStr("50000.0"),
        high: assertDecimalStr("50150.0"),
        low: assertDecimalStr("49950.0"),
        close: assertDecimalStr(String(50020 + i * 10) + ".0"),
        volume: assertDecimalStr("10.000"),
        isClosed: true,
      });
    }

    await df.ingestDerivative({
      instrumentId,
      kind: "funding_rate",
      granularity: "8h",
      tsEvent: baseTs + 300_000,
      tsAvailable: baseTs + 300_000,
      value: assertDecimalStr("0.00010000"),
      fundingIntervalHours: 8,
    });
    await df.ingestDerivative({
      instrumentId,
      kind: "mark_price",
      granularity: "1m",
      tsEvent: baseTs + 60_000,
      tsAvailable: baseTs + 60_000,
      value: assertDecimalStr("50015.0"),
    });
    await df.ingestDerivative({
      instrumentId,
      kind: "mark_price",
      granularity: "1m",
      tsEvent: baseTs + 180_000,
      tsAvailable: baseTs + 180_000,
      value: assertDecimalStr("50045.0"),
    });
    await df.ingestOrderBookSummary({
      instrumentId,
      tsEvent: baseTs + 60_000,
      tsAvailable: baseTs + 60_000,
      bestBid: assertDecimalStr("50010.0"),
      bestAsk: assertDecimalStr("50012.0"),
      spreadBps: assertDecimalStr("0.4"),
      bidDepth05Pct: assertDecimalStr("250000"),
      askDepth05Pct: assertDecimalStr("240000"),
      obi05Pct: assertDecimalStr("0.02"),
      bidDepth20Pct: assertDecimalStr("900000"),
      askDepth20Pct: assertDecimalStr("880000"),
      obi20Pct: assertDecimalStr("0.01"),
      wallBandPct: assertDecimalStr("0.1"),
      bidWallPrice: assertDecimalStr("49990.0"),
      bidWallNotional: assertDecimalStr("120000"),
      askWallPrice: assertDecimalStr("50050.0"),
      askWallNotional: assertDecimalStr("135000"),
    });

    await df.flushColdStore();

    const range = await df.queryHistoricalRange({
      instrumentId,
      timeframe: "15m",
      startTs: baseTs,
      endTs: baseTs + 2_000_000,
      cutoffTs: baseTs + 1_800_000,
      includeExecutionBars1m: true,
      includeDerivatives: true,
      includeOrderBookSummaries: true,
    });

    expect(range.bars).toHaveLength(2);
    expect(range.executionBars1m).toHaveLength(4);
    expect(range.fundingRates).toHaveLength(1);
    expect(range.fundingRates[0]?.value).toBe("0.0001");
    expect(range.markPrices).toHaveLength(2);
    expect(range.orderBookSummaries).toHaveLength(1);
    expect(range.orderBookSummaries[0]?.spreadBps).toBe("0.4");
  });
});
