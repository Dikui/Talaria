import {
  overlayCaption,
  resolveOverlayBaseColor,
  SOURCE_ATTRIBUTION_COLORS,
  statusColor,
} from "../../chart/overlay-lifecycle.js";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { PricePaneViewportMetrics } from "@talaria/vela";
import type { OutputSource } from "@talaria/types";
import {
  layoutAnnotationLabels,
  type AnnotationLabelCluster,
  type AnnotationLabelItem,
  type AvoidRect,
} from "../../chart/annotation-label-layout.js";
import type {
  CellOverlaySnapshot,
  VelaCoreBridgeHandle,
  VelaWorkspaceCellLike,
} from "../../chart/vela-cell-bridge.js";
import {
  getWorkbenchMessages,
  localizePluginOverlayTitle,
  type WorkbenchLocale,
} from "../lib/i18n.js";

export interface AnnotationLabelOverlayProps {
  readonly bridge: VelaCoreBridgeHandle | null;
  readonly cell: VelaWorkspaceCellLike | null;
  readonly locale: WorkbenchLocale;
}

interface ChartWithRendererMetrics {
  readonly renderer?: {
    getPricePaneMetrics?: () => PricePaneViewportMetrics | null;
  };
  on?: (event: string, handler: () => void) => () => void;
}

function getMetrics(cell: VelaWorkspaceCellLike | null): PricePaneViewportMetrics | null {
  const chart = cell?.chart as ChartWithRendererMetrics | undefined;
  if (typeof chart?.renderer?.getPricePaneMetrics !== "function") {
    return null;
  }
  return chart.renderer.getPricePaneMetrics();
}

function measureLegendAvoidRect(
  host: HTMLElement | undefined,
  metrics: PricePaneViewportMetrics,
): AvoidRect {
  const fallback: AvoidRect = {
    left: 0,
    top: 0,
    right: Math.min(340, Math.round(metrics.width * 0.52)),
    bottom: 68,
  };
  if (!host || typeof host.querySelector !== "function") {
    return fallback;
  }
  const legendEl = host.querySelector(".vela-legend, [data-vela-legend]");
  if (!legendEl || typeof legendEl.getBoundingClientRect !== "function") {
    return fallback;
  }
  const hostRect = host.getBoundingClientRect();
  const legendRect = legendEl.getBoundingClientRect();
  if (legendRect.width <= 0 || legendRect.height <= 0 || hostRect.width <= 0) {
    return fallback;
  }
  return {
    left: Math.max(0, legendRect.left - hostRect.left - metrics.toolbarGutter),
    top: Math.max(0, legendRect.top - hostRect.top),
    right: Math.max(0, legendRect.right - hostRect.left - metrics.toolbarGutter + 8),
    bottom: Math.max(0, legendRect.bottom - hostRect.top + 6),
  };
}

/**
 * React overlay rendering de-conflicted, clustered labels and keyboard-accessible
 * `+N` expansion menus for `key_level` (`hline`/`hray`) drawings when the Vela
 * renderer exposes `getPricePaneMetrics()`.
 */
export function AnnotationLabelOverlay({
  bridge,
  cell,
  locale,
}: AnnotationLabelOverlayProps) {
  const [overlaySnapshot, setOverlaySnapshot] = useState<CellOverlaySnapshot | null>(null);
  const [, setLayoutTick] = useState(0);
  const [openClusterId, setOpenClusterId] = useState<string | null>(null);
  const triggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const itemRefs = useRef<HTMLButtonElement[]>([]);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const lastOpenTriggerIdRef = useRef<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const menuIdBase = useId();
  const copy = getWorkbenchMessages(locale).annotationLabels;

  const bumpLayout = useCallback(() => {
    setLayoutTick((tick) => tick + 1);
  }, []);

  const scheduleBumpLayout = useCallback(() => {
    if (rafRef.current !== null || typeof requestAnimationFrame !== "function") {
      if (typeof requestAnimationFrame !== "function") bumpLayout();
      return;
    }
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      bumpLayout();
    });
  }, [bumpLayout]);

  useEffect(() => {
    if (!bridge || !cell) {
      setOverlaySnapshot(null);
      return;
    }
    const sync = () => {
      setOverlaySnapshot(bridge.getCellOverlaySnapshot(cell.id));
    };
    sync();
    return bridge.subscribeCellOverlays((changedCellId) => {
      if (changedCellId === cell.id) {
        sync();
      }
    });
  }, [bridge, cell]);

  useEffect(() => {
    if (!cell) return;
    const chart = cell.chart as ChartWithRendererMetrics | undefined;
    const unsubs: Array<() => void> = [];
    if (typeof chart?.on === "function") {
      const events = [
        "viewport:changed",
        "bar",
        "data:loaded",
        "load:end",
        "market:changed",
        "pane:changed",
        "indicator:added",
        "indicator:removed",
        "indicator:visibility",
        "drawing:selected",
        "drawing:edited",
        "drawing:created",
        "drawing:removed",
        "drawing:replaced",
      ];
      for (const evt of events) {
        unsubs.push(chart.on(evt, scheduleBumpLayout));
      }
    }

    const host = cell.host;
    let resizeObserver: ResizeObserver | null = null;
    if (host && typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(scheduleBumpLayout);
      resizeObserver.observe(host);
    }

    const onPointerMove = (event: PointerEvent) => {
      // Price-axis vertical scaling drags don't fire viewport:changed; repaint only while pressed.
      if (event.buttons !== 0) {
        scheduleBumpLayout();
      }
    };
    const onPointerUp = () => scheduleBumpLayout();
    const onWheel = () => scheduleBumpLayout();
    host?.addEventListener("pointermove", onPointerMove);
    host?.addEventListener("pointerup", onPointerUp);
    host?.addEventListener("wheel", onWheel, { passive: true });

    return () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      for (const off of unsubs) off();
      resizeObserver?.disconnect();
      host?.removeEventListener("pointermove", onPointerMove);
      host?.removeEventListener("pointerup", onPointerUp);
      host?.removeEventListener("wheel", onWheel);
    };
  }, [cell, scheduleBumpLayout]);

  const metrics = getMetrics(cell);
  const clusters: readonly AnnotationLabelCluster[] = useMemo(() => {
    if (!metrics || !overlaySnapshot) return [];
    const selectedSet = new Set(overlaySnapshot.selectedOverlayIds);
    const items: AnnotationLabelItem[] = [];
    for (const overlay of overlaySnapshot.overlays) {
      if (!overlay.active || overlay.geometry.kind !== "key_level") continue;
      const priceNum = Number(overlay.geometry.price);
      if (!Number.isFinite(priceNum)) continue;
      const screenY = metrics.priceToY(priceNum);
      if (screenY === null || !Number.isFinite(screenY)) continue;
      const title =
        overlay.source === "SCRIPT"
          ? localizePluginOverlayTitle(overlay.title, locale)
          : overlay.title;
      const color = statusColor(overlay, resolveOverlayBaseColor(overlay));
      const sourceColor = statusColor(overlay, SOURCE_ATTRIBUTION_COLORS[overlay.source]);
      items.push({
        overlayId: overlay.overlayId,
        title: overlayCaption(overlay, title),
        price: overlay.geometry.price,
        source: overlay.source,
        color,
        sourceColor,
        screenY,
        selected: selectedSet.has(overlay.overlayId),
      });
    }
    return layoutAnnotationLabels({
      items,
      width: metrics.width,
      pricePaneTop: metrics.pricePaneTop,
      pricePaneHeight: metrics.pricePaneHeight,
      volumeHeight: metrics.volumeHeight,
      // Vela draws the latest-price chip in the axis gutter, outside this overlay.
      lastBarX: metrics.lastBarX,
      legendAvoidRect: measureLegendAvoidRect(cell?.host, metrics),
    });
  }, [cell?.host, locale, metrics, overlaySnapshot]);

  const openCluster = useMemo(
    () => (openClusterId ? clusters.find((c) => c.clusterId === openClusterId) ?? null : null),
    [clusters, openClusterId],
  );

  useEffect(() => {
    if (openClusterId && !openCluster) {
      setOpenClusterId(null);
    }
  }, [openCluster, openClusterId]);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    const triggerId = lastOpenTriggerIdRef.current;
    setOpenClusterId(null);
    if (restoreFocus && triggerId) {
      const btn = triggerRefs.current.get(triggerId);
      btn?.focus();
    }
  }, []);

  useEffect(() => {
    if (!openCluster) return;
    const focusIdx = Math.max(
      0,
      openCluster.items.findIndex((item) => item.selected),
    );
    itemRefs.current[focusIdx]?.focus();

    const onPointerDownOutside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      const triggerEl = lastOpenTriggerIdRef.current
        ? triggerRefs.current.get(lastOpenTriggerIdRef.current)
        : null;
      if (triggerEl?.contains(target)) return;
      closeMenu(false);
    };
    document.addEventListener("pointerdown", onPointerDownOutside, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDownOutside, true);
    };
  }, [closeMenu, openCluster]);

  if (!metrics || !cell || clusters.length === 0) {
    return null;
  }

  const handleSelectItem = (overlayId: string, restoreFocus = false) => {
    bridge?.selectOverlayById(overlayId, cell.id);
    if (openClusterId) {
      lastOpenTriggerIdRef.current = overlayId;
      closeMenu(restoreFocus);
    }
  };

  const handleToggleCluster = (clusterId: string) => {
    if (openClusterId === clusterId) {
      closeMenu(true);
    } else {
      lastOpenTriggerIdRef.current = clusterId;
      itemRefs.current = [];
      setOpenClusterId(clusterId);
    }
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const buttons = itemRefs.current.filter(Boolean);
      if (buttons.length === 0) return;
      const currentIdx = buttons.findIndex((btn) => btn === document.activeElement);
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const nextIdx = (currentIdx + delta + buttons.length) % buttons.length;
      buttons[nextIdx]?.focus();
    }
  };

  const sourceLabel = (source: OutputSource): string => copy.sourceLabels[source];
  const openMenuId = openCluster ? `${menuIdBase}-${openCluster.clusterId}` : undefined;
  const menuTop = openCluster
    ? Math.max(
        metrics.pricePaneTop + 4,
        Math.min(
          openCluster.y + 24,
          metrics.pricePaneTop + metrics.pricePaneHeight - Math.min(220, openCluster.items.length * 36 + 40) - 4,
        ),
      )
    : 0;

  const content = (
    <div
      className="annotation-label-overlay"
      data-testid="annotation-label-overlay"
      style={{
        left: `${metrics.toolbarGutter}px`,
        right: `${metrics.rightAxisWidth}px`,
        top: `${metrics.pricePaneTop}px`,
        height: `${metrics.pricePaneHeight}px`,
      }}
    >
      {clusters.map((cluster) => {
        const isOpen = openCluster?.clusterId === cluster.clusterId;
        const primary = cluster.primary;
        return (
          <div
            key={cluster.clusterId}
            className={`annotation-label-row${cluster.selected ? " is-selected" : ""}${cluster.clampedFromVolume ? " is-volume-clamped" : ""}`}
            style={{
              top: `${cluster.y - metrics.pricePaneTop}px`,
              right: `${cluster.rightInsetPx}px`,
              width: `${cluster.maxWidthPx}px`,
              borderColor: primary.color,
            }}
          >
            <button
              type="button"
              className="annotation-label-chip"
              data-testid={`annotation-label-chip-${primary.overlayId}`}
              title={
                cluster.clampedFromVolume
                  ? `${primary.title} (${primary.price}) · ${copy.clampedVolumeHint}`
                  : `${primary.title}`
              }
              style={{ color: primary.color }}
              onClick={() => handleSelectItem(primary.overlayId, false)}
            >
              <span
                className="annotation-label-dot"
                data-source={primary.source.toLowerCase()}
                style={{ background: primary.sourceColor ?? SOURCE_ATTRIBUTION_COLORS[primary.source] }}
                aria-hidden="true"
              />
              <span className="annotation-label-text">{cluster.displayTitle}</span>
            </button>
            {cluster.overflowCount > 0 && (
              <button
                ref={(el) => {
                  if (el) triggerRefs.current.set(cluster.clusterId, el);
                  else triggerRefs.current.delete(cluster.clusterId);
                }}
                type="button"
                className="annotation-cluster-toggle"
                data-testid={`annotation-cluster-toggle-${cluster.clusterId}`}
                aria-haspopup="menu"
                aria-expanded={isOpen}
                aria-controls={isOpen ? openMenuId : undefined}
                title={copy.clusterToggleTitle(cluster.items.length)}
                onClick={() => handleToggleCluster(cluster.clusterId)}
              >
                {`+${cluster.overflowCount}`}
              </button>
            )}
          </div>
        );
      })}

      {openCluster && (
        <div
          ref={menuRef}
          id={openMenuId}
          className="annotation-cluster-menu"
          data-testid="annotation-cluster-menu"
          role="menu"
          aria-label={copy.clusterMenuTitle(openCluster.items.length)}
          style={{
            top: `${menuTop - metrics.pricePaneTop}px`,
            right: `${openCluster.rightInsetPx}px`,
          }}
          onKeyDown={handleMenuKeyDown}
        >
          <div className="annotation-cluster-menu-header">
            <span>{copy.clusterMenuTitle(openCluster.items.length)}</span>
            <button
              type="button"
              className="agent-traj-icon-close"
              aria-label={copy.closeLabel}
              onClick={() => closeMenu(true)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
          <div className="annotation-cluster-menu-list">
            {openCluster.items.map((item, idx) => (
              <button
                key={item.overlayId}
                ref={(el) => {
                  if (el) itemRefs.current[idx] = el;
                }}
                type="button"
                role="menuitem"
                className={`annotation-cluster-menu-item${item.selected ? " is-selected" : ""}`}
                data-testid={`annotation-cluster-item-${item.overlayId}`}
                title={item.title}
                onClick={() => handleSelectItem(item.overlayId, false)}
              >
                <span
                  className="annotation-label-dot"
                  data-source={item.source.toLowerCase()}
                  style={{ background: item.sourceColor ?? SOURCE_ATTRIBUTION_COLORS[item.source] }}
                  aria-hidden="true"
                />
                <span className="annotation-cluster-menu-item-main">
                  <span
                    className="annotation-cluster-menu-item-title"
                    style={{ color: item.color }}
                  >
                    {item.title}
                  </span>
                  <span className="annotation-cluster-menu-item-meta">
                    {sourceLabel(item.source)} · {item.price}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );

  return cell.host ? createPortal(content, cell.host) : content;
}
