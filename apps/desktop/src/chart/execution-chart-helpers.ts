import type { PriceLine, SerializedDrawing, TradeExecution } from "@talaria/vela";
import {
  assertDecimalStr,
  cmpDec,
  type BacktestReport,
  type DecimalStr,
  type PositionRound,
  type SizingPreviewRequest,
  type TradeDirection,
  type TradePlanPayload,
} from "@talaria/types";
import {
  getWorkbenchMessages,
  localizeReplayExitReason,
  type WorkbenchLocale,
} from "../renderer/lib/i18n.js";
import { truncateAnnotationTitle } from "./annotation-label-layout.js";

export interface PositionToolPlanCandidate {
  readonly direction: TradeDirection;
  readonly sizingRequest: SizingPreviewRequest;
  readonly planPayload: TradePlanPayload;
}

/**
 * Extracts deterministic SizingPreviewRequest + TradePlanPayload from a Vela `PositionTool`
 * drawing (anchors `[entry, stop, target]`). Returns null when anchors are missing or degenerate.
 */
export function extractPositionToolPlanCandidate(
  drawing: SerializedDrawing,
  instrumentId: string,
  subAccountId = "paper-default",
  nowTs = Date.now(),
): PositionToolPlanCandidate | null {
  if (drawing.type !== "position") return null;
  const pts = Array.isArray(drawing.anchors) ? drawing.anchors : [];
  const entryPt = pts[0];
  const stopPt = pts[1];
  const targetPt = pts[2];
  if (!entryPt || !stopPt) return null;
  if (!Number.isFinite(entryPt.price) || !Number.isFinite(stopPt.price)) return null;
  if (entryPt.price === stopPt.price) return null;

  const direction: TradeDirection = entryPt.price > stopPt.price ? "long" : "short";
  const entryPrice = assertDecimalStr(String(entryPt.price));
  const stopLossPrice = assertDecimalStr(String(stopPt.price));
  const takeProfitPrice =
    targetPt && Number.isFinite(targetPt.price) && targetPt.price > 0
      ? assertDecimalStr(String(targetPt.price))
      : undefined;

  const propsRecord = (drawing.props ?? {}) as Record<string, unknown>;
  const rawRiskPct = propsRecord.riskPercent;
  const rUnitPct =
    typeof rawRiskPct === "number" && Number.isFinite(rawRiskPct) && rawRiskPct > 0
      ? assertDecimalStr(String(rawRiskPct))
      : assertDecimalStr("1");

  const sizingRequest: SizingPreviewRequest = {
    subAccountId,
    instrumentId,
    direction,
    entryPrice,
    stopLossPrice,
    ...(takeProfitPrice ? { takeProfitPrice } : {}),
    sizingMode: "r_unit",
    rUnitPct,
    marginMode: "isolated",
    leverage: 10,
  };

  const planPayload: TradePlanPayload = {
    subAccountId,
    instrumentId,
    direction,
    entryType: "MARKET",
    entryPrice,
    stopLossPrice,
    ...(takeProfitPrice
      ? {
          takeProfitTargets: [
            {
              price: takeProfitPrice,
              ratioPct: assertDecimalStr("100"),
              label: "PositionTool TP",
            },
          ],
        }
      : {}),
    sizingMode: "r_unit",
    rUnitPct,
    leverage: 10,
    marginMode: "isolated",
    validUntilTs: nowTs + 15 * 60_000,
    maxPriceDriftBps: 50,
    source: "HUMAN",
  };

  return {
    direction,
    sizingRequest,
    planPayload,
  };
}

export interface StopDragInterventionClassification {
  readonly kind: "TIGHTEN_STOP" | "WIDEN_STOP" | "NOOP";
  readonly requiresConfirm: boolean;
}

/**
 * Classifies whether moving a PositionRound's stop-loss monotonically tightens risk
 * (eligible for direct risk-reducing intervention) or widens risk (requires confirmation + RiskGuard).
 */
export function classifyStopDragIntervention(
  round: Pick<PositionRound, "direction" | "stopLossPrice">,
  newStopPrice: DecimalStr,
): StopDragInterventionClassification {
  const cmp = cmpDec(newStopPrice, round.stopLossPrice);
  if (cmp === 0) {
    return { kind: "NOOP", requiresConfirm: false };
  }
  const tightened = round.direction === "long" ? cmp > 0 : cmp < 0;
  return tightened
    ? { kind: "TIGHTEN_STOP", requiresConfirm: false }
    : { kind: "WIDEN_STOP", requiresConfirm: true };
}

/**
 * Projects active PositionRound entry / hard SL / TP targets into Vela PriceLine overlays.
 */
export function buildActiveRoundBarrierPriceLines(
  rounds: readonly PositionRound[],
  instrumentId: string,
  locale: WorkbenchLocale = "en",
): PriceLine[] {
  const isZh = locale === "zh-CN";
  const lines: PriceLine[] = [];
  for (const round of rounds) {
    if (round.instrumentId !== instrumentId) continue;
    if (
      round.status === "CLOSED" ||
      round.status === "CANCELLED" ||
      round.status === "LIQUIDATED"
    ) {
      continue;
    }
    const entryNum = Number(round.entryAvgPrice);
    if (Number.isFinite(entryNum) && entryNum > 0) {
      lines.push({
        id: `barrier-entry-${round.roundId}`,
        paneId: "price",
        price: entryNum,
        color: round.direction === "long" ? "#26a69a" : "#ef5350",
        title: isZh
          ? `开仓均价 (${round.direction === "long" ? "多" : "空"})`
          : `ENTRY (${round.direction.toUpperCase()})`,
        lineStyle: "solid",
        width: 1,
      });
    }
    const slNum = Number(round.stopLossPrice);
    if (Number.isFinite(slNum) && slNum > 0) {
      lines.push({
        id: `barrier-sl-${round.roundId}`,
        paneId: "price",
        price: slNum,
        color: "#ef4444",
        title: isZh ? "硬止损" : "HARD SL",
        lineStyle: "dashed",
        width: 2,
      });
    }
    for (let idx = 0; idx < round.takeProfitTargets.length; idx += 1) {
      const tp = round.takeProfitTargets[idx]!;
      const tpNum = Number(tp.price);
      if (Number.isFinite(tpNum) && tpNum > 0) {
        lines.push({
          id: `barrier-tp-${round.roundId}-${idx}`,
          paneId: "price",
          price: tpNum,
          color: "#22c55e",
          title: tp.label ?? (isZh ? `止盈 ${idx + 1}` : `TP ${idx + 1}`),
          lineStyle: "dotted",
          width: 1,
        });
      }
    }
  }
  return lines;
}

const MAX_TRADE_REASON_CHARS = 13;

function formatSignedQty(side: "buy" | "sell", qtyNum: number): string | null {
  if (!Number.isFinite(qtyNum)) return null;
  const magnitude = Number(Math.abs(qtyNum).toFixed(8));
  return `${side === "buy" ? "+" : "-"}${magnitude}`;
}

/**
 * Projects BacktestReport closed round-trip trades into Vela native `TradeExecution[]` markers.
 */
export function projectBacktestReportToTradeExecutions(
  report: BacktestReport,
  locale: WorkbenchLocale = "en",
): TradeExecution[] {
  const isZh = locale === "zh-CN";
  const t = isZh ? getWorkbenchMessages("zh-CN") : null;
  const markers: TradeExecution[] = [];
  for (const trade of report.trades) {
    const qtyNum = Number(trade.qty);
    const entryPrice = Number(trade.entryPrice);
    const exitPrice = Number(trade.exitPrice);
    const isLong = trade.side === "long";
    if (Number.isFinite(entryPrice) && entryPrice > 0) {
      const entrySide: "buy" | "sell" = isLong ? "buy" : "sell";
      const entryLabel = isZh
        ? isLong
          ? "回测做多"
          : "回测做空"
        : isLong
          ? "BT LONG"
          : "BT SHORT";
      const signedQty = formatSignedQty(entrySide, qtyNum);
      markers.push({
        time: trade.entryTs,
        price: entryPrice,
        side: entrySide,
        kind: "entry",
        label: entryLabel,
        tooltip: signedQty ? `${entryLabel} ${signedQty}` : entryLabel,
        ...(Number.isFinite(qtyNum) ? { qty: qtyNum } : {}),
        tradeId: trade.roundId,
      });
    }
    const exitSide: "buy" | "sell" = isLong ? "sell" : "buy";
    const exitDir = isZh
      ? isLong
        ? "平多"
        : "平空"
      : isLong
        ? "EXIT L"
        : "EXIT S";
    if (trade.exitFills && trade.exitFills.length > 0) {
      for (const ef of trade.exitFills) {
        const efPrice = Number(ef.price);
        const efQty = Number(ef.qty);
        if (!Number.isFinite(efPrice) || efPrice <= 0) continue;
        const fullReason = t ? localizeReplayExitReason(t, ef.reason) : ef.reason;
        const signedQty = formatSignedQty(exitSide, efQty);
        markers.push({
          time: ef.ts,
          price: efPrice,
          side: exitSide,
          kind: "exit",
          label: truncateAnnotationTitle(fullReason, MAX_TRADE_REASON_CHARS),
          tooltip: signedQty
            ? `${exitDir} ${signedQty} · ${fullReason}`
            : `${exitDir} · ${fullReason}`,
          ...(Number.isFinite(efQty) ? { qty: efQty } : {}),
          tradeId: trade.roundId,
        });
      }
    } else if (Number.isFinite(exitPrice) && exitPrice > 0) {
      const fullReason = t ? localizeReplayExitReason(t, trade.exitReason) : trade.exitReason;
      const signedQty = formatSignedQty(exitSide, qtyNum);
      markers.push({
        time: trade.exitTs,
        price: exitPrice,
        side: exitSide,
        kind: "exit",
        label: truncateAnnotationTitle(fullReason, MAX_TRADE_REASON_CHARS),
        tooltip: signedQty
          ? `${exitDir} ${signedQty} · ${fullReason}`
          : `${exitDir} · ${fullReason}`,
        ...(Number.isFinite(qtyNum) ? { qty: qtyNum } : {}),
        tradeId: trade.roundId,
      });
    }
  }
  markers.sort((a, b) => a.time - b.time);
  return markers;
}
