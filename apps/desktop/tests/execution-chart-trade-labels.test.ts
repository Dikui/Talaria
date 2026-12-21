import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BacktestReport } from "@talaria/types";
import { projectBacktestReportToTradeExecutions } from "../src/chart/execution-chart-helpers.js";

// Source: .scratch/trade-layout-v2/issues/09-annotation-layout.md (spec §5.4)
function makeReport(exitReason: string): BacktestReport {
  return {
    runId: "bt-1",
    deterministicDigest: "abc",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    startTs: 1_700_000_000_000,
    endTs: 1_700_010_000_000,
    initialCapital: assertDecimalStr("10000"),
    finalEquity: assertDecimalStr("10100"),
    waterfall: {
      grossTheoreticalPnl: assertDecimalStr("120"),
      latencyDriftCost: assertDecimalStr("5"),
      slippageCost: assertDecimalStr("5"),
      tradingFees: assertDecimalStr("10"),
      netFunding: assertDecimalStr("0"),
      liquidationPenalty: assertDecimalStr("0"),
      netPnl: assertDecimalStr("100"),
      identityResidual: assertDecimalStr("0"),
    },
    metrics: {
      netPnl: assertDecimalStr("100"),
      netReturnPct: assertDecimalStr("1"),
      cagrPct: assertDecimalStr("12"),
      maxDrawdown: assertDecimalStr("50"),
      maxDrawdownPct: assertDecimalStr("0.5"),
      maxUnderwaterMs: 600_000,
      calmarRatio: assertDecimalStr("4.0"),
      sharpeRatio: assertDecimalStr("2.1"),
      sortinoRatio: assertDecimalStr("3.0"),
      profitFactor: assertDecimalStr("99"),
      totalRounds: 1,
      wins: 1,
      losses: 0,
      even: 0,
      winRatePct: assertDecimalStr("100"),
      payoffRatio: assertDecimalStr("2.0"),
      meanR: assertDecimalStr("1.0"),
      medianR: assertDecimalStr("1.0"),
      maxConsecutiveLosses: 0,
      meanMfePct: assertDecimalStr("2.0"),
      meanMaePct: assertDecimalStr("0.2"),
      meanHoldingMs: 600_000,
      costToGrossRatio: assertDecimalStr("0.1"),
      turnoverNotional: assertDecimalStr("10000"),
      buyHoldReturnPct: assertDecimalStr("0.5"),
      buyHoldPnl: assertDecimalStr("50"),
      outperformancePct: assertDecimalStr("0.5"),
    },
    trades: [
      {
        roundId: "r-1",
        side: "long",
        entryTs: 1_700_000_000_000,
        exitTs: 1_700_003_600_000,
        entryPrice: assertDecimalStr("50000"),
        exitPrice: assertDecimalStr("51000"),
        qty: assertDecimalStr("0.25"),
        stopLossPrice: assertDecimalStr("49000"),
        status: "CLOSED",
        grossPnl: assertDecimalStr("250"),
        netPnl: assertDecimalStr("240"),
        fees: assertDecimalStr("10"),
        slippageCost: assertDecimalStr("0"),
        latencyDriftCost: assertDecimalStr("0"),
        netFunding: assertDecimalStr("0"),
        liquidationPenalty: assertDecimalStr("0"),
        rMultiple: assertDecimalStr("1.0"),
        mfePct: assertDecimalStr("2.0"),
        maePct: assertDecimalStr("0.2"),
        holdingMs: 3_600_000,
        exitReason,
      },
    ],
    equityCurve: [],
    warnings: [],
  };
}

describe("projectBacktestReportToTradeExecutions (spec)", () => {
  it("preserves short TAKE_PROFIT label while attaching full direction, qty, and reason tooltip", () => {
    const markers = projectBacktestReportToTradeExecutions(makeReport("TAKE_PROFIT"), "en");
    expect(markers).toHaveLength(2);
    expect(markers[0]).toMatchObject({ kind: "entry", side: "buy", qty: 0.25, label: "BT LONG" });
    expect(markers[0]!.tooltip).toBe("BT LONG +0.25");
    expect(markers[1]).toMatchObject({ kind: "exit", side: "sell", qty: 0.25, label: "TAKE_PROFIT" });
    expect(markers[1]!.tooltip).toBe("EXIT L -0.25 · TAKE_PROFIT");
  });

  it("shortens long exit reasons cleanly while keeping the full reason in hover tooltip", () => {
    const longReason = "INTERVENTION_REDUCE";
    const markers = projectBacktestReportToTradeExecutions(makeReport(longReason), "en");
    expect(markers[1]!.label).toBe("INTERVENTION…");
    expect(markers[1]!.tooltip).toBe("EXIT L -0.25 · INTERVENTION_REDUCE");

    const zhMarkers = projectBacktestReportToTradeExecutions(
      makeReport("END_OF_BACKTEST"),
      "zh-CN",
    );
    expect(zhMarkers[0]!.tooltip).toBe("回测做多 +0.25");
    expect(zhMarkers[1]!.tooltip).toBe("平多 -0.25 · 回测结束平仓");
  });

  it("projects every partial exit fill in exitFills with exact ts, price, qty, and localized labels", () => {
    const base = makeReport("TRAILING_STOP");
    const report: BacktestReport = {
      ...base,
      trades: [
        {
          ...base.trades[0]!,
          side: "short",
          qty: assertDecimalStr("0.039"),
          exitTs: 1_700_010_800_000,
          exitPrice: assertDecimalStr("45207.2"),
          exitFills: [
            {
              ts: 1_700_003_600_000,
              price: assertDecimalStr("47953.2"),
              qty: assertDecimalStr("0.019"),
              reason: "INTERVENTION_REDUCE",
            },
            {
              ts: 1_700_007_200_000,
              price: assertDecimalStr("46182.4"),
              qty: assertDecimalStr("0.01"),
              reason: "TAKE_PROFIT",
            },
            {
              ts: 1_700_010_800_000,
              price: assertDecimalStr("45207.2"),
              qty: assertDecimalStr("0.01"),
              reason: "TRAILING_STOP",
            },
          ],
        },
      ],
    };

    const enMarkers = projectBacktestReportToTradeExecutions(report, "en");
    expect(enMarkers).toHaveLength(4);
    expect(enMarkers[0]).toMatchObject({ kind: "entry", side: "sell", qty: 0.039, label: "BT SHORT" });
    expect(enMarkers[1]).toMatchObject({
      kind: "exit",
      side: "buy",
      time: 1_700_003_600_000,
      price: 47953.2,
      qty: 0.019,
      label: "INTERVENTION…",
      tooltip: "EXIT S +0.019 · INTERVENTION_REDUCE",
    });
    expect(enMarkers[2]).toMatchObject({
      kind: "exit",
      side: "buy",
      time: 1_700_007_200_000,
      price: 46182.4,
      qty: 0.01,
      label: "TAKE_PROFIT",
      tooltip: "EXIT S +0.01 · TAKE_PROFIT",
    });
    expect(enMarkers[3]).toMatchObject({
      kind: "exit",
      side: "buy",
      time: 1_700_010_800_000,
      price: 45207.2,
      qty: 0.01,
      label: "TRAILING_STOP",
      tooltip: "EXIT S +0.01 · TRAILING_STOP",
    });

    const zhMarkers = projectBacktestReportToTradeExecutions(report, "zh-CN");
    expect(zhMarkers).toHaveLength(4);
    expect(zhMarkers[1]!.tooltip).toContain("平空 +0.019");
    expect(zhMarkers[2]!.tooltip).toContain("平空 +0.01");
    expect(zhMarkers[3]!.tooltip).toContain("平空 +0.01");
  });
});
