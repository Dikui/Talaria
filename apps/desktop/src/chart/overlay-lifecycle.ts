import { TIMEFRAMES, overlayStatus, type ChartOverlay, type OverlayLifecycle, type Timeframe } from "@talaria/types";

export interface OverlayView {
  level?: Timeframe | "all" | "unclassified";
  purpose?: OverlayLifecycle["purposes"][number]["kind"];
  status?: "active" | "dormant" | "all";
}

export function matchesOverlayView(overlay: ChartOverlay, view: OverlayView = {}, chart?: Timeframe) {
  const level = overlay.lifecycle?.level;
  if (view.level === "unclassified" && level) return false;
  if (view.level && view.level !== "all" && view.level !== "unclassified" && view.level !== level) return false;
  // An analysis timeframe alone is not evidence of a structural level.
  if (!view.level && chart && level && TIMEFRAMES.indexOf(level) < TIMEFRAMES.indexOf(chart)) return false;
  if (view.purpose && !overlay.lifecycle?.purposes.some(p => p.kind === view.purpose)) return false;
  return view.status === "all" || overlayStatus(overlay) === (view.status ?? "active");
}

export function levelLabel(level: Timeframe) {
  return level.endsWith("m") ? level : level.toUpperCase();
}

export function overlayCaption(overlay: ChartOverlay, title = overlay.title) {
  const level = overlay.lifecycle?.level;
  return level ? `[${levelLabel(level)}] ${title}` : title;
}

export function levelWidth(overlay: ChartOverlay) {
  const level = overlay.lifecycle?.level;
  if (!level) return undefined;
  const rank = TIMEFRAMES.indexOf(level);
  return rank >= TIMEFRAMES.indexOf("1w") ? 3 :
    rank >= TIMEFRAMES.indexOf("1d") ? 2.5 :
    rank >= TIMEFRAMES.indexOf("4h") ? 2 :
    rank >= TIMEFRAMES.indexOf("1h") ? 1.5 : 1;
}

export function statusColor(overlay: ChartOverlay, color: string) {
  return overlayStatus(overlay) === "dormant" && /^#[a-f0-9]{6}$/i.test(color) ? color + "80" : color;
}
