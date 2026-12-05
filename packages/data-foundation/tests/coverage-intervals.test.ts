import { describe, expect, it } from "vitest";
import {
  alignBarOpenFloor,
  clipCoverageIntervalsLower,
  computeEligibleClosedEndTs,
  deriveCoverageFromBars,
  estimateBarsInInterval,
  findBarGaps,
  latestClosedBarEndTs,
  mergeCoverageIntervals,
  stepBarWindowStart,
  subtractCoverageIntervals,
} from "../src/index.js";

describe("coverage-intervals algebra", () => {
  it("merges overlapping, adjacent, and unsorted intervals while dropping invalid ones", () => {
    const merged = mergeCoverageIntervals([
      { startTs: 300, endTs: 500 },
      { startTs: 100, endTs: 200 },
      { startTs: 200, endTs: 350 },
      { startTs: 600, endTs: 600 },
      { startTs: 700, endTs: 650 },
      { startTs: Number.NaN, endTs: 800 },
      { startTs: 600, endTs: 750 },
    ]);
    expect(merged).toEqual([
      { startTs: 100, endTs: 500 },
      { startTs: 600, endTs: 750 },
    ]);
  });

  it("subtracts covered intervals from target window cleanly", () => {
    const missing = subtractCoverageIntervals(
      { startTs: 1_000, endTs: 5_000 },
      [
        { startTs: 500, endTs: 1_500 },
        { startTs: 2_000, endTs: 3_000 },
        { startTs: 2_800, endTs: 3_200 },
        { startTs: 4_500, endTs: 6_000 },
      ],
    );
    expect(missing).toEqual([
      { startTs: 1_500, endTs: 2_000 },
      { startTs: 3_200, endTs: 4_500 },
    ]);

    expect(
      subtractCoverageIntervals({ startTs: 1_000, endTs: 2_000 }, [{ startTs: 900, endTs: 2_500 }]),
    ).toEqual([]);
  });

  it("clips lower bounds accurately without losing active intervals", () => {
    expect(
      clipCoverageIntervalsLower(
        [
          { startTs: 100, endTs: 200 },
          { startTs: 200, endTs: 400 },
          { startTs: 500, endTs: 800 },
        ],
        300,
      ),
    ).toEqual([
      { startTs: 300, endTs: 400 },
      { startTs: 500, endTs: 800 },
    ]);
  });

  it("aligns and steps windows accurately across 1m, 3d, 1w, and variable-length 1M", () => {
    const t1m = Date.UTC(2026, 11, 5, 16, 29, 30);
    expect(alignBarOpenFloor(t1m, "1m")).toBe(Date.UTC(2026, 11, 5, 16, 29, 0));
    expect(latestClosedBarEndTs(t1m, "1m")).toBe(Date.UTC(2026, 11, 5, 16, 29, 0));
    expect(computeEligibleClosedEndTs(t1m, t1m, "1m")).toBe(Date.UTC(2026, 11, 5, 16, 29, 0));
    expect(stepBarWindowStart(Date.UTC(2026, 11, 5, 16, 29, 0), "1m", 10)).toBe(
      Date.UTC(2026, 11, 5, 16, 19, 0),
    );

    // 1w aligns to Monday 00:00 UTC (2026-12-07 is Monday)
    const wed = Date.UTC(2026, 11, 9, 12, 0, 0);
    expect(alignBarOpenFloor(wed, "1w")).toBe(Date.UTC(2026, 11, 7, 0, 0, 0));

    // 3d aligns to Binance 3d epoch (2026-12-06 00:00Z is an aligned 3d boundary? Let's verify offset)
    const threeDaySample = Date.UTC(2026, 11, 6, 5, 0, 0);
    const aligned3d = alignBarOpenFloor(threeDaySample, "3d");
    expect((aligned3d - 86_400_000) % (3 * 86_400_000)).toBe(0);
    expect(aligned3d).toBeLessThanOrEqual(threeDaySample);
    expect(threeDaySample - aligned3d).toBeLessThan(3 * 86_400_000);

    // 1M handles leap/non-leap Feb and year rollover cleanly
    const marchMid = Date.UTC(2024, 2, 15, 8, 0, 0);
    expect(alignBarOpenFloor(marchMid, "1M")).toBe(Date.UTC(2024, 2, 1, 0, 0, 0));
    expect(stepBarWindowStart(Date.UTC(2024, 2, 1, 0, 0, 0), "1M", 3)).toBe(
      Date.UTC(2023, 11, 1, 0, 0, 0),
    );
  });

  it("derives coverage, estimates bar counts, and finds gaps", () => {
    const t0 = Date.UTC(2026, 11, 5, 0, 0, 0);
    const m1 = 60_000;
    const bars = [
      { tsEvent: t0, timeframe: "1m" as const, isClosed: true },
      { tsEvent: t0 + m1, timeframe: "1m" as const, isClosed: true },
      { tsEvent: t0 + 5 * m1, timeframe: "1m" as const, isClosed: true },
      { tsEvent: t0 + 6 * m1, timeframe: "1m" as const, isClosed: false },
    ];
    expect(deriveCoverageFromBars(bars)).toEqual([
      { startTs: t0, endTs: t0 + 2 * m1 },
      { startTs: t0 + 5 * m1, endTs: t0 + 6 * m1 },
    ]);
    expect(findBarGaps(bars.slice(0, 3))).toEqual([
      { startTs: t0 + 2 * m1, endTs: t0 + 5 * m1 },
    ]);
    expect(estimateBarsInInterval({ startTs: t0, endTs: t0 + 10 * m1 }, "1m")).toBe(10);
  });
});
