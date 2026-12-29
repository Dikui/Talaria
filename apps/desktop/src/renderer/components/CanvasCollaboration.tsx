import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  thesisAt,
  TradePlanPayloadSchema,
  type ChartOverlay,
  type MarketBriefing,
  type WakeupAnchor,
  type WakeupEvent,
} from "@talaria/types";
import type { VelaCoreBridgeHandle, VelaWorkspaceCellLike } from "../../chart/vela-cell-bridge.js";
import { WorkbenchContext } from "../context/WorkbenchContext.js";
import { expectedBarCloseTs } from "../lib/chart-telemetry.js";
import { copyTextToClipboard } from "../lib/clipboard.js";
import { briefingCitations, overlayCitation, type Citation } from "../lib/briefing-citations.js";
import { canvasCopy } from "../lib/canvas-copy.js";
import { buildWakeupClipboardPacket } from "./WakeupComposer.js";
import { CanvasTradePlan } from "./CanvasTradePlan.js";
import "./canvas-collaboration.css";

interface Links {
  showDormant: boolean;
  citations: (b: MarketBriefing) => Citation[];
  hover: (c: Citation | null) => void;
  pin: (c: Citation) => void;
  selected?: string;
  cutoff: number | null;
  instrumentId: string;
  timeframe: string;
  climate?: (summary: string) => void;
  warning?: { id: string; message: string };
}
export const CanvasLinks = createContext<Links | null>(null);

export function BriefingChips({ brief }: { brief: MarketBriefing }) {
  const links = useContext(CanvasLinks);
  if (!links) return null;
  return (
    <div className="brief-chips">
      {links.citations(brief).map((c) => (
        <button
          key={c.overlayId ?? c.label}
          onMouseEnter={() => links.hover(c)}
          onMouseLeave={() => links.hover(null)}
          onFocus={() => links.hover(c)}
          onBlur={() => links.hover(null)}
          onClick={() => links.pin(c)}
        >
          {c.label}
        </button>
      ))}
    </div>
  );
}

export function WakeupPill({
  event,
  x,
  y,
  stallTimeoutMs = 15000,
  completionMs = 1800,
}: {
  event: WakeupEvent;
  x: number;
  y: number;
  stallTimeoutMs?: number;
  completionMs?: number;
}) {
  const ctx = useContext(WorkbenchContext);
  const [, refresh] = useState(0);
  const completed = event.status === "COMPLETED";
  const deadline = completed
    ? (event.completedTs ?? event.updatedTs) + completionMs
    : event.createdTs + stallTimeoutMs;
  const due = Date.now() >= deadline;
  useEffect(() => {
    if (due || event.status === "READ_BY_AGENT") return;
    const timer = setTimeout(() => refresh((n) => n + 1), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline, due, event.status]);
  if (!ctx || ctx.isAnyReplayActive || (completed && due)) return null;
  const state = completed
    ? "completed"
    : event.status === "READ_BY_AGENT"
      ? "working"
      : due
        ? "stalled"
        : "waiting";
  return (
    <span className={"ai-pill " + state} role="status" title={event.anchor.label} style={{ left: x, top: y }}>
      {canvasCopy[ctx.locale][state]}
    </span>
  );
}

interface Props {
  cell?: VelaWorkspaceCellLike;
  bridge: VelaCoreBridgeHandle | null;
  replay: boolean;
  cutoff: number | null;
  snapshotId?: string;
  openInbox: () => void;
  blocked: () => boolean;
  children: ReactNode;
  stallTimeoutMs?: number;
}

export function CanvasCollaboration({
  cell,
  bridge,
  replay,
  cutoff,
  snapshotId,
  openInbox,
  blocked,
  children,
  stallTimeoutMs,
}: Props) {
  const ctx = useContext(WorkbenchContext);
  const [, bump] = useState(0);
  const [hovered, hover] = useState<Citation | null>(null);
  const [pinned, setPinned] = useState<Citation | null>(null);
  const [selected, select] = useState<string>();
  const [notice, setNotice] = useState("");
  const [warning, setWarning] = useState<Links["warning"]>();
  const warn = useCallback(
    (id: string, message: string) => setWarning(message ? { id, message } : undefined),
    [],
  );
  const submitting = useRef(false);
  const chart = cell?.chart,
    host = cell?.host;
  const data = cell && bridge?.getCellOverlaySnapshot?.(cell.id);
  const instrumentId = data?.instrumentId ?? ctx?.instrumentId;
  const tf = data?.timeframe ?? ctx?.timeframe;
  const end = replay ? (data?.cutoffTs ?? cutoff) : null;
  const key = [cell?.id, instrumentId, tf, end, snapshotId].join(":");
  const lastSelected = useRef("");
  useEffect(() => {
    hover(null);
    setPinned(null);
    select(undefined);
    setNotice("");
    lastSelected.current = "";
  }, [key]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 3000);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!cell || !chart || !bridge) return;
    let frame: number | undefined;
    const refresh = () => {
      if (frame !== undefined) return;
      if (typeof requestAnimationFrame === "undefined") {
        bump((n) => n + 1);
        return;
      }
      frame = requestAnimationFrame(() => {
        frame = undefined;
        bump((n) => n + 1);
      });
    };
    const off = bridge.subscribeCellOverlays?.((id) => {
      if (id === cell.id) refresh();
    });
    const unsub = (["viewport:changed", "bar", "data:loaded", "pane:changed", "market:changed"] as const).map(
      (evt) => chart.on?.(evt, refresh),
    );
    const resize = host && typeof ResizeObserver !== "undefined" ? new ResizeObserver(refresh) : null;
    if (host) resize?.observe(host);
    const move = (e: PointerEvent) => {
      if (e.buttons) refresh();
    };
    host?.addEventListener("pointermove", move);
    host?.addEventListener("wheel", refresh);
    return () => {
      off?.();
      for (const fn of unsub) fn?.();
      resize?.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      host?.removeEventListener("pointermove", move);
      host?.removeEventListener("wheel", refresh);
    };
  }, [bridge, cell, chart, host]);
  const hit = useRef<(event: MouseEvent) => void>(() => {});
  useEffect(() => {
    if (!host) return;
    const click = (e: MouseEvent) => hit.current(e);
    host.addEventListener("click", click, true);
    return () => host.removeEventListener("click", click, true);
  }, [host]);
  hit.current = () => {};
  const selectedId = data?.selectedOverlayIds[0];
  const overlays = data?.displayOverlays ?? [];
  function locate(id: string) {
    select(id);
    openInbox();
  }
  useEffect(() => {
    if (
      selectedId &&
      lastSelected.current !== selectedId &&
      overlays.some((o) => o.source === "AI" && o.overlayId === selectedId)
    )
      locate(selectedId);
    lastSelected.current = selectedId ?? "";
  }, [selectedId, key]);
  const m = chart?.renderer?.getPricePaneMetrics?.();
  if (
    !ctx ||
    !cell ||
    !host ||
    !chart ||
    !m?.timeToX ||
    !tf ||
    !instrumentId ||
    !data ||
    (replay && end === null)
  )
    return (
      <CanvasLinks.Provider
        value={
          replay
            ? {
                cutoff: -1,
                instrumentId: "",
                timeframe: "",
                showDormant: false,
                citations: () => [],
                hover: () => {},
                pin: () => {},
              }
            : null
        }
      >
        {children}
      </CanvasLinks.Provider>
    );
  const x = m.timeToX;
  const range = chart.renderer.getVisibleLogicalRange?.();
  const windowBars = range
    ? chart.bars(Math.max(0, Math.floor(range.from) - 1), Math.max(0, Math.ceil(range.to) + 1))
    : chart.bars();
  const visible = windowBars.filter((bar) => {
    if (end !== null && expectedBarCloseTs(bar.time, tf) > end) return false;
    const px = x(bar.time);
    return px >= 0 && px <= m.width;
  });
  const visibleByTime = new Map(visible.map((bar) => [bar.time, bar]));
  const tail = range ? chart.bars(-2) : windowBars;
  const last = end === null ? tail.at(-1) : tail.findLast((b) => expectedBarCloseTs(b.time, tf) <= end);
  const t = canvasCopy[ctx.locale];
  const targets = overlays
    .filter(
      (o) => o.instrumentId === instrumentId && (end === null || o.source === "SCRIPT" || o.updatedTs <= end),
    )
    .map((o) => (end === null ? o : thesisAt(o, end)));
  const cache = new Map<MarketBriefing, Citation[]>();
  const citations = (b: MarketBriefing) => {
    if (b.instrumentId !== instrumentId || (b.timeframe && b.timeframe !== tf)) return [];
    if (!cache.has(b)) cache.set(b, briefingCitations(b, visible, targets));
    return cache.get(b)!;
  };
  // Projected read-only shapes have no drawing selection event.
  hit.current = (event) => {
    if (!last || (event.target as Element)?.closest?.("button, input, .canvas-ai, .multi-tf-climate-hud"))
      return;
    const bounds = host.getBoundingClientRect();
    const px = event.clientX - bounds.left - m.toolbarGutter;
    const py = event.clientY - bounds.top;
    if (px < 0 || px > m.width || py < m.pricePaneTop || py > m.pricePaneTop + m.pricePaneHeight) return;
    const match = targets.findLast((o) => {
      if (o.source !== "AI" || (o.kind !== "confluence_band" && !o.lifecycle?.dormantAtTs && !snapshotId))
        return false;
      const c = overlayCitation(o, last.time);
      if (px < x(c.start) - 5 || px > x(c.end) + 5) return false;
      const ys = c.prices?.map((p) => m.priceToY(p)).filter((n): n is number => n !== null) ?? [];
      return ys.length && py >= Math.min(...ys) - 5 && py <= Math.max(...ys) + 5;
    });
    if (match) locate(match.overlayId);
  };
  const pin = (c: Citation) => {
    hover(null);
    setPinned((old) => (old?.label === c.label ? null : c));
  };
  const light = hovered ?? pinned;
  const ys = light?.prices?.map((p) => m.priceToY(p)).filter((n): n is number => n !== null) ?? [];
  const left = light ? x(light.start) - 5 : 0;
  const top = ys.length ? Math.min(...ys) - 4 : 0;
  const focus = ctx.wakeupFocus?.activeWakeup;
  const anchor = focus?.anchor.focus?.anchorTs ?? focus?.anchor.startTs;
  const anchorBar = anchor === undefined ? undefined : visible.findLast((b) => b.time <= anchor);
  type Focus = NonNullable<WakeupAnchor["focus"]>;
  async function wake(f: Focus, overlay?: ChartOverlay) {
    if (
      !ctx?.triggerWakeup ||
      !tf ||
      !instrumentId ||
      submitting.current ||
      (end !== null && f.anchorTs > end)
    )
      return;
    const common = { startTs: f.anchorTs, endTs: end ?? f.anchorTs, focus: f, label: f.summary };
    const anchor: WakeupAnchor = overlay
      ? {
          ...common,
          kind: "overlay",
          overlayId: overlay.overlayId,
          overlayTitle: overlay.title,
          overlaySource: overlay.source,
          overlayKind: overlay.kind,
        }
      : { ...common, kind: "single_bar" };
    submitting.current = true;
    try {
      const result = await ctx.triggerWakeup({
        instrumentId,
        timeframe: tf,
        analysisMode: end === null ? "LIVE" : "BACKTEST",
        anchor,
        ...(end === null ? {} : { cutoffTs: end, snapshotId }),
      });
      const ok = await copyTextToClipboard(buildWakeupClipboardPacket(result.wakeup, ctx.locale));
      setNotice(!ok ? t.copy : replay ? t.sent : "");
    } catch (e) {
      setNotice(t.offline + " · " + String(e));
    } finally {
      submitting.current = false;
    }
  }
  const buttons = targets.map((o) => {
    const c = overlayCitation(o, last?.time ?? 0);
    const dormant = o.lifecycle?.status === "dormant";
    if (!dormant || !c.prices?.length || !last || (end !== null && c.end > end)) return null;
    const reason = o.lifecycle?.dormantReason;
    const label = reason === "expired" ? t.expired : reason || o.source === "SCRIPT" ? t.breach : t.dormant;
    const anchorTs =
      o.lifecycle?.breachBarTs ??
      (reason && reason !== "expired" ? windowBars.findLast((b) => b.time < c.end)?.time : undefined) ??
      Math.min(last.time, c.end);
    const px = x(Math.min(last.time, c.end)),
      py = m.priceToY(Math.max(...c.prices));
    if (
      py === null ||
      px < 0 ||
      px > m.width ||
      py < m.pricePaneTop ||
      py > m.pricePaneTop + m.pricePaneHeight
    )
      return null;
    return (
      <div className="ai-breach" key={o.overlayId} style={{ left: Math.max(0, px - 66), top: py }}>
        {o.source === "AI" && (
          <button title={t.link} onClick={() => locate(o.overlayId)}>
            ✕
          </button>
        )}
        <button
          title={label + " · " + o.title}
          onClick={() => void wake({ kind: "breach", anchorTs, summary: label + " · " + o.title }, o)}
        >
          ⚡ AI
        </button>
      </div>
    );
  });
  const plans = ctx.drafts.filter((d) => {
    if (d.status !== "PENDING_REVIEW" || d.kind !== "trade_plan" || d.instrumentId !== instrumentId)
      return false;
    const parsed = TradePlanPayloadSchema.safeParse(d.payload);
    return (
      parsed.success &&
      (parsed.data.subAccountId ?? "paper-default") === (ctx.activeSubAccountId ?? "paper-default")
    );
  });
  const canTrade =
    !replay &&
    !ctx.isAnyReplayActive &&
    !blocked() &&
    ctx.instrumentId === instrumentId &&
    ctx.timeframe === tf;
  return (
    <CanvasLinks.Provider
      value={{
        showDormant: ctx.overlayView?.status !== "active",
        citations,
        hover,
        pin,
        selected,
        cutoff: end,
        instrumentId,
        timeframe: tf,
        warning,
        climate:
          last && ctx.triggerWakeup
            ? (summary) =>
                void wake({ kind: "climate", summary: t.climate + " · " + summary, anchorTs: last.time })
            : undefined,
      }}
    >
      {children}
      {createPortal(
        <div
          className={"canvas-ai " + ctx.theme}
          style={{ left: m.toolbarGutter, width: m.width, height: m.height }}
          data-testid="canvas-ai"
        >
          {light && (
            <div className="citation-beam" style={{ left, width: Math.max(10, x(light.end) - left + 5) }}>
              {ys.length > 0 && (
                <div className="citation-target" style={{ top, height: Math.max(...ys) - top + 4 }} />
              )}
            </div>
          )}
          {ctx.triggerWakeup && buttons}
          {ctx.triggerWakeup &&
            data.clusters?.map((s) => {
              if (
                s.signalCount < 2 ||
                !last ||
                s.tsEvent > last.time ||
                (end !== null && expectedBarCloseTs(s.tsEvent, tf) > end)
              )
                return null;
              const bar = visibleByTime.get(s.tsEvent);
              if (!bar) return null;
              const up = s.direction === "bullish";
              const py = m.priceToY(up ? bar.low : bar.high);
              if (py === null || py < m.pricePaneTop || py > m.pricePaneTop + m.pricePaneHeight) return null;
              const signalNames = s.items.map((i) => i.signalName);
              const summary = t.resonance + " · " + signalNames.join(" / ");
              return (
                <button
                  className="ai-cluster"
                  key={s.id}
                  title={summary}
                  aria-label={summary}
                  style={{
                    left: Math.min(m.width - 38, x(s.tsEvent) + 10),
                    top: Math.max(
                      m.pricePaneTop,
                      Math.min(m.pricePaneTop + m.pricePaneHeight - 22, py + (up ? 12 : -32)),
                    ),
                  }}
                  onClick={() => void wake({ kind: "resonance", anchorTs: s.tsEvent, signalNames, summary })}
                >
                  ⚡ AI
                </button>
              );
            })}
          {!replay &&
            focus?.source === "HUMAN" &&
            focus.instrumentId === instrumentId &&
            focus.timeframe === tf &&
            anchorBar && (
              <WakeupPill
                key={focus.wakeupId}
                event={focus}
                stallTimeoutMs={stallTimeoutMs}
                x={Math.max(0, Math.min(m.width - 154, x(anchorBar.time) - 52))}
                y={Math.max(
                  m.pricePaneTop,
                  Math.min(m.pricePaneTop + m.pricePaneHeight - 26, (m.priceToY(anchorBar.high) ?? 38) - 36),
                )}
              />
            )}
          {canTrade && plans.length > 0 && (
            <CanvasTradePlan metrics={m} drafts={plans} warn={warn} blocked={blocked} />
          )}
          {notice && (
            <span className="ai-pill notice" role="status">
              {notice}
            </span>
          )}
        </div>,
        host,
      )}
    </CanvasLinks.Provider>
  );
}
