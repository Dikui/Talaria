/**
 * Regression tests for strictCutoff in queryPit and freezeEvidenceSnapshot
 * when live auto-backfill heals an internal bar gap.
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
  type Timeframe,
} from "@talaria/types";
import {
  TalariaDataFoundation,
  timeframeToMs,
  type MarketFeed,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-strict-cutoff-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(
  instrumentId: string,
  timeframe: Timeframe,
  tsEvent: number,
  tsAvailable: number,
  closeVal = "90000",
): BarRecord {
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable,
    open: assertDecimalStr(closeVal),
    high: assertDecimalStr(closeVal),
    low: assertDecimalStr(closeVal),
    close: assertDecimalStr(closeVal),
    volume: assertDecimalStr("1.5"),
    isClosed: true,
  };
}

function makeCustomFeed(
  allBars: readonly BarRecord[],
  nowRef: () => number,
): { feed: MarketFeed; getBackfillCalls: () => number } {
  let backfillCalls = 0;
  const feed: MarketFeed = {
    async fetchHistoricalBars(inst, tf, opts) {
      backfillCalls += 1;
      const source = allBars.filter(
        (b) =>
          b.instrumentId === inst.instrumentId &&
          b.timeframe === tf &&
          b.isClosed &&
          (opts?.sinceTs === undefined || b.tsEvent >= opts.sinceTs) &&
          (opts?.untilTs === undefined || b.tsEvent <= opts.untilTs),
      );
      const sorted = [...source].sort((a, b) => a.tsEvent - b.tsEvent);
      const mapped = sorted.map((b) => ({ ...b, tsAvailable: nowRef() }));
      if (opts?.limit !== undefined && mapped.length > opts.limit) {
        return mapped.slice(mapped.length - opts.limit);
      }
      return mapped;
    },
    async fetchHistoricalDerivatives() {
      return [];
    },
    async *streamBars(): AsyncIterable<MarketTickEvent> {
      // empty stream
    },
  };
  return { feed, getBackfillCalls: () => backfillCalls };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("queryPit and freezeEvidenceSnapshot strictCutoff boundary", () => {
  const instrumentId = "OKX:BTC-USDT-PERP";
  const timeframe: Timeframe = "1m";
  const tfMs = timeframeToMs(timeframe);
  const t0 = 1_760_000_040_000;
  const T = t0 + 30 * tfMs;

  const allBars: BarRecord[] = [];
  for (let i = 0; i < 30; i += 1) {
    const ts = t0 + i * tfMs;
    allBars.push(makeBar(instrumentId, timeframe, ts, ts + tfMs, String(90_000 + i)));
  }

  async function seedFoundation(options: {
    readonly skipBarIndex?: number;
    readonly nowRef: () => number;
  }) {
    const { feed, getBackfillCalls } = makeCustomFeed(allBars, options.nowRef);
    const foundation = new TalariaDataFoundation({
      dataDir: makeTempDir(),
      feed,
      autoBackfillOnEmpty: true,
      maxGapBars: 5_000,
      now: options.nowRef,
    });

    for (let i = 0; i < allBars.length; i += 1) {
      if (i === options.skipBarIndex) continue;
      await foundation.ingestBar(allBars[i]!);
    }

    await foundation.ingestDerivative({
      instrumentId,
      kind: "funding_rate",
      tsEvent: T + 1_500,
      tsAvailable: T + 2_000,
      value: assertDecimalStr("0.0001"),
    });

    await foundation.ingestLiquidation({
      instrumentId,
      side: "long",
      tsEvent: T + 1_500,
      tsAvailable: T + 2_000,
      price: assertDecimalStr("90000"),
      qty: assertDecimalStr("1"),
      notional: assertDecimalStr("90000"),
      source: "ws",
      eventId: "late-1",
    });

    return { foundation, getBackfillCalls };
  }

  it("Case A (control, no gap): queryPit preserves cutoffTs=T and excludes post-T records", async () => {
    const nowTs = T + 3_000;
    const { foundation, getBackfillCalls } = await seedFoundation({ nowRef: () => nowTs });

    const view = await foundation.queryPit({
      instrumentId,
      timeframe,
      cutoffTs: T,
      limitBars: 50,
      includeDerivatives: true,
      includeLiquidations: true,
      includeOrderBookSummaries: true,
    });

    expect(getBackfillCalls()).toBe(0);
    expect(view.cutoffTs).toBe(T);
    expect(view.bars).toHaveLength(30);
    expect(view.derivatives.filter((d) => d.tsAvailable > T)).toHaveLength(0);
    expect((view.liquidations ?? []).filter((l) => l.tsAvailable > T)).toHaveLength(0);

    await foundation.close();
  });

  it("Case B-default (gap, strictCutoff omitted): returns local view via SWR, heals in background, and exposes healed bar at now()", async () => {
    const nowTs = T + 3_000;
    const { foundation, getBackfillCalls } = await seedFoundation({
      skipBarIndex: 20,
      nowRef: () => nowTs,
    });

    const healedPromise = new Promise<void>((resolve) => {
      const unsub = foundation.onBarsBackfilled((ev) => {
        if (ev.bars.some((b) => b.tsEvent === allBars[20]!.tsEvent)) {
          unsub();
          resolve();
        }
      });
    });

    const swrView = await foundation.queryPit({
      instrumentId,
      timeframe,
      cutoffTs: T,
      limitBars: 50,
      includeDerivatives: true,
      includeLiquidations: true,
      includeOrderBookSummaries: true,
    });

    // SWR returns local 29 bars immediately without blocking on remote heal
    expect(swrView.cutoffTs).toBe(T);
    expect(swrView.bars).toHaveLength(29);

    await healedPromise;
    expect(getBackfillCalls()).toBeGreaterThan(0);

    const viewAtNow = await foundation.queryPit({
      instrumentId,
      timeframe,
      cutoffTs: nowTs,
      limitBars: 50,
      includeDerivatives: true,
      includeLiquidations: true,
      includeOrderBookSummaries: true,
    });
    expect(viewAtNow.cutoffTs).toBe(nowTs);
    expect(viewAtNow.bars).toHaveLength(30);

    await foundation.close();
  });

  it("Case B-strict (gap, strictCutoff=true): heals gap in storage but preserves cutoffTs=T and blocks tsAvailable > T", async () => {
    const nowTs = T + 3_000;
    const { foundation, getBackfillCalls } = await seedFoundation({
      skipBarIndex: 20,
      nowRef: () => nowTs,
    });

    const strictView = await foundation.queryPit({
      instrumentId,
      timeframe,
      cutoffTs: T,
      strictCutoff: true,
      limitBars: 50,
      includeDerivatives: true,
      includeLiquidations: true,
      includeOrderBookSummaries: true,
    });

    expect(getBackfillCalls()).toBeGreaterThan(0);
    expect(strictView.cutoffTs).toBe(T);
    expect(strictView.bars.every((b) => b.tsAvailable <= T)).toBe(true);
    expect(strictView.derivatives.filter((d) => d.tsAvailable > T)).toHaveLength(0);
    expect((strictView.liquidations ?? []).filter((l) => l.tsAvailable > T)).toHaveLength(0);

    // The healed bar 20 was persisted and becomes visible when querying at cutoffTs = nowTs
    const laterView = await foundation.queryPit({
      instrumentId,
      timeframe,
      cutoffTs: nowTs,
      limitBars: 50,
      includeDerivatives: false,
    });
    expect(laterView.bars.some((b) => b.tsEvent === allBars[20]!.tsEvent)).toBe(true);

    await foundation.close();
  });

  it("freezeEvidenceSnapshot enforces strictCutoff=true even when gap auto-backfill runs", async () => {
    const nowTs = T + 3_000;
    const { foundation, getBackfillCalls } = await seedFoundation({
      skipBarIndex: 20,
      nowRef: () => nowTs,
    });

    const snapshot = await foundation.freezeEvidenceSnapshot(
      {
        instrumentId,
        timeframe,
        cutoffTs: T,
        limitBars: 50,
        includeDerivatives: true,
        includeLiquidations: true,
        includeOrderBookSummaries: true,
      },
      "ALERT_TRIGGER",
    );

    expect(getBackfillCalls()).toBeGreaterThan(0);
    expect(snapshot.cutoffTs).toBe(T);
    expect(snapshot.derivativeCount).toBe(0);
    expect(snapshot.liquidationCount).toBe(0);

    await foundation.close();
  });
});
