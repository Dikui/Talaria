import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import {
  Camera,
  Clock,
  Database,
  Download,
  History,
  Layers,
  ListTree,
  Maximize2,
  Minimize2,
  Play,
  Settings,
  ShieldCheck,
  Square,
  Star,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { TIMEFRAMES, overlayStatus, type Timeframe } from "@talaria/types";
import { levelLabel, matchesOverlayView, overlayCaption, type OverlayView } from "../../chart/overlay-lifecycle.js";
import type {
  ChartOverlay,
  OutputSource,
  WakeupEvent,
  WebhookState,
} from "@talaria/types";
import type { PluginDescriptor, TalariaGatewayClient } from "../lib/gateway-client.js";
import {
  getWorkbenchMessages,
  localizePluginDisplayName,
  localizePluginSignalLabel,
  localizeWakeupMessage,
  type WorkbenchLocale,
} from "../lib/i18n.js";

const ALL_SOURCES: readonly OutputSource[] = ["HUMAN", "SCRIPT", "AI"];
const BRIEFING_COUNT_QUERY_LIMIT = 1000;

interface AnchoredPos {
  readonly top: number;
  readonly left?: number;
  readonly right?: number;
}

function useAnchoredMenuPosition(
  open: boolean,
  anchorEl: HTMLElement | null,
  hostEl: HTMLElement | null,
  align: "start" | "end",
  preferredWidth: number,
): AnchoredPos {
  const [pos, setPos] = useState<AnchoredPos>(() =>
    align === "end" ? { top: 42, right: 8 } : { top: 42, left: 8 },
  );

  useLayoutEffect(() => {
    if (!open || !anchorEl || !hostEl) return;
    const compute = () => {
      const anchorRect = anchorEl.getBoundingClientRect();
      const hostRect = hostEl.getBoundingClientRect();
      if (hostRect.width <= 0 && anchorRect.width <= 0) {
        setPos(align === "end" ? { top: 42, right: 8 } : { top: 42, left: 8 });
        return;
      }
      const top = Math.max(4, Math.round(anchorRect.bottom - hostRect.top + 4));
      if (align === "end") {
        const rawRight = Math.round(hostRect.right - anchorRect.right);
        const maxRight = Math.max(8, Math.round(hostRect.width - preferredWidth - 8));
        setPos({ top, right: Math.max(8, Math.min(rawRight, maxRight)) });
      } else {
        const rawLeft = Math.round(anchorRect.left - hostRect.left);
        const maxLeft = Math.max(8, Math.round(hostRect.width - preferredWidth - 8));
        setPos({ top, left: Math.max(8, Math.min(rawLeft, maxLeft)) });
      }
    };
    compute();
    const win = hostEl.ownerDocument.defaultView;
    win?.addEventListener("resize", compute);
    return () => win?.removeEventListener("resize", compute);
  }, [open, anchorEl, hostEl, align, preferredWidth]);

  return pos;
}

function useMenuDismiss(
  open: boolean,
  popoverRef: React.RefObject<HTMLDivElement | null>,
  anchorEl: HTMLElement | null,
  onClose: (restoreFocus: boolean) => void,
): void {
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorEl?.contains(target)) return;
      onClose(false);
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      onClose(true);
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, popoverRef, anchorEl, onClose]);
}

function toPosStyle(pos: AnchoredPos): CSSProperties {
  return {
    top: pos.top,
    ...(pos.left !== undefined ? { left: pos.left } : {}),
    ...(pos.right !== undefined ? { right: pos.right } : {}),
  };
}

export interface LayersPopoverProps {
  readonly view?: OverlayView;
  readonly onView?: (view: OverlayView) => void;
  readonly onEditOverlayLifecycle?: (
    overlayId: string,
    lifecycle: NonNullable<ChartOverlay["lifecycle"]>,
  ) => Promise<void> | void;
  readonly isReadOnly?: boolean;
  readonly historyClient?: TalariaGatewayClient;
  readonly instrumentId?: string;
  readonly timeframe?: Timeframe;
  readonly open: boolean;
  readonly locale: WorkbenchLocale;
  readonly theme: "dark" | "light";
  readonly anchorEl: HTMLElement | null;
  readonly hostEl: HTMLElement | null;
  readonly activeSources: readonly OutputSource[];
  readonly overlays: readonly ChartOverlay[];
  readonly onToggleSource: (source: OutputSource) => void;
  readonly onClose: (restoreFocus: boolean) => void;
}

export function LayersPopover({
  open,
  locale,
  theme,
  anchorEl,
  hostEl,
  activeSources,
  view, onView, onEditOverlayLifecycle, isReadOnly, historyClient, instrumentId, timeframe,
  overlays,
  onToggleSource,
  onClose,
}: LayersPopoverProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const t = getWorkbenchMessages(locale);
  const mt = t.toolbarMenus;
  const pos = useAnchoredMenuPosition(open, anchorEl, hostEl, "start", 252);
  useMenuDismiss(open, ref, anchorEl, onClose);

  if (!open) return null;

  return (
    <div
      ref={ref}
      className={`talaria-topbar-popover talaria-layers-popover theme-${theme}`}
      data-testid="topbar-layers-popover"
      role="menu"
      aria-label={mt.layersTitle}
      style={toPosStyle(pos)}
    >
      <div className="talaria-topbar-popover-header">
        <Layers size={13} aria-hidden="true" />
        <span>{mt.layersTitle}</span>
      </div>
      <div className="talaria-layers-list">
        {ALL_SOURCES.map((source) => {
          const active = activeSources.includes(source);
          const count = overlays.filter((ov) => ov.active && ov.source === source).length;
          return (
            <button
              key={source}
              type="button"
              role="menuitemcheckbox"
              aria-checked={active}
              aria-pressed={active}
              aria-label={t.sourceToggleAria(t.outputSources[source], active)}
              data-testid={`source-toggle-${source}`}
              className={`talaria-layer-row source-chip-${source.toLowerCase()}${active ? " is-active" : ""}`}
              onClick={() => onToggleSource(source)}
            >
              <span className={`source-dot source-dot-${source.toLowerCase()}`} aria-hidden="true" />
              <span className="talaria-layer-name">{t.outputSources[source]}</span>
              <span className="talaria-layer-count mono-small">{count}</span>
              <span className={`talaria-layer-state${active ? " is-on" : ""}`}>
                {active ? t.booleanLabels.yes : t.booleanLabels.no}
              </span>
            </button>
          );
        })}
      </div>
      {onView && <OverlayControls {...{ locale, activeSources, overlays, view, onView, onEditOverlayLifecycle, isReadOnly, historyClient, instrumentId, timeframe }} />}
      <div className="talaria-topbar-popover-note">{mt.layersDisplayOnlyNote}</div>
    </div>
  );
}

function HumanOverlayLifecycleEditor({
  overlay,
  locale,
  disabled,
  onSave,
}: {
  readonly overlay: ChartOverlay;
  readonly locale: WorkbenchLocale;
  readonly disabled?: boolean;
  readonly onSave: (
    overlayId: string,
    lifecycle: NonNullable<ChartOverlay["lifecycle"]>,
  ) => Promise<void> | void;
}) {
  const zh = locale === "zh-CN";
  const current = overlay.lifecycle;
  const [level, setLevel] = useState<string>(current?.level ?? "");
  const [tone, setTone] = useState<string>(current?.tone ?? "");
  const [status, setStatus] = useState<"active" | "dormant">(
    current?.status === "dormant" ? "dormant" : "active",
  );
  const [purposeKinds, setPurposeKinds] = useState<Set<"structure" | "trade" | "observation">>(
    () =>
      new Set(
        current && current.purposes.length > 0
          ? current.purposes.map((p) => p.kind)
          : ["observation"],
      ),
  );
  const [saving, setSaving] = useState(false);

  const purposeLabels = zh
    ? { structure: "市场结构", trade: "交易计划", observation: "临时观察" }
    : { structure: "Structure", trade: "Trade plan", observation: "Observation" };

  const togglePurpose = (kind: "structure" | "trade" | "observation") => {
    setPurposeKinds((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) {
        if (next.size > 1) next.delete(kind);
      } else {
        next.add(kind);
      }
      return next;
    });
  };

  const handleSave = async () => {
    if (disabled || saving || purposeKinds.size === 0) return;
    setSaving(true);
    try {
      const existingByKind = new Map((current?.purposes ?? []).map((p) => [p.kind, p]));
      const nextPurposes = Array.from(purposeKinds).map((kind) => {
        const prev = existingByKind.get(kind);
        return prev ?? { kind, description: purposeLabels[kind] };
      });
      await onSave(overlay.overlayId, {
        ...(level ? { level: level as Timeframe } : {}),
        ...(tone ? { tone: tone as NonNullable<ChartOverlay["lifecycle"]>["tone"] } : {}),
        ...(current?.role ? { role: current.role } : {}),
        ...(current?.color ? { color: current.color } : {}),
        ...(current?.invalidation ? { invalidation: current.invalidation } : {}),
        ...(current?.validUntilTs !== undefined ? { validUntilTs: current.validUntilTs } : {}),
        ...(current?.evaluationTimeframe ? { evaluationTimeframe: current.evaluationTimeframe } : {}),
        status,
        reason:
          status === "dormant"
            ? zh
              ? "人工标记为休眠"
              : "Marked dormant by human"
            : current?.reason || (zh ? "人工更新生命周期" : "Updated by human"),
        purposes: nextPurposes,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="overlay-lifecycle-editor" data-testid={`overlay-lifecycle-editor-${overlay.overlayId}`}>
      <label>
        {zh ? "级别" : "Level"}
        <select
          data-testid={`overlay-lifecycle-level-${overlay.overlayId}`}
          value={level}
          disabled={disabled || saving}
          onChange={(e) => setLevel(e.target.value)}
        >
          <option value="">{zh ? "未分级" : "Unclassified"}</option>
          {TIMEFRAMES.map((tf) => (
            <option key={tf} value={tf}>{levelLabel(tf)}</option>
          ))}
        </select>
      </label>
      <label>
        {zh ? "状态" : "Status"}
        <select
          data-testid={`overlay-lifecycle-status-${overlay.overlayId}`}
          value={status}
          disabled={disabled || saving}
          onChange={(e) => setStatus(e.target.value === "dormant" ? "dormant" : "active")}
        >
          <option value="active">{zh ? "活跃" : "Active"}</option>
          <option value="dormant">{zh ? "休眠" : "Dormant"}</option>
        </select>
      </label>
      <label>
        {zh ? "色调" : "Tone"}
        <select
          data-testid={`overlay-lifecycle-tone-${overlay.overlayId}`}
          value={tone}
          disabled={disabled || saving}
          onChange={(e) => setTone(e.target.value)}
        >
          <option value="">{zh ? "自动推断" : "Auto"}</option>
          <option value="support">{zh ? "支撑" : "Support"}</option>
          <option value="resistance">{zh ? "阻力" : "Resistance"}</option>
          <option value="invalidation">{zh ? "证伪" : "Invalidation"}</option>
          <option value="target">{zh ? "目标" : "Target"}</option>
          <option value="neutral">{zh ? "中性" : "Neutral"}</option>
        </select>
      </label>
      <div className="overlay-lifecycle-purposes">
        {(["structure", "trade", "observation"] as const).map((kind) => (
          <label key={kind}>
            <input
              type="checkbox"
              data-testid={`overlay-lifecycle-purpose-${overlay.overlayId}-${kind}`}
              checked={purposeKinds.has(kind)}
              disabled={disabled || saving}
              onChange={() => togglePurpose(kind)}
            />
            {purposeLabels[kind]}
          </label>
        ))}
      </div>
      <button
        type="button"
        className="btn-secondary btn-xs"
        data-testid={`overlay-lifecycle-save-${overlay.overlayId}`}
        disabled={disabled || saving || purposeKinds.size === 0}
        onClick={() => void handleSave()}
      >
        {zh ? (saving ? "保存中…" : "保存生命周期") : saving ? "Saving…" : "Save lifecycle"}
      </button>
    </div>
  );
}

function OverlayControls({
  locale, activeSources, overlays, view = {}, onView, onEditOverlayLifecycle, isReadOnly, historyClient, instrumentId, timeframe,
}: Pick<LayersPopoverProps, "locale" | "activeSources" | "overlays" | "view" | "onView" | "onEditOverlayLifecycle" | "isReadOnly" | "historyClient" | "instrumentId" | "timeframe">) {
  const zh = locale === "zh-CN";
  const purposes = zh
    ? { structure: "市场结构", trade: "交易计划", observation: "临时观察" }
    : { structure: "Structure", trade: "Trade plan", observation: "Observation" };
  const statuses = zh
    ? { active: "活跃", dormant: "休眠", invalid: "失效" }
    : { active: "Active", dormant: "Dormant", invalid: "Invalid" };
  const [expanded, setExpanded] = useState(false);
  const [archived, setArchived] = useState(false);
  const [history, setHistory] = useState<readonly ChartOverlay[] | null>();
  useEffect(() => {
    setHistory(undefined);
    if (!historyClient) setArchived(false);
    if (!archived || !historyClient || !instrumentId) return;
    let cancelled = false;
    historyClient.listOverlays(instrumentId, timeframe, { includeInactive: true })
      .then(rows => { if (!cancelled) setHistory(rows.filter(r => !r.active)); })
      .catch(() => { if (!cancelled) setHistory(null); });
    return () => { cancelled = true; };
  }, [archived, historyClient, instrumentId, timeframe]);

  const list = !expanded ? [] : (archived ? (historyClient ? history ?? [] : []) : overlays).filter(ov =>
    activeSources.includes(ov.source) && (archived
      ? matchesOverlayView(ov, { ...view, purpose: undefined, status: "all" }, timeframe) &&
        (!view.purpose || ov.history?.some(h => h.lifecycle?.purposes.some(p => p.kind === view.purpose)))
      : ov.active && matchesOverlayView(ov, view, timeframe)));
  const all = zh ? "全部" : "All";
  return <div className="overlay-view">
    <label>{zh ? "结构级别" : "Level"}
      <select value={view.level ?? ""} onChange={e => onView?.({ ...view, level: e.target.value as OverlayView["level"] || undefined })}>
        <option value="">{zh ? "当前及更大周期" : "Current & higher"}</option>
        <option value="all">{all}</option>
        {TIMEFRAMES.map(tf => <option key={tf} value={tf}>{levelLabel(tf)}</option>)}
        <option value="unclassified">{zh ? "未分级" : "Unclassified"}</option>
      </select>
    </label>
    <label>{zh ? "用途" : "Purpose"}
      <select value={view.purpose ?? ""} onChange={e => onView?.({ ...view, purpose: e.target.value as OverlayView["purpose"] || undefined })}>
        <option value="">{all}</option>
        {Object.entries(purposes).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
      </select>
    </label>
    <label>{zh ? "状态" : "Status"}
      <select value={view.status ?? "all"} onChange={e => onView?.({ ...view, status: e.target.value as OverlayView["status"] })}>
        <option value="active">{statuses.active}</option>
        <option value="dormant">{statuses.dormant}</option>
        <option value="all">{zh ? "活跃和休眠" : "Active & dormant"}</option>
      </select>
    </label>
    <details onToggle={e => {
      setExpanded(e.currentTarget.open);
      if (!e.currentTarget.open) setArchived(false);
    }}>
      <summary>{zh ? "标记详情与历史" : "Details & history"}</summary>
      {historyClient && <label>{zh ? "查看失效记录" : "View invalid records"}
        <input type="checkbox" checked={archived} onChange={e => setArchived(e.target.checked)} />
      </label>}
      {list.length === 0 && <p>{archived && history === null ? (zh ? "读取失败" : "Read failed")
        : archived && history === undefined ? "…" : zh ? "暂无匹配标记" : "No matching overlays"}</p>}
      {list.map(ov => <details key={ov.overlayId}>
        <summary><span className={`source-dot source-dot-${ov.source.toLowerCase()}`} /> {overlayCaption(ov)} · {statuses[overlayStatus(ov)]}</summary>
        {[ov, ...[...(ov.history ?? [])].reverse()].map((r,i) => <div key={i} className="overlay-revision">
          <time>{new Date(r.updatedTs).toLocaleString(locale)}</time>
          {i > 0 && <div>{r.lifecycle?.level && levelLabel(r.lifecycle.level)} {r.title}</div>}
          <div>{statuses[r.active ? r.lifecycle?.status ?? "active" : "invalid"]} {r.lifecycle?.role}</div>
          {r.lifecycle?.purposes.map((p,j) => <div key={j}><strong>{purposes[p.kind]}</strong> · {p.description}
            {p.invalidWhen && <div>{zh ? "失效条件" : "Invalid when"} · {p.invalidWhen}</div>}
          </div>)}
          {r.lifecycle && <div>{zh ? "原因" : "Reason"} · {r.lifecycle.reason}</div>}
        </div>)}
        {!archived && ov.active && ov.source === "HUMAN" && onEditOverlayLifecycle && (
          <HumanOverlayLifecycleEditor
            overlay={ov}
            locale={locale}
            disabled={isReadOnly}
            onSave={onEditOverlayLifecycle}
          />
        )}
      </details>)}
    </details>
  </div>;
}

export interface ReplayMenuPopoverProps {
  readonly open: boolean;
  readonly locale: WorkbenchLocale;
  readonly theme: "dark" | "light";
  readonly anchorEl: HTMLElement | null;
  readonly hostEl: HTMLElement | null;
  readonly inBarReplay: boolean;
  readonly canStartReplay: boolean;
  readonly replayBlockedTooltip?: string;
  readonly snapshotCount: number;
  readonly onToggleBarReplay: () => void;
  readonly onOpenSnapshots: () => void;
  readonly onClose: (restoreFocus: boolean) => void;
}

export function ReplayMenuPopover({
  open,
  locale,
  theme,
  anchorEl,
  hostEl,
  inBarReplay,
  canStartReplay,
  replayBlockedTooltip,
  snapshotCount,
  onToggleBarReplay,
  onOpenSnapshots,
  onClose,
}: ReplayMenuPopoverProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const mt = getWorkbenchMessages(locale).toolbarMenus;
  const pos = useAnchoredMenuPosition(open, anchorEl, hostEl, "start", 232);
  useMenuDismiss(open, ref, anchorEl, onClose);

  if (!open) return null;

  const replayDisabled = !inBarReplay && !canStartReplay;

  return (
    <div
      ref={ref}
      className={`talaria-topbar-popover talaria-replay-popover theme-${theme}`}
      data-testid="topbar-replay-popover"
      role="menu"
      aria-label={mt.replayMenuTitle}
      style={toPosStyle(pos)}
    >
      <div className="talaria-topbar-popover-header">
        <History size={13} aria-hidden="true" />
        <span>{mt.replayMenuTitle}</span>
      </div>
      <div className="talaria-topbar-menu-list">
        <button
          type="button"
          role="menuitem"
          className="talaria-topbar-menu-item"
          data-testid="vela-replay-toggle"
          disabled={replayDisabled}
          title={replayDisabled ? replayBlockedTooltip : undefined}
          data-tooltip={replayDisabled ? replayBlockedTooltip : undefined}
          onClick={() => {
            onClose(false);
            onToggleBarReplay();
          }}
        >
          {inBarReplay ? (
            <Square size={13} aria-hidden="true" />
          ) : (
            <Play size={13} aria-hidden="true" />
          )}
          <span className="talaria-topbar-menu-label">
            {inBarReplay ? mt.replayStopLabel : mt.replayStartLabel}
          </span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="talaria-topbar-menu-item"
          data-testid="vela-replay-open-snapshots"
          onClick={() => {
            onClose(false);
            onOpenSnapshots();
          }}
        >
          <Camera size={13} aria-hidden="true" />
          <span className="talaria-topbar-menu-label">{mt.replaySnapshotsLabel}</span>
          <span className="talaria-topbar-menu-meta mono-small">
            {mt.replaySnapshotsHint(snapshotCount)}
          </span>
        </button>
      </div>
    </div>
  );
}

export interface WakeupSummaryPopoverProps {
  readonly open: boolean;
  readonly locale: WorkbenchLocale;
  readonly theme: "dark" | "light";
  readonly anchorEl: HTMLElement | null;
  readonly hostEl: HTMLElement | null;
  readonly recentWakeups: readonly WakeupEvent[];
  readonly webhookState?: WebhookState | null;
  readonly disabled?: boolean;
  readonly plugins?: readonly PluginDescriptor[];
  readonly onOpenComposer: () => void;
  readonly onOpenCollabPanel?: (tab: "wakeups" | "external-ai" | "webhook") => void;
  readonly onInspectSnapshot?: (snapshotId: string) => Promise<void> | void;
  readonly onClose: (restoreFocus: boolean) => void;
}

export function WakeupSummaryPopover({
  open,
  locale,
  theme,
  anchorEl,
  hostEl,
  recentWakeups,
  webhookState,
  disabled = false,
  plugins,
  onOpenComposer,
  onOpenCollabPanel,
  onInspectSnapshot,
  onClose,
}: WakeupSummaryPopoverProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const t = getWorkbenchMessages(locale);
  const mt = t.toolbarMenus;
  const wt = t.wakeup;
  const pos = useAnchoredMenuPosition(open, anchorEl, hostEl, "end", 308);
  useMenuDismiss(open, ref, anchorEl, onClose);

  if (!open) return null;

  const webhookEnabled = Boolean(webhookState?.config.enabled);
  const pluginHelpers = {
    localizePluginName: (pluginId: string) => {
      const matched = plugins?.find((p) => p.manifest.id === pluginId);
      return localizePluginDisplayName(locale, pluginId, matched?.manifest.displayName ?? pluginId);
    },
    localizeSignalLabel: (signalName: string) => localizePluginSignalLabel(locale, signalName),
  };

  return (
    <div
      ref={ref}
      className={`talaria-topbar-popover talaria-wakeup-summary-popover theme-${theme}`}
      data-testid="wakeup-summary-popover"
      role="menu"
      aria-label={mt.wakeupSummaryTitle}
      style={toPosStyle(pos)}
    >
      <div className="talaria-topbar-popover-header is-spaced">
        <span>{mt.wakeupSummaryTitle}</span>
        <span className="talaria-topbar-menu-meta mono-small">
          {mt.wakeupSummaryCountHint(recentWakeups.length)}
        </span>
      </div>

      <div
        className={`talaria-webhook-summary-row${webhookEnabled ? " is-on" : ""}`}
        data-testid="wakeup-summary-webhook-status"
      >
        <span>{mt.wakeupSummaryWebhookLabel}</span>
        <strong>{webhookEnabled ? mt.wakeupSummaryWebhookOn : mt.wakeupSummaryWebhookOff}</strong>
      </div>

      {recentWakeups.length === 0 ? (
        <div className="talaria-topbar-popover-empty">{mt.wakeupSummaryEmpty}</div>
      ) : (
        <div className="talaria-wakeup-summary-list">
          {recentWakeups.slice(0, 5).map((item) => (
            <div key={item.wakeupId} className="talaria-wakeup-summary-item">
              <div className="talaria-wakeup-summary-meta">
                <span className={`wakeup-source-tag is-${item.source.toLowerCase()}`}>
                  {wt.sourceLabels[item.source]}
                </span>
                <span className="wakeup-lifecycle-tag">{wt.statusLabels[item.status]}</span>
                <span className="mono-small">{item.timeframe}</span>
              </div>
              <div className="talaria-wakeup-summary-label">
                {localizeWakeupMessage(item.anchor.label, locale, pluginHelpers)}
              </div>
              {onInspectSnapshot && (
                <button
                  type="button"
                  className="btn-secondary btn-xs"
                  onClick={() => {
                    onClose(false);
                    void onInspectSnapshot(item.snapshotId);
                  }}
                >
                  {wt.inspectSnapshotBtn}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="talaria-wakeup-summary-actions">
        {onOpenCollabPanel && (
          <button
            type="button"
            className="btn-secondary btn-xs talaria-wakeup-summary-cta"
            data-testid="wakeup-summary-open-collab"
            onClick={() => {
              onClose(false);
              onOpenCollabPanel("wakeups");
            }}
          >
            {mt.wakeupSummaryOpenCollab(recentWakeups.length)}
          </button>
        )}
        <button
          type="button"
          className="btn-secondary btn-xs talaria-wakeup-summary-cta"
          data-testid="wakeup-summary-open-composer"
          disabled={disabled}
          title={disabled ? wt.triggerDisabledTooltip : undefined}
          onClick={() => {
            onClose(false);
            onOpenComposer();
          }}
        >
          {mt.wakeupSummaryOpenComposer}
        </button>
      </div>
    </div>
  );
}

export interface MoreMenuPopoverProps {
  readonly open: boolean;
  readonly locale: WorkbenchLocale;
  readonly theme: "dark" | "light";
  readonly anchorEl: HTMLElement | null;
  readonly hostEl: HTMLElement | null;
  readonly inSnapshotReplay: boolean;
  readonly hasTimezoneTrigger: boolean;
  readonly canExportPng: boolean;
  readonly canManageAi: boolean;
  readonly isFullscreen?: boolean;
  readonly isCurrentInstrumentWatched?: boolean;
  readonly activeSourceCount?: number;
  readonly totalSourceCount?: number;
  readonly inBarReplay?: boolean;
  readonly onOpenObjectTree: () => void;
  readonly onOpenDataWindow: () => void;
  readonly onOpenChartSettings: () => void;
  readonly onOpenTimezone: () => void;
  readonly onExportPng: () => void;
  readonly onOpenManageAi: () => void;
  readonly onOpenDownloads?: () => void;
  readonly onToggleFullscreen?: () => void;
  readonly onOpenLayers?: () => void;
  readonly onOpenReplay?: () => void;
  readonly onToggleWatch?: () => void;
  readonly onFreezeSnapshot?: () => void;
  readonly onClose: (restoreFocus: boolean) => void;
}

export function MoreMenuPopover({
  open,
  locale,
  theme,
  anchorEl,
  hostEl,
  inSnapshotReplay,
  hasTimezoneTrigger,
  canExportPng,
  canManageAi,
  isFullscreen = false,
  isCurrentInstrumentWatched = false,
  activeSourceCount = 3,
  totalSourceCount = 3,
  inBarReplay = false,
  onOpenObjectTree,
  onOpenDataWindow,
  onOpenChartSettings,
  onOpenTimezone,
  onExportPng,
  onOpenManageAi,
  onOpenDownloads,
  onToggleFullscreen,
  onOpenLayers,
  onOpenReplay,
  onToggleWatch,
  onFreezeSnapshot,
  onClose,
}: MoreMenuPopoverProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const mt = getWorkbenchMessages(locale).toolbarMenus;
  const pos = useAnchoredMenuPosition(open, anchorEl, hostEl, "end", 240);
  useMenuDismiss(open, ref, anchorEl, onClose);

  if (!open) return null;

  return (
    <div
      ref={ref}
      className={`talaria-topbar-popover talaria-more-popover theme-${theme}`}
      data-testid="topbar-more-popover"
      role="menu"
      aria-label={mt.moreMenuTitle}
      style={toPosStyle(pos)}
    >
      <div className="talaria-topbar-menu-list">
        <button
          type="button"
          role="menuitem"
          className="talaria-topbar-menu-item"
          data-testid="more-object-tree-btn"
          onClick={() => {
            onClose(false);
            onOpenObjectTree();
          }}
        >
          <ListTree size={13} aria-hidden="true" />
          <span className="talaria-topbar-menu-label">{mt.moreObjectTree}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="talaria-topbar-menu-item"
          data-testid="more-data-window-btn"
          onClick={() => {
            onClose(false);
            onOpenDataWindow();
          }}
        >
          <Table2 size={13} aria-hidden="true" />
          <span className="talaria-topbar-menu-label">{mt.moreDataWindow}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="talaria-topbar-menu-item"
          data-testid="more-chart-settings-btn"
          onClick={() => {
            onClose(false);
            onOpenChartSettings();
          }}
        >
          <Settings size={13} aria-hidden="true" />
          <span className="talaria-topbar-menu-label">{mt.moreChartSettings}</span>
        </button>
        {hasTimezoneTrigger && (
          <button
            type="button"
            role="menuitem"
            className="talaria-topbar-menu-item"
            data-testid="more-timezone-btn"
            onClick={() => {
              onClose(false);
              onOpenTimezone();
            }}
          >
            <Clock size={13} aria-hidden="true" />
            <span className="talaria-topbar-menu-label">{mt.moreTimezone}</span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          className="talaria-topbar-menu-item"
          data-testid="more-export-png-btn"
          disabled={!canExportPng}
          onClick={() => {
            onClose(false);
            onExportPng();
          }}
        >
          <Download size={13} aria-hidden="true" />
          <span className="talaria-topbar-menu-label">{mt.moreExportPng}</span>
          <span className="talaria-topbar-menu-meta mono-small">{mt.moreExportPngShortcut}</span>
        </button>
        {(onOpenLayers || onOpenReplay || onToggleWatch || onFreezeSnapshot) && (
          <>
            {onOpenLayers && (
              <button
                type="button"
                role="menuitem"
                className="talaria-topbar-menu-item talaria-more-item-compact-1023"
                data-testid="more-layers-btn"
                onClick={() => {
                  onClose(false);
                  onOpenLayers();
                }}
              >
                <Layers size={13} aria-hidden="true" />
                <span className="talaria-topbar-menu-label">{mt.layersLabel}</span>
                {activeSourceCount < totalSourceCount && (
                  <span className="talaria-topbar-menu-meta mono-small">
                    {activeSourceCount}/{totalSourceCount}
                  </span>
                )}
              </button>
            )}
            {onOpenReplay && (
              <button
                type="button"
                role="menuitem"
                className="talaria-topbar-menu-item talaria-more-item-compact-1023"
                data-testid="more-replay-btn"
                onClick={() => {
                  onClose(false);
                  onOpenReplay();
                }}
              >
                <History size={13} aria-hidden="true" />
                <span className="talaria-topbar-menu-label">
                  {inBarReplay ? mt.replayStopLabel : mt.replayLabel}
                </span>
              </button>
            )}
            {onToggleWatch && (
              <button
                type="button"
                role="menuitem"
                className="talaria-topbar-menu-item talaria-more-item-compact-1023"
                data-testid="more-watch-btn"
                onClick={() => {
                  onClose(false);
                  onToggleWatch();
                }}
              >
                <Star size={13} aria-hidden="true" />
                <span className="talaria-topbar-menu-label">
                  {isCurrentInstrumentWatched ? mt.moreUnwatch : mt.moreWatch}
                </span>
              </button>
            )}
            {onFreezeSnapshot && (
              <button
                type="button"
                role="menuitem"
                className="talaria-topbar-menu-item talaria-more-item-compact-1023"
                data-testid="more-freeze-snapshot-btn"
                disabled={inSnapshotReplay}
                title={inSnapshotReplay ? mt.freezeSnapshotDisabledTooltip : undefined}
                onClick={() => {
                  onClose(false);
                  onFreezeSnapshot();
                }}
              >
                <ShieldCheck size={13} aria-hidden="true" />
                <span className="talaria-topbar-menu-label">{mt.moreFreezeSnapshot}</span>
              </button>
            )}
          </>
        )}
        {onOpenDownloads && (
          <button
            type="button"
            role="menuitem"
            className="talaria-topbar-menu-item talaria-more-item-compact-1279"
            data-testid="more-downloads-btn"
            onClick={() => {
              onClose(false);
              onOpenDownloads();
            }}
          >
            <Database size={13} aria-hidden="true" />
            <span className="talaria-topbar-menu-label">{mt.moreDownloads}</span>
          </button>
        )}
        {onToggleFullscreen && (
          <button
            type="button"
            role="menuitem"
            className="talaria-topbar-menu-item talaria-more-item-compact-1279"
            data-testid="more-fullscreen-btn"
            onClick={() => {
              onClose(false);
              onToggleFullscreen();
            }}
          >
            {isFullscreen ? (
              <Minimize2 size={13} aria-hidden="true" />
            ) : (
              <Maximize2 size={13} aria-hidden="true" />
            )}
            <span className="talaria-topbar-menu-label">
              {isFullscreen ? mt.moreExitFullscreen : mt.moreFullscreen}
            </span>
          </button>
        )}
        {canManageAi && (
          <>
            <div className="talaria-topbar-menu-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="talaria-topbar-menu-item is-danger"
              data-testid="more-manage-ai-outputs-btn"
              disabled={inSnapshotReplay}
              title={inSnapshotReplay ? mt.moreManageAiDisabledTooltip : undefined}
              data-tooltip={inSnapshotReplay ? mt.moreManageAiDisabledTooltip : undefined}
              onClick={() => {
                onClose(false);
                onOpenManageAi();
              }}
            >
              <Trash2 size={13} aria-hidden="true" />
              <span className="talaria-topbar-menu-label">{mt.moreManageAiOutputs}</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export interface ManageAiOutputsDialogProps {
  readonly open: boolean;
  readonly locale: WorkbenchLocale;
  readonly theme: "dark" | "light";
  readonly instrumentId: string;
  readonly inSnapshotReplay: boolean;
  readonly gatewayClient: TalariaGatewayClient;
  readonly onConfirmClear: () => Promise<void>;
  readonly onClose: (restoreFocus: boolean) => void;
}

interface AllTimeframeAiCounts {
  readonly overlays: number;
  readonly briefings: number;
  readonly capped: boolean;
}

export function ManageAiOutputsDialog({
  open,
  locale,
  theme,
  instrumentId,
  inSnapshotReplay,
  gatewayClient,
  onConfirmClear,
  onClose,
}: ManageAiOutputsDialogProps) {
  const mt = getWorkbenchMessages(locale).toolbarMenus;
  const [loading, setLoading] = useState(false);
  const [counts, setCounts] = useState<AllTimeframeAiCounts | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    cancelBtnRef.current?.focus();
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      if (!submitting) onClose(true);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose, submitting]);

  useEffect(() => {
    if (!open) return;
    if (!instrumentId) {
      setCounts(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setCounts(null);

    const fetchOverlays =
      typeof gatewayClient.listOverlays === "function"
        ? gatewayClient.listOverlays(instrumentId, undefined, { outputSources: ["AI"] })
        : Promise.reject(new Error("listOverlays unavailable"));
    const fetchBriefings =
      typeof gatewayClient.listBriefings === "function"
        ? gatewayClient.listBriefings({
            instrumentId,
            outputSources: ["AI"],
            limit: BRIEFING_COUNT_QUERY_LIMIT,
          })
        : Promise.reject(new Error("listBriefings unavailable"));

    void Promise.all([fetchOverlays, fetchBriefings])
      .then(([overlayList, briefingList]) => {
        if (cancelled) return;
        const aiOverlayCount = overlayList.filter((o) => o.active && o.source === "AI").length;
        const aiBriefingCount = briefingList.filter((b) => b.active && b.source === "AI").length;
        setCounts({
          overlays: aiOverlayCount,
          briefings: aiBriefingCount,
          capped: briefingList.length >= BRIEFING_COUNT_QUERY_LIMIT,
        });
      })
      .catch(() => {
        if (!cancelled) {
          setCounts(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, instrumentId, gatewayClient]);

  if (!open) return null;

  const isKnownEmpty = counts !== null && counts.overlays === 0 && counts.briefings === 0;
  const confirmDisabled = inSnapshotReplay || loading || submitting || isKnownEmpty;

  const handleConfirm = async () => {
    if (confirmDisabled) return;
    setSubmitting(true);
    try {
      await onConfirmClear();
      onClose(true);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className={`talaria-manage-ai-backdrop theme-${theme}`}
      onMouseDown={(ev) => {
        if (ev.target === ev.currentTarget && !submitting) {
          onClose(true);
        }
      }}
    >
      <div
        className={`talaria-manage-ai-dialog theme-${theme}`}
        data-testid="manage-ai-outputs-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="manage-ai-dialog-title"
      >
        <div className="talaria-manage-ai-head">
          <h3 id="manage-ai-dialog-title">{mt.manageAiDialogTitle}</h3>
          <button
            type="button"
            className="talaria-manage-ai-close"
            aria-label={mt.manageAiCloseAria}
            disabled={submitting}
            onClick={() => onClose(true)}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="talaria-manage-ai-body">
          <p className="talaria-manage-ai-scope">{mt.manageAiScopeText(instrumentId)}</p>
          <p className="talaria-manage-ai-note">{mt.manageAiSoftDeactivateNote}</p>

          {inSnapshotReplay && (
            <div className="talaria-manage-ai-callout is-warn" role="alert">
              {mt.manageAiReplayBlocked}
            </div>
          )}

          <div
            className="talaria-manage-ai-counts"
            data-testid="manage-ai-counts"
          >
            {loading
              ? mt.manageAiLoadingCounts
              : counts === null
                ? mt.manageAiCountsUnavailable
                : isKnownEmpty
                  ? mt.manageAiEmptyNote
                  : mt.manageAiCountsLabel(counts.overlays, counts.briefings, counts.capped)}
          </div>
        </div>

        <div className="talaria-manage-ai-actions">
          <button
            ref={cancelBtnRef}
            type="button"
            className="btn-secondary btn-xs"
            data-testid="manage-ai-cancel-btn"
            disabled={submitting}
            onClick={() => onClose(true)}
          >
            {mt.manageAiCancelBtn}
          </button>
          <button
            type="button"
            className="btn-danger-outline btn-xs"
            data-testid="manage-ai-confirm-btn"
            disabled={confirmDisabled}
            onClick={() => void handleConfirm()}
          >
            {submitting ? mt.manageAiConfirmingBtn : mt.manageAiConfirmBtn}
          </button>
        </div>
      </div>
    </div>
  );
}
