import {
  TIMEFRAMES,
  overlayStatus,
  type ChartOverlay,
  type OutputSource,
  type OverlayLifecycle,
  type OverlayTone,
  type Timeframe,
} from "@talaria/types";

export const OVERLAY_TONE_COLORS: Readonly<Record<OverlayTone, string>> = {
  support: "#14b8a6",
  resistance: "#e05260",
  invalidation: "#f59e0b",
  target: "#5b9cf6",
  neutral: "#7c93b0",
};

export const SOURCE_ATTRIBUTION_COLORS: Readonly<Record<OutputSource, string>> = {
  HUMAN: "#c87a3b",
  SCRIPT: "#06b6d4",
  AI: "#a855f7",
};

export function isValidOverlayCssColor(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed) ||
    /^rgba?\(/i.test(trimmed) ||
    /^hsla?\(/i.test(trimmed)
  );
}

const STRICT_INVALIDATION_RE =
  /证伪|止损|失效线|失效边界|否定.*续|invalidat|stop[\s_-]*loss/i;
const LOOSE_INVALIDATION_RE = /则.*失效/;
const TARGET_RE =
  /目标|投射|止盈|延伸位|\btarget\b|\bprojection\b|take[\s_-]*profit|\bextension\b|\bfib\s*ext\b/i;
const FLIP_TO_RESISTANCE_RE =
  /转(?:为)?(?:潜在)?(?:阻力|反压|压力)|(?:支撑|前低)(?:破位|失守|跌破).*(?:反抽|反压|阻力)|破位反抽|回踩失守.*(?:阻力|反压)|\bturned\s+resistance\b|\bflip(?:ped)?\s+to\s+resistance\b/i;
const FLIP_TO_SUPPORT_RE =
  /转(?:为)?(?:潜在)?(?:支撑|承接)|(?:阻力|前高)(?:突破|收复).*(?:回踩|支撑)|\bturned\s+support\b|\bflip(?:ped)?\s+to\s+support\b/i;
const RESISTANCE_RE =
  /阻力|反压|压力|供给|压制|空头缺口|空头失衡|反抽受阻|\bresistance\b|\bsupply\b|\bbearish\s+(?:fvg|ob|zone|order\s*block|channel|breaker)\b|swing[\s_-]*high|falling[\s_-]*window|long[\s_-]*black|channel\s+upper/i;
const SUPPORT_RE =
  /支撑|承接|需求|买盘|多头缺口|多头失衡|\bsupport\b|\bdemand\b|\bbullish\s+(?:fvg|ob|zone|order\s*block|channel|breaker)\b|swing[\s_-]*low|rising[\s_-]*window|long[\s_-]*white|channel\s+lower/i;

function classifyOverlaySemanticText(
  text: string | undefined,
  allowLooseInvalidation: boolean,
): OverlayTone | null {
  if (!text) return null;
  const s = text.trim();
  if (!s) return null;
  if (
    STRICT_INVALIDATION_RE.test(s) ||
    (allowLooseInvalidation && LOOSE_INVALIDATION_RE.test(s))
  ) {
    return "invalidation";
  }
  if (TARGET_RE.test(s)) {
    return "target";
  }
  if (FLIP_TO_RESISTANCE_RE.test(s)) {
    return "resistance";
  }
  if (FLIP_TO_SUPPORT_RE.test(s)) {
    return "support";
  }
  const hasResistance = RESISTANCE_RE.test(s);
  const hasSupport = SUPPORT_RE.test(s);
  if (hasResistance && !hasSupport) return "resistance";
  if (hasSupport && !hasResistance) return "support";
  return null;
}

export function inferOverlayTone(
  overlay: Pick<ChartOverlay, "overlayId" | "pluginId" | "title" | "lifecycle">,
): OverlayTone {
  if (overlay.lifecycle?.tone) {
    return overlay.lifecycle.tone;
  }
  if (overlay.lifecycle?.invalidation !== undefined) {
    return "invalidation";
  }
  const roleTone = classifyOverlaySemanticText(overlay.lifecycle?.role, false);
  if (roleTone) {
    return roleTone;
  }

  const id = overlay.overlayId;
  if (
    id.includes("fvg-bullish:") ||
    id.includes("swing-low:") ||
    id.includes("bos-choch:bos-bullish:") ||
    id.includes("bos-choch:choch-bullish:") ||
    (id.includes("auto-fib:gp:") && id.includes(":bullish:"))
  ) {
    return "support";
  }
  if (
    id.includes("fvg-bearish:") ||
    id.includes("swing-high:") ||
    id.includes("bos-choch:bos-bearish:") ||
    id.includes("bos-choch:choch-bearish:") ||
    (id.includes("auto-fib:gp:") && id.includes(":bearish:"))
  ) {
    return "resistance";
  }
  if (
    id.includes("auto-fib:ext:") ||
    (overlay.pluginId === "structure.auto-fibonacci" && id.includes(":ext:"))
  ) {
    return "target";
  }

  const titleTone = classifyOverlaySemanticText(overlay.title, true);
  if (titleTone) {
    return titleTone;
  }
  return "neutral";
}

export function resolveOverlayBaseColor(overlay: ChartOverlay): string {
  if (
    overlay.geometry.kind === "drawing" &&
    isValidOverlayCssColor(overlay.geometry.style?.lineColor)
  ) {
    return overlay.geometry.style.lineColor.trim();
  }
  if (
    overlay.geometry.kind !== "drawing" &&
    isValidOverlayCssColor(overlay.geometry.color)
  ) {
    return overlay.geometry.color.trim();
  }
  if (isValidOverlayCssColor(overlay.lifecycle?.color)) {
    return overlay.lifecycle.color.trim();
  }
  return OVERLAY_TONE_COLORS[inferOverlayTone(overlay)];
}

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
    return status === "active" || status === "dormant";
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
