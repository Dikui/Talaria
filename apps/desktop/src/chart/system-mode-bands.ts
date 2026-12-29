import type { Background } from "@talaria/vela";
import type { SystemTradingMode, SystemTradingModeInterval } from "@talaria/types";
import { getWorkbenchMessages, type WorkbenchLocale } from "../renderer/lib/i18n.js";

export type NonActiveSystemTradingMode = Exclude<SystemTradingMode, "ACTIVE">;

export const SYSTEM_MODE_BAND_ID_PREFIX = "system-mode-band:" as const;

export const SYSTEM_MODE_BAND_COLORS: Readonly<Record<NonActiveSystemTradingMode, string>> = {
  LATCHED_STOP: "rgba(239, 68, 68, 0.14)",
  ANALYSIS_ONLY: "rgba(245, 158, 11, 0.11)",
  REDUCING: "rgba(249, 115, 22, 0.12)",
};

export const SYSTEM_MODE_BAND_ACCENTS: Readonly<Record<NonActiveSystemTradingMode, string>> = {
  LATCHED_STOP: "#ef4444",
  ANALYSIS_ONLY: "#f59e0b",
  REDUCING: "#f97316",
};

export interface SystemModeBandProjection {
  readonly id: string;
  readonly mode: NonActiveSystemTradingMode;
  readonly startTs: number;
  readonly endTs: number;
  readonly durationMs: number;
  readonly durationLabel: string;
  readonly modeLabel: string;
  readonly label: string;
  readonly reason: string;
  readonly actorId: string;
  readonly color: string;
  readonly accentColor: string;
  readonly background: Background;
}

export interface ProjectSystemModeBandsOptions {
  /** Master visibility toggle (when false, returns an empty list). Defaults to true. */
  readonly visible?: boolean;
  /** Target Vela pane identifier. Defaults to "price". */
  readonly paneId?: string;
  /** Locale for mode labels and durations. Defaults to "zh-CN". */
  readonly locale?: WorkbenchLocale;
  /** Optional custom resolver for localized mode display labels. */
  readonly labelResolver?: (mode: NonActiveSystemTradingMode) => string;
  /** Render as overlay on the price pane when attached to a non-price indicator. */
  readonly overlay?: boolean;
  /** Optional viewport time range `[fromTs, toTs]` to clamp rendered spans. */
  readonly clampRange?: { readonly fromTs: number; readonly toTs: number };
  /** Optional replay PIT cutoff; clips bands to `ts <= cutoffTs` and drops bands starting after it. */
  readonly cutoffTs?: number | null;
}

/** Formats a non-negative millisecond duration as a compact localized string. */
export function formatModeDuration(
  durationMs: number,
  locale: WorkbenchLocale = "zh-CN",
): string {
  const safeMs = Number.isFinite(durationMs) && durationMs > 0 ? Math.floor(durationMs) : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const isZh = locale === "zh-CN";

  if (days > 0) {
    if (hours > 0) {
      return isZh ? `${days}天${hours}小时` : `${days}d ${hours}h`;
    }
    return isZh ? `${days}天` : `${days}d`;
  }
  if (hours > 0) {
    if (minutes > 0) {
      return isZh ? `${hours}小时${minutes}分` : `${hours}h ${minutes}m`;
    }
    return isZh ? `${hours}小时` : `${hours}h`;
  }
  if (minutes > 0) {
    return isZh ? `${minutes}分` : `${minutes}m`;
  }
  return isZh ? `${seconds}秒` : `${seconds}s`;
}

/**
 * Projects non-`ACTIVE` `SystemTradingMode` intervals into Vela `Background`
 * spans plus localized label and duration metadata for compact corner badges
 * and hover tooltips. Returns `[]` when `options.visible === false`.
 */
export function projectSystemModeBands(
  intervals: readonly SystemTradingModeInterval[],
  options: ProjectSystemModeBandsOptions = {},
): readonly SystemModeBandProjection[] {
  if (options.visible === false) {
    return [];
  }

  const paneId = options.paneId ?? "price";
  const locale: WorkbenchLocale = options.locale ?? "zh-CN";
  const messages = options.labelResolver ? null : getWorkbenchMessages(locale);
  const clampRange = options.clampRange;
  const cutoffTs =
    typeof options.cutoffTs === "number" && Number.isFinite(options.cutoffTs)
      ? options.cutoffTs
      : null;
  const bands: SystemModeBandProjection[] = [];

  for (let i = 0; i < intervals.length; i += 1) {
    const interval = intervals[i]!;
    if (interval.mode === "ACTIVE") {
      continue;
    }
    if (!Number.isFinite(interval.startTs) || !Number.isFinite(interval.endTs)) {
      continue;
    }

    let startTs = interval.startTs;
    let endTs = interval.endTs;
    if (cutoffTs !== null) {
      if (startTs > cutoffTs) {
        continue;
      }
      endTs = Math.min(endTs, cutoffTs);
    }
    if (clampRange) {
      startTs = Math.max(startTs, clampRange.fromTs);
      endTs = Math.min(endTs, clampRange.toTs);
    }
    if (endTs <= startTs) {
      continue;
    }

    const mode: NonActiveSystemTradingMode = interval.mode;
    const durationMs = endTs - startTs;
    const color = SYSTEM_MODE_BAND_COLORS[mode];
    const accentColor = SYSTEM_MODE_BAND_ACCENTS[mode];
    const modeLabel = options.labelResolver
      ? options.labelResolver(mode)
      : messages!.systemMode[mode];
    const durationLabel = formatModeDuration(durationMs, locale);
    const id = `${SYSTEM_MODE_BAND_ID_PREFIX}${mode}:${startTs}:${endTs}:${i}`;

    const background: Background = {
      id,
      paneId,
      from: startTs,
      to: endTs,
      color,
      ...(options.overlay ? { overlay: true } : {}),
    };

    bands.push({
      id,
      mode,
      startTs,
      endTs,
      durationMs,
      durationLabel,
      modeLabel,
      label: `${modeLabel} · ${durationLabel}`,
      reason: interval.reason,
      actorId: interval.actorId,
      color,
      accentColor,
      background,
    });
  }

  return bands;
}

/** Convenience helper returning only Vela `Background` primitives for non-`ACTIVE` bands. */
export function projectSystemModeBackgrounds(
  intervals: readonly SystemTradingModeInterval[],
  options: ProjectSystemModeBandsOptions = {},
): readonly Background[] {
  return projectSystemModeBands(intervals, options).map((band) => band.background);
}
