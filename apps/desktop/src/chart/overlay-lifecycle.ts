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
  if (view.status === "all") return true;
  const status = overlayStatus(overlay);
  if (view.status === undefined) {
    return status === "active" || (overlay.source === "SCRIPT" && status === "dormant");
  }
  return status === view.status;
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

/**
 * Safely parses `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb(...)`, `rgba(...)`
 * (including percentage RGB channels), or `"transparent"` and returns a valid CSS
 * color string with the requested alpha. Invalid color inputs fall back to
 * `rgba(148, 163, 184, a)`. Never concatenates hex suffixes onto already-alpha-bearing hex strings.
 */
export function withColorAlpha(color: string, alpha: number): string {
  const clamped = Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 1;
  const a = Math.round(clamped * 1000) / 1000;
  const trimmed = color.trim();
  const fallback = `rgba(148, 163, 184, ${a})`;

  if (trimmed.toLowerCase() === "transparent") {
    return "transparent";
  }

  const shortHex = /^#([a-f0-9])([a-f0-9])([a-f0-9])([a-f0-9])?$/i.exec(trimmed);
  if (shortHex) {
    const r = parseInt(shortHex[1]! + shortHex[1]!, 16);
    const g = parseInt(shortHex[2]! + shortHex[2]!, 16);
    const b = parseInt(shortHex[3]! + shortHex[3]!, 16);
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }

  const fullHex = /^#([a-f0-9]{2})([a-f0-9]{2})([a-f0-9]{2})([a-f0-9]{2})?$/i.exec(trimmed);
  if (fullHex) {
    const r = parseInt(fullHex[1]!, 16);
    const g = parseInt(fullHex[2]!, 16);
    const b = parseInt(fullHex[3]!, 16);
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }

  const rgbMatch = /^rgba?\(\s*([0-9.]+%?)(?:\s*,\s*|\s+)([0-9.]+%?)(?:\s*,\s*|\s+)([0-9.]+%?)(?:\s*[,/]\s*[0-9.]+%?)?\s*\)$/i.exec(
    trimmed,
  );
  if (rgbMatch) {
    const parseChannel = (raw: string): number | null => {
      if (raw.endsWith("%")) {
        const pct = Number(raw.slice(0, -1));
        if (!Number.isFinite(pct)) return null;
        return Math.min(255, Math.max(0, Math.round((pct / 100) * 255)));
      }
      const num = Number(raw);
      if (!Number.isFinite(num)) return null;
      return Math.min(255, Math.max(0, Math.round(num)));
    };
    const c1 = rgbMatch[1]!;
    const c2 = rgbMatch[2]!;
    const c3 = rgbMatch[3]!;
    const pctCount = Number(c1.endsWith("%")) + Number(c2.endsWith("%")) + Number(c3.endsWith("%"));
    if (pctCount !== 0 && pctCount !== 3) {
      return fallback;
    }
    const r = parseChannel(c1);
    const g = parseChannel(c2);
    const b = parseChannel(c3);
    if (r !== null && g !== null && b !== null) {
      return `rgba(${r}, ${g}, ${b}, ${a})`;
    }
  }

  return fallback;
}
