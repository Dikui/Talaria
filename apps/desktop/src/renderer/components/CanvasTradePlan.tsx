import { useState, useEffect, useRef } from "react";
import {
  assertDecimalStr,
  cmpDec,
  roundToTick,
  TradePlanPayloadSchema,
  type ProposalDraft,
  type TradePlanPayload,
  type SizingDecision,
} from "@talaria/types";
import type { PricePaneViewportMetrics } from "@talaria/vela";
import { useWorkbench } from "../context/WorkbenchContext.js";
import { canvasCopy } from "../lib/canvas-copy.js";

interface Props {
  metrics: PricePaneViewportMetrics;
  drafts: readonly ProposalDraft[];
  warn: (id: string, message: string) => void;
  blocked: () => boolean;
}

export function CanvasTradePlan(props: Props) {
  const [index, setIndex] = useState(0);
  const draft = props.drafts[index % props.drafts.length];
  if (!draft) return null;
  const parsed = TradePlanPayloadSchema.safeParse(draft.payload);
  if (!parsed.success || parsed.data.instrumentId !== draft.instrumentId) return null;
  return (
    <Plan
      key={[draft.draftId, draft.version, draft.contentHash].join(":")}
      {...props}
      draft={draft}
      original={parsed.data}
      next={() => setIndex((i) => i + 1)}
    />
  );
}

function Plan({
  metrics: m,
  drafts,
  draft,
  original,
  next,
  blocked,
  warn,
}: Props & { draft: ProposalDraft; original: TradePlanPayload; next: () => void }) {
  const ctx = useWorkbench();
  const t = canvasCopy[ctx.locale];
  const [plan, setPlan] = useState(original);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<{
    plan: TradePlanPayload;
    entry: string;
    stop: string;
    revision: string;
    result?: SizingDecision;
    failure?: string;
  }>();
  const drag = useRef<number | null>(null);
  const tick = ctx.instruments.find((i) => i.instrumentId === plan.instrumentId)?.priceTick;
  const account = ctx.subAccounts?.find((a) => a.subAccountId === (plan.subAccountId ?? "paper-default"));
  const entry =
    (plan.entryType === "MARKET" ? undefined : plan.entryPrice) ??
    (m.lastPrice !== null && m.lastPrice > 0 ? assertDecimalStr(m.lastPrice.toFixed(12)) : undefined);
  const round = plan.isAddOn
    ? ctx.executionRounds?.find(
        (r) =>
          r.subAccountId === (plan.subAccountId ?? "paper-default") &&
          r.instrumentId === plan.instrumentId &&
          r.direction === plan.direction &&
          (!plan.targetRoundId || r.roundId === plan.targetRoundId) &&
          r.currentQty !== "0" &&
          r.status !== "CLOSED",
      )
    : undefined;
  const stop = round?.stopLossPrice ?? plan.stopLossPrice;
  const levels = [
    entry,
    stop,
    ...((plan.isAddOn ? round?.takeProfitTargets : plan.takeProfitTargets) ?? []).map((tp) => tp.price),
  ];
  const originalLevels = [
    plan.entryType === "MARKET" ? entry : (original.entryPrice ?? entry),
    plan.isAddOn ? stop : original.stopLossPrice,
    ...(original.takeProfitTargets ?? []).map((tp) => tp.price),
  ];
  const edited = levels.some(
    (p, i) => (!plan.isAddOn || i === 0) && p && cmpDec(p, originalLevels[i]!) !== 0,
  );
  const [retry, refresh] = useState(0);
  const revision = JSON.stringify([ctx.systemMode, account, ctx.accountSummary?.ledgerSeq,
    round?.roundId, round?.ledgerSeq, round?.currentQty, round?.takeProfitTargets, retry]);
  const size = plan.isAddOn && !round ? undefined : ctx.previewPositionSizing;
  const setEditing = ctx.setEditingDraftId;
  useEffect(() => {
    if (!edited || !setEditing) return;
    setEditing(draft.draftId);
    return () => setEditing(undefined);
  }, [edited, draft.draftId, setEditing]);
  useEffect(() => {
    if (!entry || !size) return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const result = await size({
          ...plan,
          entryPrice: entry,
          stopLossPrice: stop,
          plan: { ...plan, source: edited ? "HUMAN" : draft.source, draftId: draft.draftId },
        });
        if (!current) return;
        if (!result) throw new Error(t.failed);
        setPreview({ plan, entry, stop, revision, result });
      } catch (e) {
        if (current) setPreview({ plan, entry, stop, revision, failure: e instanceof Error ? e.message : t.failed });
      }
    }, 120);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [plan, entry, stop, size, t, edited, draft.draftId, draft.source, revision]);
  const active =
    preview?.plan === plan && preview.revision === revision && preview.entry === entry && preview.stop === stop ? preview : undefined;
  const result = active?.result;
  const low = result?.denialCode === "INSUFFICIENT_NET_RR" ? t.low : result?.denial || (plan.isAddOn && !round ? t.failed : undefined);
  useEffect(() => {
    if (!active?.failure || !active.failure.includes("NO_MARKET_PRICE")) return;
    const id = setTimeout(() => refresh(n => n + 1), 3000);
    return () => clearTimeout(id);
  }, [active]);
  const warning = error || (!entry || !size ? t.failed : active?.failure) || (low ?? "");
  useEffect(() => {
    warn(draft.draftId, warning);
    return () => warn(draft.draftId, "");
  }, [draft.draftId, warning, warn]);
  const submitting = useRef(false);
  async function review(decision: "APPROVED" | "REJECTED") {
    if (
      blocked() ||
      submitting.current ||
      drag.current !== null ||
      (decision === "APPROVED" && (!result || low))
    )
      return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await ctx.reviewDraft(draft.draftId, decision, {
        fromCanvas: true,
        expectedContentHash: draft.contentHash,
        expectedVersion: draft.version,
        ...(edited && decision === "APPROVED" ? { editedTradePlan: plan } : {}),
      });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }
  const top = m.pricePaneTop + 10,
    bottom = top + m.pricePaneHeight - 20;
  const y = levels.map((price) => Math.max(top, Math.min(bottom, m.priceToY(Number(price)) ?? top)));
  const x = Math.max(4, Math.min(m.width - 162, (m.lastBarX ?? m.width) - 128));
  const boxTop = Math.min(...y);
  const narrow = m.width < 520;
  const actionTop =
    boxTop - top > 160 ? boxTop - 138 : Math.max(top, Math.min(bottom - 136, Math.max(...y) + 18));
  return (
    <div className="canvas-plan" data-testid="canvas-trade-plan">
      {y.slice(1).map((end, i) => (
        <div
          key={i}
          className={i === 0 ? "plan-zone loss" : "plan-zone gain"}
          style={{ left: x, top: Math.min(y[0]!, end), height: Math.abs(y[0]! - end) }}
        />
      ))}
      {levels.map(
        (price, i) =>
          price && (
            <button
              key={i}
              className={"plan-handle h" + i}
              disabled={
                busy ||
                !tick ||
                (i === 0 && (!plan.entryPrice || plan.entryType === "MARKET")) ||
                (i > 0 && plan.isAddOn)
              }
              style={{ left: i === 1 && m.width < 520 ? 5 : x, top: y[i] }}
              onPointerDown={(e) => {
                e.stopPropagation();
                e.preventDefault();
                if (blocked()) return;
                drag.current = e.pointerId;
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                if (drag.current !== e.pointerId || !tick || !m.yToPrice || blocked()) return;
                const bounds = e.currentTarget.parentElement!.getBoundingClientRect();
                const raw = m.yToPrice(Math.max(top, Math.min(bottom, e.clientY - bounds.top)));
                if (!Number.isFinite(raw) || raw <= 0 || raw >= 1e21) return;
                const val = roundToTick(assertDecimalStr(raw.toFixed(16)), tick);
                if (cmpDec(price, val) === 0) return;
                setError("");
                setPlan((p) =>
                  i === 0
                    ? { ...p, entryPrice: val }
                    : i === 1
                      ? { ...p, stopLossPrice: val }
                      : {
                          ...p,
                          takeProfitTargets: p.takeProfitTargets?.map((tp, n) =>
                            n === i - 2 ? { ...tp, price: val } : tp,
                          ),
                        },
                );
              }}
              onLostPointerCapture={() => {
                drag.current = null;
              }}
              onPointerUp={() => {
                drag.current = null;
              }}
              onPointerCancel={() => {
                drag.current = null;
              }}
            >
              ⇅ {i === 0 ? t.entry : i === 1 ? t.stop : t.target + " " + (i - 1)} {price}
            </button>
          ),
      )}
      <div
        className="plan-review"
        style={{
          ...(narrow ? { bottom: 4 } : { top: actionTop }),
          left: narrow ? 3 : Math.max(2, Math.min(x, m.width - 248)),
        }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <strong title={draft.title}>{draft.title}</strong>
        <div className="plan-account">
          {account ? ctx.messages.wakeup.accountModeLabels[account.mode] : (plan.subAccountId ? "—" : ctx.messages.wakeup.accountModeLabels.paper)} · {plan.subAccountId ?? "paper-default"} ·{" "}
          {ctx.messages.tradeDirections[plan.direction]} · {ctx.messages.benchmarkUi.agentReplay.entryTypes[plan.entryType]}
          {round ? " · " + round.roundId : ""}
        </div>
        <div>
          {result
            ? t.qty +
              " " +
              result.qty +
              " · " +
              t.risk +
              " " +
              (result.riskPct ?? "—") +
              "% · R:R " +
              (result.netRR ?? "—")
            : warning
              ? ""
              : t.pending}
        </div>
        {warning && <div role="alert">{warning} <button disabled={busy} onClick={() => { setError(""); refresh(n => n + 1); }}>{ctx.messages.retry}</button></div>}
        <div className="plan-actions">
          <button disabled={busy || !result || !!low} onClick={() => void review("APPROVED")}>
            {edited ? t.edit : t.approve}
          </button>
          <button disabled={busy} onClick={() => void review("REJECTED")}>
            {t.reject}
          </button>
          {edited && (
            <button
              disabled={busy}
              onClick={() => {
                setPlan(original);
                setError("");
              }}
            >
              {t.reset}
            </button>
          )}
          {drafts.length > 1 && (
            <button aria-label={t.next} disabled={busy} onClick={next}>
              ›
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
