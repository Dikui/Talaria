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

export function formatUtcMinuteLabel(ts: number): string {
  return `${new Date(ts).toISOString().slice(5, 16).replace("T", " ")}Z`;
}

export function summarizePluginParams(
  paramsSchema: Readonly<Record<string, { readonly defaultValue?: unknown }>> | undefined,
  currentParams: Readonly<Record<string, unknown>> | undefined,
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
      parts.push(val ? "on" : "off");
    } else {
      parts.push(String(val));
    }
  }
  return parts.join(" · ");
}
