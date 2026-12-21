import type { Timeframe, TradeJournalSummary } from "@talaria/types";

const TIMEFRAME_MS_MAP: Readonly<Record<Timeframe, number>> = {
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "2h": 7_200_000,
  "4h": 14_400_000,
  "6h": 21_600_000,
  "8h": 28_800_000,
  "12h": 43_200_000,
  "1d": 86_400_000,
  "3d": 259_200_000,
  "1w": 604_800_000,
  "1M": 2_592_000_000,
};

export function timeframeToMs(timeframe: Timeframe): number {
  return TIMEFRAME_MS_MAP[timeframe] ?? 60_000;
}

function formatCompactParamNumber(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 1_000_000) {
    return `${(val / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (abs >= 10_000) {
    return `${(val / 1_000).toFixed(0)}K`;
  }
  return String(val);
}

export function formatDisplayPrice(raw: string | undefined, priceScale?: number): string {
  if (!raw) return "—";
  const trimmed = raw.trim();
  if (!trimmed) return "—";
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return trimmed;

  const targetScale =
    priceScale !== undefined
      ? Math.min(8, Math.max(0, Math.trunc(priceScale)))
      : Math.abs(num) >= 1000
        ? 1
        : Math.abs(num) >= 1
          ? 2
          : 6;

  const dotIdx = trimmed.indexOf(".");
  const fracLen = dotIdx === -1 ? 0 : trimmed.length - dotIdx - 1;
  if (fracLen <= targetScale) {
    return trimmed;
  }
  return num.toFixed(targetScale);
}

export function formatRatioValue(raw: string | undefined, maxDecimals = 4): string {
  if (!raw) return "—";
  const trimmed = raw.trim();
  if (!trimmed) return "—";
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return trimmed;

  const dotIdx = trimmed.indexOf(".");
  const fracLen = dotIdx === -1 ? 0 : trimmed.length - dotIdx - 1;
  if (fracLen <= maxDecimals) {
    return trimmed;
  }
  return num.toFixed(maxDecimals);
}

export function formatFundingPct(raw: string | undefined): string {
  if (!raw) return "—";
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  const pct = num * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(4)}%`;
}

export function formatBasisBps(raw: string | undefined): string {
  if (!raw) return "—";
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  const bps = num * 10_000;
  return `${bps >= 0 ? "+" : ""}${bps.toFixed(1)} bps`;
}

export function formatCompactValue(raw: string | undefined): string {
  if (!raw) return "—";
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  if (Math.abs(num) >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
  if (Math.abs(num) >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (Math.abs(num) >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return num.toFixed(2);
}

export function formatSignedDecimal(raw: string | undefined, decimals = 4): string {
  if (!raw) return "—";
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  return `${num >= 0 ? "+" : ""}${num.toFixed(decimals)}`;
}

/**
 * Formats an arbitrary-precision DecimalStr for clean terminal display without
 * overflowing narrow cards, while allowing callers to keep the raw string in tooltips.
 */
export function formatReadableDecimal(raw: string | undefined, maxDecimals = 2): string {
  if (!raw) return "—";
  const trimmed = raw.trim();
  if (!trimmed) return "—";
  const num = Number(trimmed);
  if (!Number.isFinite(num) || Math.abs(num) >= 1e15) return trimmed;

  const dotIdx = trimmed.indexOf(".");
  if (dotIdx === -1) {
    return trimmed === "-0" ? "0" : trimmed;
  }
  const fracLen = trimmed.length - dotIdx - 1;
  if (fracLen <= maxDecimals) {
    const cleaned = trimmed.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
    return cleaned === "-0" ? "0" : cleaned;
  }
  const rounded = num
    .toFixed(Math.max(0, Math.min(8, maxDecimals)))
    .replace(/(\.\d*?[1-9])0+$/, "$1")
    .replace(/\.0+$/, "");
  return rounded === "-0" ? "0" : rounded;
}

export function formatJournalR(value: string | null, missing = "—", exact = false): string {
  if (value === null) return missing;
  return `${exact ? value : formatReadableDecimal(value, 2)}R`;
}

export function formatJournalLeakage(
  summary: TradeJournalSummary,
  pendingLabel: (count: number) => string,
  exact = false,
): string {
  const amount = summary.totalComplianceLeakageR;
  const pending = summary.unevaluatedViolationTrades ?? 0;
  if (amount === null) return pendingLabel(pending || summary.violationTrades);
  const total = formatJournalR(amount, "—", exact);
  return pending ? `${total} (${pendingLabel(pending)})` : total;
}

export function formatSignedReadableDecimal(raw: string | undefined, maxDecimals = 2): string {
  const formatted = formatReadableDecimal(raw, maxDecimals);
  if (formatted === "—" || formatted === "0") return formatted;
  return formatted.startsWith("-") || formatted.startsWith("+") ? formatted : `+${formatted}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toValidLocalDate(ts: number): Date | null {
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Formats an epoch millisecond timestamp in local system time as `YYYY-MM-DD HH:mm:ss`.
 */
export function formatLocalTimestamp(ts: number): string {
  const d = toValidLocalDate(ts);
  if (!d) return "—";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/**
 * Formats an epoch millisecond timestamp in local system time as `YYYY-MM-DD HH:mm`.
 */
export function formatLocalDateTimeMinute(ts: number): string {
  const d = toValidLocalDate(ts);
  if (!d) return "—";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Formats an epoch millisecond timestamp in local system time as `MM-DD HH:mm`.
 */
export function formatLocalMinuteLabel(ts: number): string {
  const d = toValidLocalDate(ts);
  if (!d) return "—";
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Formats an epoch millisecond timestamp in local system time as `HH:mm:ss`.
 */
export function formatLocalTimeSeconds(ts: number): string {
  const d = toValidLocalDate(ts);
  if (!d) return "—";
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function summarizePluginParams(
  paramsSchema: Readonly<Record<string, { readonly defaultValue?: unknown }>> | undefined,
  currentParams: Readonly<Record<string, unknown>> | undefined,
  locale: "zh-CN" | "en" = "en",
): string {
  if (!paramsSchema) return "";
  const entries = Object.entries(paramsSchema);
  if (entries.length === 0) return "";

  const parts: string[] = [];
  for (const [key, spec] of entries.slice(0, 2)) {
    const val = currentParams?.[key] ?? spec.defaultValue;
    if (val === undefined || val === null || val === "") continue;
    if (typeof val === "number") {
      parts.push(formatCompactParamNumber(val));
    } else if (typeof val === "string") {
      const num = Number(val);
      parts.push(Number.isFinite(num) && val.trim() !== "" ? formatCompactParamNumber(num) : val);
    } else if (typeof val === "boolean") {
      parts.push(locale === "zh-CN" ? (val ? "开" : "关") : val ? "on" : "off");
    } else {
      parts.push(String(val));
    }
  }
  return parts.join(" · ");
}
