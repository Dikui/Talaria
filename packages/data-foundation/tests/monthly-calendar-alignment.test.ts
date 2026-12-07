/**
 * Tests for 1M calendar-month close alignment and gap detection in ColdStore/DataFoundation.
 * Scale: medium | Kind: regression
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type MarketTickEvent,
} from "@talaria/types";
import {
  TalariaDataFoundation,
  barCloseTs,
  type MarketFeed,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-monthly-"));
  tempDirs.push(dir);
  return dir;
}

const NOOP_FEED: MarketFeed = {
  async fetchHistoricalBars() {
    return [];
  },
  async fetchHistoricalDerivatives() {
    return [];
  },
  async *streamBars(): AsyncIterable<MarketTickEvent> {
    // empty
  },
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ColdStore 1M calendar month alignment", () => {
  it("aligns 31-day month derivatives using UTC calendar month boundaries and detects zero 1M gaps", async () => {
    const dataDir = makeTempDir();
    const instrumentId = "OKX:BTC-USDT-PERP";
    const farFutureNow = Date.UTC(2027, 0, 1, 0, 0, 0);

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: NOOP_FEED,
      autoBackfillOnEmpty: false,
      now: () => farFutureNow,
    });

    const monthOpens = [
      Date.UTC(2026, 0, 1, 0, 0, 0), // 2026-01 (31 days)
      Date.UTC(2026, 1, 1, 0, 0, 0), // 2026-02 (28 days)
      Date.UTC(2026, 2, 1, 0, 0, 0), // 2026-03 (31 days)
    ];

    for (const tsEvent of monthOpens) {
      const bar: BarRecord = {
        instrumentId,
        timeframe: "1M",
        tsEvent,
        tsAvailable: barCloseTs(tsEvent, "1M"),
        open: assertDecimalStr("90000"),
        high: assertDecimalStr("92000"),
        low: assertDecimalStr("89000"),
        close: assertDecimalStr("91000"),
        volume: assertDecimalStr("100"),
        isClosed: true,
      };
      await foundation.ingestBar(bar);
    }

    const dec20Ts = Date.UTC(2025, 11, 20, 0, 0, 0);
    const jan31NoonTs = Date.UTC(2026, 0, 31, 12, 0, 0);

    await foundation.ingestDerivative({
      instrumentId,
      kind: "funding_rate",
      tsEvent: dec20Ts,
      tsAvailable: dec20Ts + 1_000,
      value: assertDecimalStr("0.0001"),
    });
    await foundation.ingestDerivative({
      instrumentId,
      kind: "funding_rate",
      tsEvent: jan31NoonTs,
      tsAvailable: jan31NoonTs + 1_000,
      value: assertDecimalStr("0.0002"),
    });

    const view = await foundation.queryPit({
      instrumentId,
      timeframe: "1M",
      cutoffTs: Date.UTC(2026, 3, 1, 0, 0, 0),
      limitBars: 10,
      includeDerivatives: true,
    });

    const derivTsEvents = view.derivatives.map((d) => d.tsEvent);
    expect(derivTsEvents).not.toContain(dec20Ts);
    expect(derivTsEvents).toContain(jan31NoonTs);

    const datasets = await foundation.listLocalDatasets();
    const monthlySummary = datasets
      .find((d) => d.instrumentId === instrumentId)
      ?.timeframes.find((t) => t.timeframe === "1M");
    expect(monthlySummary).toBeDefined();
    expect(monthlySummary!.gapWindows).toEqual([]);

    await foundation.close();
  });
});
